// GitHub authentication: acts as the "VybLoop" GitHub App when configured,
// asks a broker service for App credentials when one is configured
// (github-broker.js), otherwise falls back to a Personal Access Token
// ("PAT mode").
//
// App mode mints short-lived *installation access tokens* on demand (they
// expire ~1h), so callers must never cache them in a remote URL — the git
// credential broker (git-credential-broker.js) requests a fresh one per git op.
import { readFileSync, existsSync } from 'fs';
import { createSign } from 'crypto';
import { brokerFromEnv } from './github-broker.js';

// Set: the App's installations and tokens come from the broker; Loop holds
// no App key. The settings UI sees it as App mode.
const broker = brokerFromEnv(process.env);

const APP_ID = process.env.GITHUB_APP_ID || '';
const APP_SLUG = process.env.GITHUB_APP_SLUG || 'vybloop';
const PRIVATE_KEY_PATH = process.env.GITHUB_APP_PRIVATE_KEY_PATH || '/secrets/vybloop.pem';

// PAT (fallback mode). Sourced from the env or, if not set there, from the value
// persisted in config — data.js pushes that in via setStoredPat().
let storedPat = '';
export function setStoredPat(value) { storedPat = value || ''; }
function patValue() { return process.env.GITHUB_TOKEN || storedPat || ''; }
function patFromEnv() { return !!process.env.GITHUB_TOKEN; }

let privateKeyCache = null;
function readPrivateKey() {
  if (privateKeyCache !== null) return privateKeyCache;
  try {
    privateKeyCache = APP_ID && existsSync(PRIVATE_KEY_PATH)
      ? readFileSync(PRIVATE_KEY_PATH, 'utf8')
      : '';
  } catch (e) {
    console.error('[git-auth] failed to read private key:', e.message);
    privateKeyCache = '';
  }
  return privateKeyCache;
}

export function appConfigured() {
  return !!(APP_ID && readPrivateKey());
}

// --- App JWT (RS256, no external dependency) -------------------------------

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function generateJwt() {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  // Backdate iat by 60s to tolerate clock skew; GitHub caps exp at 10 min.
  const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: APP_ID }));
  const signingInput = `${header}.${payload}`;
  const signature = createSign('RSA-SHA256').update(signingInput).sign(readPrivateKey()).toString('base64url');
  return `${signingInput}.${signature}`;
}

async function ghApp(path, options = {}) {
  return fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${generateJwt()}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'loop-app',
      ...(options.headers || {}),
    },
  });
}

// --- Installations & installation tokens (cached) --------------------------

let installationsCache = { data: null, fetchedAt: 0 };
const INSTALL_TTL_MS = 60_000;

async function getInstallations() {
  if (installationsCache.data && Date.now() - installationsCache.fetchedAt < INSTALL_TTL_MS) {
    return installationsCache.data;
  }
  const resp = await ghApp('/app/installations');
  if (!resp.ok) throw new Error(`list installations failed (${resp.status})`);
  const data = await resp.json();
  installationsCache = { data, fetchedAt: Date.now() };
  return data;
}

const tokenCache = new Map(); // installationId -> { token, expiresAt }

async function getInstallationToken(id) {
  const cached = tokenCache.get(id);
  // Refresh while >5 min of life remains so a long git op never races expiry.
  if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
  const resp = await ghApp(`/app/installations/${id}/access_tokens`, { method: 'POST' });
  if (!resp.ok) throw new Error(`installation token failed (${resp.status})`);
  const data = await resp.json();
  tokenCache.set(id, { token: data.token, expiresAt: new Date(data.expires_at).getTime() });
  return data.token;
}

async function findInstallationForOwner(owner) {
  const lower = (owner || '').toLowerCase();
  const installs = await getInstallations();
  return installs.find(i => i.account?.login?.toLowerCase() === lower) || null;
}

// --- Public: credentials for git over HTTPS --------------------------------

