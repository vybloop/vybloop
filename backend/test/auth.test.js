import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHmac } from 'crypto';
import express from 'express';
import { authSettings, verifyJwt, keySource, originAllowed, createAuth, sessionInfo } from '../src/auth.js';

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ed = generateKeyPairSync('ed25519');

function jwt(claims, { alg = 'RS256', kid, key = rsa.privateKey } = {}) {
  const head = b64({ alg, typ: 'JWT', ...(kid ? { kid } : {}) });
  const body = b64(claims);
  const data = Buffer.from(`${head}.${body}`);
  const sig = alg === 'RS256' ? sign('sha256', data, key)
    : alg === 'ES256' ? sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' })
    : alg === 'EdDSA' ? sign(null, data, key)
    : createHmac('sha256', key).update(data).digest();
  return `${head}.${body}.${sig.toString('base64url')}`;
}
const now = Date.now();
const good = (over = {}) => ({ iss: 'https://login.example', aud: 'loop-x', sub: 'u1', exp: Math.floor(now / 1000) + 300, ...over });
const opts = (key, over = {}) => ({ issuer: 'https://login.example', audience: 'loop-x', getKey: async () => key, now, ...over });

test('settings: off by default; misconfiguration refuses to start', () => {
  assert.deepEqual(authSettings({}), { enabled: false });
  assert.throws(() => authSettings({ LOOP_AUTH_ISSUER: 'i' }), /LOOP_AUTH_AUDIENCE/);
  assert.throws(() => authSettings({ LOOP_AUTH_ISSUER: 'i', LOOP_AUTH_AUDIENCE: 'a' }), /JWKS_URL or LOOP_AUTH_PUBLIC_KEY/);
  const s = authSettings({ LOOP_AUTH_ISSUER: 'i', LOOP_AUTH_AUDIENCE: 'a', LOOP_AUTH_JWKS_URL: 'https://k', LOOP_AUTH_SUBJECTS: 'a, b', LOOP_ALLOWED_ORIGINS: 'https://x' });
  assert.deepEqual([s.enabled, s.subjects, s.origins, s.header], [true, ['a', 'b'], ['https://x'], 'authorization']);
});

test('RS256, ES256 and EdDSA tokens verify', async () => {
  assert.equal((await verifyJwt(jwt(good()), opts(rsa.publicKey))).sub, 'u1');
  assert.equal((await verifyJwt(jwt(good(), { alg: 'ES256', key: ec.privateKey }), opts(ec.publicKey))).sub, 'u1');
  assert.equal((await verifyJwt(jwt(good(), { alg: 'EdDSA', key: ed.privateKey }), opts(ed.publicKey))).sub, 'u1');
  assert.equal((await verifyJwt(jwt(good({ aud: ['other', 'loop-x'] })), opts(rsa.publicKey))).sub, 'u1');
});

test('bad tokens are refused', async () => {
  const no = (token, o = opts(rsa.publicKey), re) => assert.rejects(verifyJwt(token, o), re);
  await no(jwt(good({ exp: Math.floor(now / 1000) - 120 })), undefined, /expired/);
  await no(jwt({ ...good(), exp: undefined }), undefined, /expired/);
  await no(jwt(good({ nbf: Math.floor(now / 1000) + 600 })), undefined, /not yet/);
  await no(jwt(good({ iss: 'https://evil' })), undefined, /issuer/);
  await no(jwt(good({ aud: 'loop-y' })), undefined, /audience/);
  await no(jwt(good({ sub: 'u2' })), opts(rsa.publicKey, { subjects: ['u1'] }), /not allowed/);
  await no(jwt(good(), { key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }), undefined, /signature/);
  // Tampered claims under the original signature.
  const [h, , s] = jwt(good()).split('.');
  await no(`${h}.${b64(good({ sub: 'admin' }))}.${s}`, undefined, /signature/);
  // alg none, and HS256 signed with the public key as the secret (alg confusion).
  await no(`${b64({ alg: 'none' })}.${b64(good())}.`, undefined, /not accepted/);
  const pem = rsa.publicKey.export({ type: 'spki', format: 'pem' });
  await no(jwt(good(), { alg: 'HS256', key: pem }), undefined, /not accepted/);
  // An ES256 token can't be checked with an RSA key, nor EdDSA with an EC key.
  await no(jwt(good(), { alg: 'ES256', key: ec.privateKey }), undefined, /no key/);
  await no(jwt(good(), { alg: 'EdDSA', key: ed.privateKey }), opts(ec.publicKey), /no key/);
  await no('garbage', undefined, /malformed/);
});

