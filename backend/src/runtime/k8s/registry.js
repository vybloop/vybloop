// Loop's image registry over the OCI distribution API. By default the local
// zot on 127.0.0.1:5005: plain HTTP, no auth. Any other registry is spoken to
// over HTTPS (LOOP_REGISTRY_HTTP=1: plain HTTP for LOOP_REGISTRY's host too),
// with credentials from the docker config in DOCKER_CONFIG (config.json, as
// `docker login` writes it; the same file buildctl uses for pushes). Both
// challenges registries send are handled: Basic, and Bearer (the token flow:
// a token for the request's scope from the challenge's realm).
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?$/;

export function registryUrl(host, { env = process.env } = {}) {
  const own = (env.LOOP_REGISTRY || '').split('/')[0];
  const http = LOOPBACK.test(host) || (env.LOOP_REGISTRY_HTTP === '1' && host === own);
  return `${http ? 'http' : 'https'}://${host}`;
}

// { username, password } for a registry host from the docker config, or null.
// Keys may be bare hosts or URLs (`https://host/v1/`).
export function registryCredentials(host, { env = process.env } = {}) {
  let config;
  try {
    config = JSON.parse(readFileSync(join(env.DOCKER_CONFIG || join(homedir(), '.docker'), 'config.json'), 'utf8'));
  } catch {
    return null;
  }
  for (const [key, entry] of Object.entries(config.auths || {})) {
    if (key.replace(/^https?:\/\//, '').split('/')[0] !== host) continue;
    if (entry.username) return { username: entry.username, password: entry.password || '' };
    if (entry.auth) {
      const plain = Buffer.from(entry.auth, 'base64').toString('utf8');
      const i = plain.indexOf(':');
      if (i > 0) return { username: plain.slice(0, i), password: plain.slice(i + 1) };
    }
  }
  return null;
}

// `Bearer realm="…",service="…",scope="…"` -> { scheme, realm, service, scope }
export function parseChallenge(header) {
  const m = /^(\w+)\s*(.*)$/.exec(header || '');
  if (!m) return null;
  const out = { scheme: m[1].toLowerCase() };
  for (const [, k, v] of m[2].matchAll(/(\w+)="([^"]*)"/g)) out[k] = v;
  return out;
}

// Authorization headers that worked, per host and repository/action, until
// they expire; a Bearer token is scoped to one repository and action.
const authCache = new Map();

const basic = cred => `Basic ${Buffer.from(`${cred.username}:${cred.password}`).toString('base64')}`;

// fetch() against a registry, answering an auth challenge once.
export async function registryFetch(host, path, { method = 'GET', headers = {}, cacheKey = '' } = {}) {
  const url = `${registryUrl(host)}${path}`;
  // Keyed by what the token allows: GET and HEAD are both a pull, except
  // listing tags, which some registries scope apart (metadata_read).
  const action = method === 'DELETE' ? 'delete'
    : ['GET', 'HEAD'].includes(method) ? (/\/tags\/list(\?|$)/.test(path) ? 'list' : 'pull')
    : 'push';
  const key = `${host} ${action} ${cacheKey}`;
  const cached = authCache.get(key);
  const auth = cached && cached.expires > Date.now() ? { authorization: cached.header } : {};
  let res = await fetch(url, { method, headers: { ...headers, ...auth } });
  if (res.status !== 401) return res;
  const challenge = parseChallenge(res.headers.get('www-authenticate'));
  const cred = registryCredentials(host);
  let header;
  let ttl = 10 * 60_000;
  if (challenge?.scheme === 'basic') {
    if (!cred) throw new Error(`registry ${host} wants credentials, and DOCKER_CONFIG has none for it`);
    header = basic(cred);
  } else if (challenge?.scheme === 'bearer' && challenge.realm) {
    const tokenUrl = new URL(challenge.realm);
    if (challenge.service) tokenUrl.searchParams.set('service', challenge.service);
    if (challenge.scope) tokenUrl.searchParams.set('scope', challenge.scope);
    const tr = await fetch(tokenUrl, { headers: cred ? { authorization: basic(cred) } : {} });
    if (!tr.ok) throw new Error(`registry ${host}: token for ${challenge.scope || 'access'} → ${tr.status}${cred ? '' : ' (no credentials in DOCKER_CONFIG)'}`);
    const body = await tr.json();
    const token = body.token || body.access_token;
    if (!token) throw new Error(`registry ${host}: no token in the token response`);
    header = `Bearer ${token}`;
    // Renew a little before it runs out.
    ttl = Math.max(0, (Number(body.expires_in) || 60) - 10) * 1000;
  } else {
    return res;
  }
  res = await fetch(url, { method, headers: { ...headers, authorization: header } });
  if (res.status !== 401) authCache.set(key, { header, expires: Date.now() + ttl });
  return res;
}

// 127.0.0.1:5005/loop/x/sandbox:tag → { host, repo, ref }
export function parseRef(image) {
  const slash = image.indexOf('/');
  const host = image.slice(0, slash);
  let rest = image.slice(slash + 1);
  let ref = 'latest';
  const at = rest.indexOf('@');
  if (at !== -1) {
    ref = rest.slice(at + 1);
    rest = rest.slice(0, at);
  } else {
    const colon = rest.lastIndexOf(':');
    if (colon !== -1) {
      ref = rest.slice(colon + 1);
      rest = rest.slice(0, colon);
    }
  }
  return { host, repo: rest, ref };
}

// The manifest digest an image reference resolves to, or null if it's missing.
export async function manifestDigest(image) {
  const { host, repo, ref } = parseRef(image);
  const res = await registryFetch(host, `/v2/${repo}/manifests/${ref}`, { method: 'HEAD', headers: { Accept: ACCEPT }, cacheKey: repo });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`registry: HEAD ${image} → ${res.status}`);
  return res.headers.get('docker-content-digest');
}

export async function listTags(repoImage) {
  const { host, repo } = parseRef(`${repoImage}:x`);
  const res = await registryFetch(host, `/v2/${repo}/tags/list`, { cacheKey: repo });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`registry: tags of ${repoImage} → ${res.status}`);
  return (await res.json()).tags || [];
}

