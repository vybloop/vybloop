import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brokerFromEnv, createBroker } from '../src/github-broker.js';

function fakeFetch(routes) {
  const calls = [];
  const f = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', headers: opts.headers, body: opts.body });
    const r = routes(url, opts);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
  f.calls = calls;
  return f;
}

test('off unless a broker URL is set', () => {
  assert.equal(brokerFromEnv({}), null);
});

test('installations and tokens come from the broker, with the token file as bearer, re-read each call', async () => {
  let t = 1_000_000;
  let secret = 'tok-1';
  const fetch = fakeFetch((url, opts) => {
    if (url === 'http://broker/gh/installations') {
      return { status: 200, body: { installUrl: 'https://broker.example/install', connectUrl: 'https://broker.example/connect', installations: [{ id: 7, account: 'acme', type: 'Organization', canCreateRepos: true }] } };
    }
    if (url === 'http://broker/gh/token') {
      const { owner } = JSON.parse(opts.body);
      if (owner.toLowerCase() !== 'acme') return { status: 404 };
      return { status: 200, body: { token: 'ghs_x', expiresAt: new Date(t + 3600_000).toISOString() } };
    }
    return { status: 500 };
  });
  const b = brokerFromEnv({ LOOP_GITHUB_BROKER_URL: 'http://broker/gh/', LOOP_GITHUB_BROKER_TOKEN_FILE: '/f' },
    { fetch, readFile: () => `${secret}\n`, now: () => t });

  const inst = await b.installations();
  assert.equal(inst.installUrl, 'https://broker.example/install');
  assert.equal(inst.connectUrl, 'https://broker.example/connect');
  assert.equal(inst.installations[0].account, 'acme');
  assert.equal(fetch.calls[0].headers.Authorization, 'Bearer tok-1');

  assert.equal(await b.token('Acme'), 'ghs_x');
  assert.equal(await b.token('acme'), 'ghs_x');
  assert.equal(fetch.calls.length, 2, 'cached while far from expiry');
  t += 56 * 60_000; // under 5 minutes left
  secret = 'tok-2';
  assert.equal(await b.token('acme'), 'ghs_x');
  assert.equal(fetch.calls.length, 3, 'refreshed near expiry');
  assert.equal(fetch.calls[2].headers.Authorization, 'Bearer tok-2', 'the token file is read again');

  assert.equal(await b.token('someone-else'), null);
  assert.equal(await b.token(''), null);
});

test('broker failures are errors, not empty answers', async () => {
  const b = createBroker({ url: 'http://broker', fetch: fakeFetch(() => ({ status: 503 })) });
  await assert.rejects(b.installations(), /installations \(503\)/);
  await assert.rejects(b.token('acme'), /token \(503\)/);
  const bad = createBroker({ url: 'http://broker', fetch: fakeFetch(() => ({ status: 200, body: { token: 'x' } })) });
  await assert.rejects(bad.token('acme'), /malformed/);
});

test('repository creation goes to the broker; its refusal is the user\'s message', async () => {
  const fetch = fakeFetch((url, opts) => {
    const b = JSON.parse(opts.body);
    return b.owner === 'me' ? { status: 200, body: { url: 'https://github.com/me/x.git', htmlUrl: 'https://github.com/me/x' } }
      : { status: 400, body: { error: 'Not allowed there' } };
  });
  const b = createBroker({ url: 'http://broker', fetch });
  assert.deepEqual(await b.createRepo({ name: 'x', isPrivate: true, owner: 'me' }), { url: 'https://github.com/me/x.git', htmlUrl: 'https://github.com/me/x' });
  assert.equal(fetch.calls[0].url, 'http://broker/repos');
  assert.deepEqual(JSON.parse(fetch.calls[0].body), { name: 'x', private: true, owner: 'me' });
  assert.deepEqual(await b.createRepo({ name: 'x', owner: 'org' }), { error: 'Not allowed there' });
});

test('removing an installation: DELETE to the broker; not this Loop\'s is false; cached tokens forgotten', async () => {
  let gone = false;
  const fetch = fakeFetch((url, opts) => {
    if (url === 'http://broker/installations/7' && opts.method === 'DELETE') return gone ? { status: 404 } : (gone = true, { status: 204 });
    if (url === 'http://broker/installations/8' && opts.method === 'DELETE') return { status: 500 };
    if (url === 'http://broker/token') return gone ? { status: 404 } : { status: 200, body: { token: 'ghs_x', expiresAt: new Date(Date.now() + 3600_000).toISOString() } };
    return { status: 500 };
  });
  const b = createBroker({ url: 'http://broker', fetch });
  assert.equal(await b.token('acme'), 'ghs_x');
  assert.equal(await b.removeInstallation(7), true);
  assert.equal(fetch.calls.at(-1).method, 'DELETE');
  assert.equal(await b.token('acme'), null, 'not the cached token');
  assert.equal(await b.removeInstallation(7), false);
  await assert.rejects(b.removeInstallation(8), /remove installation \(500\)/);
});
