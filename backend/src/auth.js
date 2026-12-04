// Optional login check: trust a JWT from a configured issuer. Off unless
// LOOP_AUTH_ISSUER is set; Loop then refuses every request (HTTP, the event
// streams, the WebSocket upgrade) without a valid token, except the sandbox
// API (its own tokens) and /healthz. Loop doesn't sign anyone in: something in
// front of it (a proxy that handles login) puts the token on each request it
// forwards.
//
//   LOOP_AUTH_ISSUER          required `iss`
//   LOOP_AUTH_AUDIENCE        required `aud` (one of them, if a list)
//   LOOP_AUTH_JWKS_URL        the issuer's public keys (JWK set), fetched and cached
//   LOOP_AUTH_PUBLIC_KEY      or one public key, PEM (LOOP_AUTH_PUBLIC_KEY_PATH: from a file)
//   LOOP_AUTH_SUBJECTS        optional: only these `sub`s (comma-separated)
//   LOOP_AUTH_HEADER          where the token is: `authorization` (Bearer, the
//                             default) or another header name holding it bare
//   LOOP_ALLOWED_ORIGINS      origins allowed to open WebSockets and send
//                             state-changing requests (default: the request's
//                             own host)
//   LOOP_AUTH_SIGNOUT_URL     optional: where the UI's Sign out goes
//   LOOP_AUTH_ACCOUNT_URL     optional: where the UI's account link goes
//
// Algorithms: RS256, ES256, EdDSA. The key's type must fit the token's
// algorithm, so a token can't choose how its signature is checked.
import { createPublicKey, verify as cryptoVerify } from 'crypto';
import { readFileSync } from 'fs';

const LEEWAY_S = 60;

export function authSettings(env = process.env) {
  if (!env.LOOP_AUTH_ISSUER) return { enabled: false };
  const publicKey = env.LOOP_AUTH_PUBLIC_KEY
    || (env.LOOP_AUTH_PUBLIC_KEY_PATH ? readFileSync(env.LOOP_AUTH_PUBLIC_KEY_PATH, 'utf8') : '');
  if (!env.LOOP_AUTH_AUDIENCE) throw new Error('LOOP_AUTH_ISSUER is set without LOOP_AUTH_AUDIENCE');
  if (!env.LOOP_AUTH_JWKS_URL && !publicKey) throw new Error('LOOP_AUTH_ISSUER is set without LOOP_AUTH_JWKS_URL or LOOP_AUTH_PUBLIC_KEY');
  const list = v => (v || '').split(',').map(s => s.trim()).filter(Boolean);
  return {
    enabled: true,
    issuer: env.LOOP_AUTH_ISSUER,
    audience: env.LOOP_AUTH_AUDIENCE,
    jwksUrl: env.LOOP_AUTH_JWKS_URL || null,
    publicKey: publicKey || null,
    subjects: list(env.LOOP_AUTH_SUBJECTS),
    header: (env.LOOP_AUTH_HEADER || 'authorization').toLowerCase(),
    origins: list(env.LOOP_ALLOWED_ORIGINS),
  };
}

const b64url = s => Buffer.from(s, 'base64url');

// Whether a key may verify a token signed with alg.
function keyFits(key, alg) {
  if (alg === 'RS256') return key.asymmetricKeyType === 'rsa';
  if (alg === 'ES256') return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
  if (alg === 'EdDSA') return key.asymmetricKeyType === 'ed25519';
  return false;
}

function signatureOk(alg, key, data, sig) {
  if (alg === 'RS256') return cryptoVerify('sha256', data, key, sig);
  if (alg === 'ES256') return cryptoVerify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig);
  if (alg === 'EdDSA') return cryptoVerify(null, data, key, sig);
  return false;
}

class AuthError extends Error {}

// Verify a compact JWT; resolves to its claims or throws AuthError.
// getKey(kid, alg) resolves to a KeyObject (or null).
export async function verifyJwt(token, { issuer, audience, subjects = [], getKey, now = Date.now() }) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) throw new AuthError('malformed token');
  let header, claims;
  try {
    header = JSON.parse(b64url(parts[0]).toString('utf8'));
    claims = JSON.parse(b64url(parts[1]).toString('utf8'));
  } catch {
    throw new AuthError('malformed token');
  }
  if (!['RS256', 'ES256', 'EdDSA'].includes(header.alg)) throw new AuthError(`algorithm ${header.alg} not accepted`);
  const key = await getKey(header.kid, header.alg);
  if (!key || !keyFits(key, header.alg)) throw new AuthError('no key for this token');
  if (!signatureOk(header.alg, key, Buffer.from(`${parts[0]}.${parts[1]}`), b64url(parts[2]))) {
    throw new AuthError('bad signature');
  }
  const t = Math.floor(now / 1000);
  if (typeof claims.exp !== 'number' || claims.exp + LEEWAY_S < t) throw new AuthError('token expired');
  if (typeof claims.nbf === 'number' && claims.nbf - LEEWAY_S > t) throw new AuthError('token not yet valid');
  if (claims.iss !== issuer) throw new AuthError('wrong issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(audience)) throw new AuthError('wrong audience');
  if (subjects.length && !subjects.includes(claims.sub)) throw new AuthError('not allowed here');
  return claims;
}

