// GitHub through a broker: instead of holding a GitHub App's private key,
// Loop asks a separate service for the installations it may use and for
// short-lived installation tokens. For deployments where something else
// owns the App (and decides which installations this Loop may use).
//
// Settings: LOOP_GITHUB_BROKER_URL (base URL) and, optionally,
// LOOP_GITHUB_BROKER_TOKEN_FILE: a bearer token sent with every call,
// re-read each time (so a rotated file, e.g. a projected service-account
// token, is picked up).
//
// The broker's API:
//   GET  <url>/installations
//        200 { installUrl, connectUrl?, installations: [{ id, account, type, manageUrl, canCreateRepos, removable?, note? }] }
//            connectUrl: where a user links (or re-links) their own GitHub
//            account, for installations made elsewhere or lapsed access
//            manageUrl: may be null (no settings page this user can open)
//            removable: this Loop may stop using it (DELETE below)
//            note: a short line on what this Loop can use there, for the user
//   DELETE <url>/installations/<id>
//        204                        this Loop no longer uses that installation
//                                   (it stays installed on GitHub)
//        404                        not one of this Loop's
//   POST <url>/token   { "owner": "<account login>" }
//        200 { token, expiresAt }   an installation token for that account
//        404                        no installation for that account
//   POST <url>/repos   { "name", "private", "owner" }
//        200 { url, htmlUrl }       created (clone URL, page)
//        4xx { error }              not possible there; the message is for the user
import { readFileSync } from 'fs';

// Tokens are reused until this close to expiry.
const REFRESH_MS = 5 * 60_000;

export function brokerFromEnv(env = process.env, deps = {}) {
  const url = (env.LOOP_GITHUB_BROKER_URL || '').replace(/\/+$/, '');
  if (!url) return null;
  return createBroker({ url, tokenFile: env.LOOP_GITHUB_BROKER_TOKEN_FILE || '', ...deps });
}

export function createBroker({ url, tokenFile = '', fetch: doFetch = fetch, readFile = p => readFileSync(p, 'utf8'), now = Date.now }) {
  const headers = () => {
    const h = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (tokenFile) h.Authorization = `Bearer ${readFile(tokenFile).trim()}`;
    return h;
  };
  const tokens = new Map(); // lower-case owner -> { token, expiresAt }

  return {
    async installations() {
      const resp = await doFetch(`${url}/installations`, { headers: headers() });
      if (!resp.ok) throw new Error(`GitHub broker: installations (${resp.status})`);
      const data = await resp.json();
      return {
        installUrl: data.installUrl || null,
        connectUrl: typeof data.connectUrl === 'string' && /^https?:\/\//i.test(data.connectUrl) ? data.connectUrl : null,
        installations: Array.isArray(data.installations) ? data.installations : [],
      };
    },

    // Create a repository under `owner` (an account the installations list
    // says canCreateRepos). { url, htmlUrl } or { error }.
    async createRepo({ name, isPrivate, owner }) {
      const resp = await doFetch(`${url}/repos`, { method: 'POST', headers: headers(), body: JSON.stringify({ name, private: !!isPrivate, owner }) });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) return { error: data.error || `GitHub broker: create repository (${resp.status})` };
      return { url: data.url, htmlUrl: data.htmlUrl };
    },

    // Stop using an installation (one the list says is removable). True if
    // it was this Loop's.
    async removeInstallation(id) {
      const resp = await doFetch(`${url}/installations/${encodeURIComponent(id)}`, { method: 'DELETE', headers: headers() });
      if (resp.status === 404) return false;
      if (!resp.ok) throw new Error(`GitHub broker: remove installation (${resp.status})`);
      tokens.clear(); // which account it was is the broker's to say
      return true;
    },

    // An installation token for the account, or null if the broker has none.
    async token(owner) {
      const key = String(owner || '').toLowerCase();
      if (!key) return null;
      const hit = tokens.get(key);
      if (hit && hit.expiresAt - now() > REFRESH_MS) return hit.token;
      const resp = await doFetch(`${url}/token`, { method: 'POST', headers: headers(), body: JSON.stringify({ owner }) });
      if (resp.status === 404) { tokens.delete(key); return null; }
      if (!resp.ok) throw new Error(`GitHub broker: token (${resp.status})`);
      const data = await resp.json();
      const expiresAt = new Date(data.expiresAt).getTime();
      if (!data.token || !Number.isFinite(expiresAt)) throw new Error('GitHub broker: malformed token answer');
      tokens.set(key, { token: data.token, expiresAt });
      return data.token;
    },
  };
}