// Returns { username, password } for the given repo owner, or null if we have
// no way to authenticate. App mode uses an installation token; PAT mode uses
// the token as the username (GitHub accepts either field).
// onError(err): the lookup failed (rather than found nothing); a PAT, if
// there is one, is still the answer.
export async function getCredentialForOwner(owner, { onError } = {}) {
  if (broker) {
    try {
      const token = await broker.token(owner);
      if (token) return { username: 'x-access-token', password: token };
      console.warn(`[git-auth] the GitHub broker has no installation for "${owner}"`);
    } catch (e) {
      console.error('[git-auth] broker credential error:', e.message);
      onError?.(e);
    }
  } else if (appConfigured()) {
    try {
      const inst = await findInstallationForOwner(owner);
      if (inst) {
        const token = await getInstallationToken(inst.id);
        return { username: 'x-access-token', password: token };
      }
      console.warn(`[git-auth] no installation grants access to "${owner}"`);
    } catch (e) {
      console.error('[git-auth] app credential error:', e.message);
      onError?.(e);
    }
  }
  const pat = patValue();
  if (pat) return { username: pat, password: 'x-oauth-basic' };
  return null;
}

// --- Public: status for the settings UI ------------------------------------

function manageUrlFor(install) {
  return install.account?.type === 'Organization'
    ? `https://github.com/organizations/${install.account.login}/settings/installations/${install.id}`
    : `https://github.com/settings/installations/${install.id}`;
}

// Broker mode: stop using one of the broker's installations (one it lists as
// removable). Throws a user-facing error otherwise.
export async function removeGithubInstallation(id) {
  if (!broker) throw Object.assign(new Error('GitHub accounts are managed on GitHub here.'), { status: 400 });
  if (!await broker.removeInstallation(id)) throw Object.assign(new Error('That account isn\'t connected to this Loop.'), { status: 404 });
}

export async function getGithubStatus() {
  const installUrl = `https://github.com/apps/${APP_SLUG}/installations/new`;
  const pat = { configured: !!patValue(), fromEnv: patFromEnv() };

  if (broker) {
    let installations = [];
    let url = installUrl;
    let connectUrl = null;
    let error = null;
    try {
      const data = await broker.installations();
      installations = data.installations;
      url = data.installUrl || installUrl;
      connectUrl = data.connectUrl || null;
    } catch (e) {
      error = e.message;
    }
    return {
      mode: 'app',
      slug: APP_SLUG,
      installUrl: url,
      connectUrl,
      installations,
      canCreateRepos: installations.some(i => i.canCreateRepos),
      error,
      pat,
    };
  }

  if (appConfigured()) {
    let installations = [];
    let error = null;
    try {
      installations = (await getInstallations()).map(i => ({
        id: i.id,
        account: i.account?.login,
        type: i.account?.type,
        manageUrl: manageUrlFor(i),
        canCreateRepos: i.account?.type === 'Organization' && i.permissions?.administration === 'write',
      }));
    } catch (e) {
      error = e.message;
    }
    return {
      mode: 'app',
      slug: APP_SLUG,
      appId: APP_ID,
      installUrl,
      installations,
      canCreateRepos: installations.some(i => i.canCreateRepos),
      error,
      pat,
    };
  }

  return {
    mode: pat.configured ? 'pat' : 'none',
    slug: APP_SLUG,
    installUrl,
    installations: [],
    canCreateRepos: pat.configured, // a PAT can create repos under /user/repos
    pat,
  };
}

// --- Public: where can we create a repo? -----------------------------------

// Accounts under which a new repository can actually be created. App mode: each
// installation on an organization where we have Administration access. PAT mode:
// the token's own user account (resolved for display). Empty => can't create.
export async function listRepoTargets() {
  if (broker || appConfigured()) {
    const status = await getGithubStatus();
    return status.installations
      .filter(i => i.canCreateRepos)
      .map(i => ({ login: i.account, type: i.type }));
  }
  const pat = patValue();
  if (!pat) return [];
  try {
    const resp = await fetch('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${pat}`, Accept: 'application/vnd.github+json', 'User-Agent': 'loop-app' },
    });
    if (resp.ok) {
      const user = await resp.json();
      return [{ login: user.login, type: 'User' }];
    }
  } catch { /* fall through */ }
  return [{ login: null, type: 'User' }];
}

