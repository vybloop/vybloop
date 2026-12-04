import './setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'http';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  registryUrl, registryCredentials, parseChallenge, manifestDigest, listTags, deleteImage, repositoryList,
} from '../src/runtime/k8s/registry.js';
import { imagePullSecrets } from '../src/runtime/k8s/instance.js';

const dir = mkdtempSync(join(tmpdir(), 'loop-registry-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function dockerConfig(auths) {
  const d = mkdtempSync(join(dir, 'cfg-'));
  writeFileSync(join(d, 'config.json'), JSON.stringify({ auths }));
  return d;
}

// A registry that wants a Bearer token (the token flow) or Basic auth.
// With `tagsScope`, listing tags needs that action instead of pull (as some
// registries scope it apart).
function fakeRegistry(scheme, { tagsScope } = {}) {
  const seen = { tokenRequests: [], deleted: [] };
  const server = createServer((req, res) => {
    const host = req.headers.host;
    const url = new URL(req.url, `http://${host}`);
    if (url.pathname === '/token') {
      seen.tokenRequests.push({ scope: url.searchParams.get('scope'), service: url.searchParams.get('service'), auth: req.headers.authorization });
      if (req.headers.authorization !== `Basic ${Buffer.from('tok:secret').toString('base64')}`) { res.statusCode = 401; return res.end(); }
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ token: `T:${url.searchParams.get('scope')}`, expires_in: 300 }));
    }
    const m = /^\/v2\/(.+)\/(manifests|tags)\/(.+)$/.exec(url.pathname);
    const repo = m?.[1];
    const action = req.method === 'DELETE' ? 'delete' : m?.[2] === 'tags' && tagsScope ? tagsScope : 'pull';
    const scope = `repository:${repo}:${action}`;
    const ok = scheme === 'bearer'
      ? req.headers.authorization === `Bearer T:${scope}`
      : req.headers.authorization === `Basic ${Buffer.from('tok:secret').toString('base64')}`;
    if (!ok) {
      res.statusCode = 401;
      res.setHeader('www-authenticate', scheme === 'bearer'
        ? `Bearer realm="http://${host}/token",service="fake",scope="${scope}"`
        : 'Basic realm="fake"');
      return res.end();
    }
    if (m[2] === 'tags') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ name: repo, tags: ['a', 'b'] })); }
    if (req.method === 'DELETE') { seen.deleted.push(`${repo}@${m[3]}`); res.statusCode = 202; return res.end(); }
    res.setHeader('docker-content-digest', 'sha256:abc');
    res.end();
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    after(() => server.close());
    resolve({ host: `127.0.0.1:${server.address().port}`, seen });
  }));
}

test('plain HTTP for loopback registries (and LOOP_REGISTRY_HTTP=1), HTTPS otherwise', () => {
  assert.equal(registryUrl('127.0.0.1:5005', { env: {} }), 'http://127.0.0.1:5005');
  assert.equal(registryUrl('localhost:5000', { env: {} }), 'http://localhost:5000');
  assert.equal(registryUrl('reg.example.com', { env: {} }), 'https://reg.example.com');
  assert.equal(registryUrl('zot.svc:5000', { env: { LOOP_REGISTRY: 'zot.svc:5000', LOOP_REGISTRY_HTTP: '1' } }), 'http://zot.svc:5000');
  assert.equal(registryUrl('other.svc:5000', { env: { LOOP_REGISTRY: 'zot.svc:5000', LOOP_REGISTRY_HTTP: '1' } }), 'https://other.svc:5000');
});

test('credentials come from the docker config, as auth or username/password', () => {
  const env = { DOCKER_CONFIG: dockerConfig({
    'https://reg.example.com/v1/': { auth: Buffer.from('u:p:with:colons').toString('base64') },
    'other.example.com': { username: 'v', password: 'q' },
  }) };
  assert.deepEqual(registryCredentials('reg.example.com', { env }), { username: 'u', password: 'p:with:colons' });
  assert.deepEqual(registryCredentials('other.example.com', { env }), { username: 'v', password: 'q' });
  assert.equal(registryCredentials('nope.example.com', { env }), null);
  assert.equal(registryCredentials('reg.example.com', { env: { DOCKER_CONFIG: join(dir, 'missing') } }), null);
});