test('JWKS: keys by kid, refetched for an unknown kid (rotation)', async () => {
  let served = [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1' }];
  let fetches = 0;
  const fetchImpl = async () => { fetches++; return { ok: true, json: async () => ({ keys: served }) }; };
  const getKey = keySource({ jwksUrl: 'https://login.example/jwks', fetchImpl });
  assert.equal((await verifyJwt(jwt(good(), { kid: 'k1' }), opts(null, { getKey }))).sub, 'u1');
  await verifyJwt(jwt(good(), { kid: 'k1' }), opts(null, { getKey }));
  assert.equal(fetches, 1, 'cached');
  served = [{ ...ec.publicKey.export({ format: 'jwk' }), kid: 'k2' }];
  // Within 30 s of the last fetch an unknown kid doesn't refetch...
  await assert.rejects(verifyJwt(jwt(good(), { alg: 'ES256', key: ec.privateKey, kid: 'k2' }), opts(null, { getKey })), /no key/);
  assert.equal(fetches, 1);
});

test('origins: own host by default, or the configured list', () => {
  const req = (origin, host = 'loop.example', fwd) => ({ headers: { ...(origin ? { origin } : {}), host, ...(fwd ? { 'x-forwarded-host': fwd } : {}) } });
  assert.equal(originAllowed(req(null), []), true);
  assert.equal(originAllowed(req('https://loop.example'), []), true);
  assert.equal(originAllowed(req('https://evil.example'), []), false);
  assert.equal(originAllowed(req('https://loop.example', 'loop:9876', 'loop.example'), []), true);
  assert.equal(originAllowed(req('https://loop.example'), ['https://ui.example']), false);
  assert.equal(originAllowed(req('https://ui.example'), ['https://ui.example']), true);
  assert.equal(originAllowed(req('null'), []), false);
});

test('middleware and upgrade check', async () => {
  const settings = { ...authSettings({ LOOP_AUTH_ISSUER: 'https://login.example', LOOP_AUTH_AUDIENCE: 'loop-x', LOOP_AUTH_JWKS_URL: 'https://unused' }) };
  const auth = createAuth(settings, { open: ['/sandbox-api/v1'], getKey: async () => rsa.publicKey });
  const app = express();
  app.use(auth.middleware);
  app.all('*', (req, res) => res.json({ sub: req.user?.sub ?? null }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const bearer = { authorization: `Bearer ${jwt(good())}` };
  assert.equal((await fetch(`${base}/api/projects`)).status, 401);
  assert.equal((await fetch(`${base}/api/projects`, { headers: { authorization: 'Bearer x.y.z' } })).status, 401);
  assert.deepEqual(await (await fetch(`${base}/api/projects`, { headers: bearer })).json(), { sub: 'u1' });
  assert.deepEqual(await (await fetch(`${base}/sandbox-api/v1/events`, { method: 'POST' })).json(), { sub: null });
  // A state change from another site's page is refused even with a token.
  assert.equal((await fetch(`${base}/api/projects`, { method: 'POST', headers: { ...bearer, origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${base}/api/projects`, { method: 'POST', headers: { ...bearer, origin: base } })).status, 200);

  const upgradeReq = headers => ({ method: 'GET', headers: { host: '127.0.0.1', ...headers } });
  assert.equal((await auth.checkUpgrade(upgradeReq({ ...bearer, origin: 'http://127.0.0.1' }))).sub, 'u1');
  await assert.rejects(auth.checkUpgrade(upgradeReq({ ...bearer, origin: 'https://evil.example' })), e => e.status === 403);
  await assert.rejects(auth.checkUpgrade(upgradeReq({})), e => e.status === 401);
  assert.equal(createAuth({ enabled: false }), null);
});

test('session info: name and email from the token, links only when safe', () => {
  assert.deepEqual(sessionInfo(null, {}), { user: null, signOutUrl: null, accountUrl: null });
  const s = sessionInfo({ sub: 'u1', name: ' Ada ', email: 'ada@example.com' },
    { LOOP_AUTH_SIGNOUT_URL: '/_auth/logout', LOOP_AUTH_ACCOUNT_URL: 'https://example.com/account' });
  assert.deepEqual(s, { user: { name: 'Ada', email: 'ada@example.com' }, signOutUrl: '/_auth/logout', accountUrl: 'https://example.com/account' });
  assert.deepEqual(sessionInfo({ sub: 'u1', name: 7 }, {}).user, { name: null, email: null });
  for (const bad of ['javascript:alert(1)', '//evil.example/x', '/\\evil', 'data:text/html,x', 'relative/path']) {
    assert.equal(sessionInfo(null, { LOOP_AUTH_SIGNOUT_URL: bad }).signOutUrl, null, bad);
  }
});
