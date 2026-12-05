import { test } from 'node:test';
import assert from 'node:assert/strict';
import { domainsFromEnv, createDomains, withDomains } from '../src/app-domains.js';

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

const LIST = {
  manageUrl: 'https://example.com/account#domains', limit: 3,
  domains: [
    { name: 'b.example.com', status: 'active', release: 'shop', problem: null, under: '*.example.com' },
    { name: 'a.example.com', status: 'pending', release: 'shop', problem: 'The TXT record isn\'t there yet.' },
    { name: 'other.example', status: 'weird', release: '', problem: '' },
  ],
};

test('off unless a URL is set', () => {
  assert.equal(domainsFromEnv({}), null);
});

test('lists with the token file as bearer, cached for 30 s; a project\'s domains, routed first', async () => {
  let t = 0;
  let secret = 'tok-1';
  const fetch = fakeFetch(() => ({ status: 200, body: LIST }));
  const d = createDomains({ url: 'http://svc/domains', tokenFile: '/tok', fetch, readFile: () => `${secret}\n`, now: () => t });
  const list = await d.list();
  assert.equal(list.manageUrl, LIST.manageUrl);
  assert.equal(list.limit, 3);
  assert.deepEqual(list.domains[2], { name: 'other.example', status: 'pending', release: null, problem: null, under: null, manageUrl: null }, 'cleaned');
  assert.equal(list.domains[0].under, '*.example.com');
  assert.equal(fetch.calls[0].headers.Authorization, 'Bearer tok-1');
  assert.deepEqual((await d.forProject('shop')).map(x => x.name), ['b.example.com', 'a.example.com']);
  assert.equal(fetch.calls.length, 1, 'cached');
  t = 31_000;
  secret = 'tok-2';
  await d.list();
  assert.equal(fetch.calls.length, 2);
  assert.equal(fetch.calls[1].headers.Authorization, 'Bearer tok-2', 're-read');
  await d.list({ fresh: true });
  assert.equal(fetch.calls.length, 3);
});

test('attach PUTs the release, drops the cache, and passes errors on for the user', async () => {
  const fetch = fakeFetch((url, opts) => {
    if (opts.method !== 'PUT') return { status: 200, body: LIST };
    const { release } = JSON.parse(opts.body);
    if (release === 'nope') return { status: 400, body: { error: 'That project has no release.' } };
    return { status: 200, body: { name: 'a.example.com', status: 'active', release, problem: null } };
  });
  const d = createDomains({ url: 'http://svc/domains/', fetch });
  await d.list();
  assert.deepEqual(await d.attach('a.example.com', 'blog'), { name: 'a.example.com', status: 'active', release: 'blog', problem: null, under: null, manageUrl: null });
  assert.equal(fetch.calls[1].url, 'http://svc/domains/a.example.com');
  assert.deepEqual(JSON.parse(fetch.calls[1].body), { release: 'blog' });
  assert.deepEqual(await d.attach('a.example.com', 'nope'), { error: 'That project has no release.' });
  await d.attach('a.example.com', null);
  assert.deepEqual(JSON.parse(fetch.calls[3].body), { release: null });
  await d.list();
  assert.equal(fetch.calls.length, 5, 'listed again after a change');
});

test('the release\'s first port gets its first routed domain', () => {
  const ports = [{ containerPort: 8080, url: 'https://shop.t.apps.example' }, { containerPort: 9000 }];
  assert.deepEqual(withDomains(ports, [{ name: 'a.example.com', status: 'pending' }]), ports);
  assert.equal(withDomains(ports, [{ name: 'a.example.com', status: 'pending' }, { name: 'b.example.com', status: 'failing' }])[0].url, 'https://b.example.com');
  assert.deepEqual(withDomains([], [{ name: 'b.example.com', status: 'active' }]), []);
});

test('a wildcard maps nothing by itself; names under it are attached like any domain', async () => {
  const { projectDomains } = await import('../src/app-domains.js');
  const list = [
    { name: '*.example.com', status: 'active', release: null, problem: null },
    { name: 'example.com', status: 'pending', release: 'shop', problem: null },
    { name: 'dives.example.com', status: 'active', release: 'shop', problem: null, under: '*.example.com' },
  ];
  assert.deepEqual(projectDomains(list, 'shop').map(d => d.name), ['dives.example.com', 'example.com']);
  assert.deepEqual(projectDomains(list, 'docs'), []);
  assert.equal(withDomains([{ containerPort: 80 }], projectDomains(list, 'shop'))[0].url, 'https://dives.example.com');
});

test('what a typed hostname would be, from the list', async () => {
  const { classifyHostname } = await import('../../frontend/src/domain-hostname.js');
  const list = [
    { name: 'timmisiak.com', status: 'active', release: 'site', under: null },
    { name: '*.timmisiak.com', status: 'active', release: null, under: null },
    { name: 'test.timmisiak.com', status: 'active', release: 'divebot', under: '*.timmisiak.com' },
    { name: '*.timmisiak.dev', status: 'pending', release: null, under: null },
    { name: 'plain.example.org', status: 'pending', release: null, under: null },
  ];
  const k = h => { const c = classifyHostname(h, list, 'divebot'); return [c.kind, c.via ?? c.apex ?? c.from ?? null]; };
  assert.deepEqual(k(''), ['empty', null]);
  assert.deepEqual(k('not a host'), ['invalid', null]);
  assert.deepEqual(k('HTTPS://Test.timmisiak.com/x'), ['dup', '*.timmisiak.com']);
  assert.deepEqual(k('timmisiak.com'), ['inuse', 'timmisiak.com']);
  assert.equal(classifyHostname('timmisiak.com', list, 'divebot').from, 'site');
  assert.deepEqual(k('docs.timmisiak.com'), ['covered', '*.timmisiak.com']);
  assert.deepEqual(k('docs.timmisiak.dev'), ['unverified', '*.timmisiak.dev']);
  assert.deepEqual(k('plain.example.org'), ['unverified', 'plain.example.org']);
  assert.deepEqual(k('a.b.timmisiak.com'), ['deep', 'timmisiak.com']);
  assert.deepEqual(k('x.plain.example.org'), ['deep', 'plain.example.org']);
  assert.deepEqual(k('shop.example.net'), ['foreign', 'example.net']);
});

test('deleting a project detaches its domains, and only its', async () => {
  const state = [
    { name: 'a.example.com', status: 'active', release: 'shop', problem: null },
    { name: 'b.example.com', status: 'pending', release: 'shop', problem: null, under: '*.example.com' },
    { name: 'c.example.com', status: 'active', release: 'blog', problem: null },
  ];
  const fetch = fakeFetch((url, opts) => {
    if (opts.method !== 'PUT') return { status: 200, body: { domains: state } };
    const name = decodeURIComponent(url.split('/').pop());
    const d = state.find(x => x.name === name);
    d.release = JSON.parse(opts.body).release;
    return { status: 200, body: d };
  });
  const d = createDomains({ url: 'http://svc/domains', fetch });
  assert.deepEqual(await d.detachProject('shop'), ['a.example.com', 'b.example.com']);
  assert.deepEqual(state.map(x => x.release), [null, null, 'blog']);
  assert.deepEqual(await d.detachProject('none'), []);
});