// Untag an image (the registry's GC then frees layers nothing else uses).
export async function deleteImage(image) {
  const digest = await manifestDigest(image);
  if (!digest) return false;
  const { host, repo } = parseRef(image);
  const res = await registryFetch(host, `/v2/${repo}/manifests/${digest}`, { method: 'DELETE', cacheKey: repo });
  return res.ok || res.status === 404;
}

// Every repository in the registry (`registry` is `host[/prefix]`; only the
// host is used). A registry may refuse it to a repository-scoped credential;
// pruning then works from rememberRepository()'s list.
export async function catalog(registry) {
  const host = registry.split('/')[0];
  // Pages of 1000 (registries cap n), following the Link header.
  const repos = [];
  let path = '/v2/_catalog?n=1000';
  while (path) {
    const res = await registryFetch(host, path);
    if (!res.ok) throw new Error(`registry: catalog → ${res.status}`);
    repos.push(...((await res.json()).repositories || []));
    path = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '')?.[1] || null;
    if (path?.startsWith('http')) path = new URL(path).pathname + new URL(path).search;
  }
  return repos;
}

// Repositories Loop has pushed to (`host/path`), kept so it can delete a
// deleted project's images without listing the registry.
export function repositoryList(file) {
  return {
    read() {
      try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
    },
    write(repos) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify([...new Set(repos)].sort(), null, 1));
      renameSync(`${file}.tmp`, file);
    },
    add(repo) {
      const repos = this.read();
      if (!repos.includes(repo)) this.write([...repos, repo]);
    },
    remove(repo) {
      const repos = this.read();
      if (repos.includes(repo)) this.write(repos.filter(r => r !== repo));
    },
  };
}