test('challenges parse with quoted commas', () => {
  assert.deepEqual(parseChallenge('Bearer realm="https://r/oauth2/token",service="r",scope="repository:a/b:pull,push"'),
    { scheme: 'bearer', realm: 'https://r/oauth2/token', service: 'r', scope: 'repository:a/b:pull,push' });
});

test('the Bearer token flow: a token per repository and action, cached', async () => {
  const { host, seen } = await fakeRegistry('bearer');
  process.env.DOCKER_CONFIG = dockerConfig({ [host]: { username: 'tok', password: 'secret' } });
  try {
    assert.equal(await manifestDigest(`${host}/t1/loop/x/sandbox:abc`), 'sha256:abc');
    assert.equal(await manifestDigest(`${host}/t1/loop/x/sandbox:def`), 'sha256:abc');
    assert.deepEqual(await listTags(`${host}/t1/loop/x/sandbox`), ['a', 'b']);
    // One for manifests (reused across tags), one for listing tags.
    assert.equal(seen.tokenRequests.length, 2, 'a token per repository and action, reused');
    assert.equal(seen.tokenRequests[0].service, 'fake');
    assert.equal(await deleteImage(`${host}/t1/loop/x/sandbox:abc`), true);
    assert.deepEqual(seen.deleted, ['t1/loop/x/sandbox@sha256:abc']);
    assert.equal(seen.tokenRequests.at(-1).scope, 'repository:t1/loop/x/sandbox:delete');
  } finally {
    delete process.env.DOCKER_CONFIG;
  }
});

test('a registry that scopes tag listing apart: one token each, both cached', async () => {
  const { host, seen } = await fakeRegistry('bearer', { tagsScope: 'metadata_read' });
  process.env.DOCKER_CONFIG = dockerConfig({ [host]: { username: 'tok', password: 'secret' } });
  try {
    for (let i = 0; i < 2; i++) {
      assert.equal(await manifestDigest(`${host}/t2/loop/x/sandbox:abc`), 'sha256:abc');
      assert.deepEqual(await listTags(`${host}/t2/loop/x/sandbox`), ['a', 'b']);
    }
    assert.deepEqual(seen.tokenRequests.map(r => r.scope),
      ['repository:t2/loop/x/sandbox:pull', 'repository:t2/loop/x/sandbox:metadata_read']);
  } finally {
    delete process.env.DOCKER_CONFIG;
  }
});

test('Basic auth, and a clear error without credentials', async () => {
  const { host } = await fakeRegistry('basic');
  process.env.DOCKER_CONFIG = dockerConfig({ [host]: { username: 'tok', password: 'secret' } });
  try {
    assert.equal(await manifestDigest(`${host}/r/img:1`), 'sha256:abc');
  } finally {
    delete process.env.DOCKER_CONFIG;
  }
  process.env.DOCKER_CONFIG = dockerConfig({});
  try {
    await assert.rejects(manifestDigest(`${host}/r2/img:1`), /DOCKER_CONFIG has none/);
  } finally {
    delete process.env.DOCKER_CONFIG;
  }
});

test('the pushed-repository list', () => {
  const list = repositoryList(join(dir, 'state', 'repos.json'));
  assert.deepEqual(list.read(), []);
  list.add('h/a'); list.add('h/b'); list.add('h/a');
  assert.deepEqual(list.read(), ['h/a', 'h/b']);
  list.remove('h/a');
  assert.deepEqual(list.read(), ['h/b']);
});

test('LOOP_IMAGE_PULL_SECRET names the pods\' pull secret', () => {
  assert.deepEqual(imagePullSecrets({}), {});
  assert.deepEqual(imagePullSecrets({ LOOP_IMAGE_PULL_SECRET: 'reg' }), { imagePullSecrets: [{ name: 'reg' }] });
});
