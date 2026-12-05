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
    { name: 'b.example.com', status: 'active', release: 'shop', problem: null },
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
  assert.deepEqual(list.domains[2], { name: 'other.example', status: 'pending', release: null, problem: null }, 'cleaned');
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
  assert.deepEqual(await d.attach('a.example.com', 'blog'), { name: 'a.example.com', status: 'active', release: 'blog', problem: null });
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

test('a wildcard gives every project a name under it; names of their own come first', async () => {
  const { projectDomains } = await import('../src/app-domains.js');
  const list = [
    { name: '*.example.com', status: 'active', release: null, problem: null },
    { name: 'example.com', status: 'active', release: 'shop', problem: null },
    { name: 'blog.example.com', status: 'pending', release: 'other', problem: 'x' },
  ];
  assert.deepEqual(projectDomains(list, 'shop').map(d => [d.name, d.wildcard ?? null]),
    [['example.com', null], ['shop.example.com', '*.example.com']]);
  assert.deepEqual(projectDomains(list, 'blog').map(d => d.name), [], 'blog.example.com is taken by another release');
  assert.deepEqual(projectDomains(list, 'x_y'), [], 'not a label');
  assert.equal(withDomains([{ containerPort: 80 }], projectDomains(list, 'docs'))[0].url, 'https://docs.example.com');
});