// getKey for a fixed PEM key or a JWK set fetched from a URL: cached for ten
// minutes, refetched (at most every 30 s) when a token names an unknown kid,
// which is how a key rotation reaches Loop.
export function keySource({ publicKey, jwksUrl, fetchImpl = fetch }) {
  if (publicKey) {
    const key = createPublicKey(publicKey);
    return async () => key;
  }
  let keys = new Map();
  let fetchedAt = 0;
  let inflight = null;
  async function refresh() {
    inflight ??= (async () => {
      const res = await fetchImpl(jwksUrl, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`JWKS ${jwksUrl} → ${res.status}`);
      const next = new Map();
      for (const jwk of (await res.json()).keys || []) {
        try { next.set(jwk.kid ?? '', createPublicKey({ key: jwk, format: 'jwk' })); } catch {}
      }
      keys = next;
      fetchedAt = Date.now();
    })().finally(() => { inflight = null; });
    return inflight;
  }
  return async (kid) => {
    const age = Date.now() - fetchedAt;
    if (age > 10 * 60_000 || (!keys.has(kid ?? '') && age > 30_000)) {
      try { await refresh(); } catch (err) {
        console.error('[auth] could not fetch the signing keys:', err.message);
      }
    }
    return keys.get(kid ?? '') ?? (kid === undefined && keys.size === 1 ? [...keys.values()][0] : null);
  };
}

function tokenFrom(req, header) {
  const v = req.headers[header];
  if (typeof v !== 'string') return null;
  if (header === 'authorization') return /^Bearer\s+(\S+)$/i.exec(v)?.[1] || null;
  return v.trim() || null;
}

// Whether the request's Origin (if any) may act on this Loop. Browsers send
// Origin on cross-site requests and WebSocket upgrades; a request without one
// isn't from another site's page.
export function originAllowed(req, origins) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origins.length) return origins.includes(origin);
  let host;
  try { host = new URL(origin).host; } catch { return false; }
  const own = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host === own;
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

// Returns { middleware, checkUpgrade } for the settings, or null when off.
// middleware(req, res, next): Express; skips paths in `open` (prefixes).
// checkUpgrade(req) resolves to claims or throws (with .status).
export function createAuth(settings, { open = [], getKey } = {}) {
  if (!settings.enabled) return null;
  const keys = getKey || keySource(settings);
  const check = async (req, { upgrade = false } = {}) => {
    if ((upgrade || !SAFE.has(req.method)) && !originAllowed(req, settings.origins)) {
      throw Object.assign(new AuthError('origin not allowed'), { status: 403 });
    }
    const token = tokenFrom(req, settings.header);
    if (!token) throw Object.assign(new AuthError('not signed in'), { status: 401 });
    try {
      return await verifyJwt(token, { ...settings, getKey: keys });
    } catch (err) {
      throw Object.assign(err instanceof AuthError ? err : new AuthError('could not check the token'), { status: 401 });
    }
  };
  return {
    middleware(req, res, next) {
      if (open.some(p => req.path === p || req.path.startsWith(`${p}/`))) return next();
      check(req).then(claims => { req.user = claims; next(); }, err => {
        res.status(err.status || 401).json({ error: err.message });
      });
    },
    checkUpgrade: req => check(req, { upgrade: true }),
  };
}

// Who is signed in and where their account lives, for the UI's account menu:
// the token's `name` and `email` claims when there's a login check (null
// without one), and two optional links, LOOP_AUTH_SIGNOUT_URL and
// LOOP_AUTH_ACCOUNT_URL (an http(s) URL or a path on this host).
export function sessionInfo(claims, env = process.env) {
  const text = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
  const link = v => (typeof v === 'string' && (/^https?:\/\/[^\s]+$/i.test(v) || /^\/(?![/\\])\S*$/.test(v)) ? v : null);
  return {
    user: claims ? { name: text(claims.name), email: text(claims.email) } : null,
    signOutUrl: link(env.LOOP_AUTH_SIGNOUT_URL),
    accountUrl: link(env.LOOP_AUTH_ACCOUNT_URL),
  };
}