// --- Public: repositories (the new-project "existing repository" list) ----

// The repositories this Loop can clone in `owner`'s account, most recently
// pushed first. App/broker mode: that account's installation token, so
// exactly what the installation covers (GET /installation/repositories).
// PAT mode: what the token's user can see (/user/repos), narrowed to `owner`
// if given. At most 1000. { repos } or { error } (for the user).
export async function listRepos(owner, { fetchImpl = fetch } = {}) {
  const appMode = !!(broker || appConfigured());
  let token;
  let url;
  if (appMode) {
    if (!owner) return { error: 'Choose an account.' };
    const cred = await getCredentialForOwner(owner);
    if (!cred || cred.username !== 'x-access-token') return { error: `This Loop can't use ${owner}'s repositories.` };
    token = cred.password;
    url = 'https://api.github.com/installation/repositories';
  } else {
    token = patValue();
    if (!token) return { error: 'No GitHub credentials configured' };
    url = 'https://api.github.com/user/repos?sort=pushed&affiliation=owner,collaborator,organization_member';
  }
  const raw = [];
  for (let page = 1; page <= 10; page++) {
    const resp = await fetchImpl(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'loop-app' },
    });
    if (!resp.ok) return { error: `GitHub didn't list the repositories (${resp.status}).` };
    const data = await resp.json();
    const items = Array.isArray(data) ? data : (data.repositories || []);
    raw.push(...items);
    if (items.length < 100) break;
  }
  return { repos: shapeRepos(raw, appMode ? null : owner) };
}

// GitHub's repository objects as the UI uses them, newest push first,
// only `owner`'s if given.
export function shapeRepos(raw, owner = null) {
  const lower = owner ? owner.toLowerCase() : null;
  return raw
    .filter(r => r && r.name && (!lower || r.owner?.login?.toLowerCase() === lower))
    .map(r => ({
      name: r.name,
      fullName: r.full_name,
      owner: r.owner?.login ?? '',
      private: !!r.private,
      description: r.description || '',
      pushedAt: r.pushed_at || r.updated_at || null,
      cloneUrl: r.clone_url,
      defaultBranch: r.default_branch || 'main',
    }))
    .sort((a, b) => String(b.pushedAt ?? '').localeCompare(String(a.pushedAt ?? '')));
}

// --- Public: create a repository (used by the new-project flow) ------------

async function ghJson(url, token, body) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'loop-app',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = await resp.json();
  if (!resp.ok) return { error: data.message || 'Failed to create repository' };
  return { url: data.clone_url, htmlUrl: data.html_url };
}

export async function createRepo({ name, isPrivate = false, owner }) {
  const body = { name, private: isPrivate, auto_init: true };
  if (broker || appConfigured()) {
    const status = await getGithubStatus();
    const targets = status.installations.filter(i => i.canCreateRepos);
    // Honor the requested owner; otherwise default to the first eligible target.
    const target = owner
      ? targets.find(i => i.account?.toLowerCase() === owner.toLowerCase())
      : targets[0];
    if (!target) {
      return { error: 'The GitHub App cannot create repositories here. Install it on an organization with Administration access, or paste an existing repository URL instead.' };
    }
    // The broker creates it (it may hold credentials an installation token
    // lacks, e.g. for a personal account).
    if (broker) return broker.createRepo({ name, isPrivate, owner: target.account });
    const token = await getInstallationToken(target.id);
    return ghJson(`https://api.github.com/orgs/${target.account}/repos`, token, body);
  }
  const pat = patValue();
  if (!pat) return { error: 'No GitHub credentials configured' };
  return ghJson('https://api.github.com/user/repos', pat, body);
}
