// Custom domains for releases, from a domains service. Loop doesn't verify
// domains, route them or get their certificates: the service and whatever
// routes hostnames to the Services do. Loop lists the domains it may use,
// attaches one to a project's release, and shows the release at its domain.
//
// Settings: LOOP_DOMAINS_URL (base URL) and, optionally,
// LOOP_DOMAINS_TOKEN_FILE: a bearer token sent with every call, re-read each
// time (as LOOP_GITHUB_BROKER_TOKEN_FILE).
//
// The service's API:
//   GET <url>
//       200 { manageUrl, limit, domains: [{ name, status, release, problem }] }
//           status: pending | active | failing | suspended
//           release: the project id it's attached to, or null
//           problem: a sentence for the user, or null
//           manageUrl: where domains are added and their DNS set up
//           A wildcard, `*.example.com` (release null), serves every
//           project's release at <project id>.example.com.
//   PUT <url>/<name>   { "release": "<project id>" | null }
//       200 the domain, as listed
//       4xx { error }   the message is for the user
import { readFileSync } from 'fs';

const CACHE_MS = 30_000;
const STATUSES = new Set(['pending', 'active', 'failing', 'suspended']);
// Statuses the domain is routed in: the release is reached there.
export const ROUTED = new Set(['active', 'failing']);

// This Loop's domains service, or null when none is configured.
export function domainsFromEnv(env = process.env, deps = {}) {
  const url = (env.LOOP_DOMAINS_URL || '').replace(/\/+$/, '');
  if (!url) return null;
  return createDomains({ url, tokenFile: env.LOOP_DOMAINS_TOKEN_FILE || '', ...deps });
}

const clean = d => ({
  name: String(d.name),
  status: STATUSES.has(d.status) ? d.status : 'pending',
  release: typeof d.release === 'string' && d.release ? d.release : null,
  problem: typeof d.problem === 'string' && d.problem ? d.problem : null,
});

export function createDomains({ url, tokenFile = '', fetch: doFetch = fetch, readFile = p => readFileSync(p, 'utf8'), now = Date.now }) {
  url = url.replace(/\/+$/, '');
  const headers = () => {
    const h = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (tokenFile) h.Authorization = `Bearer ${readFile(tokenFile).trim()}`;
    return h;
  };
  let cache = null; // { at, data }
  let inflight = null;

  async function fetchList() {
    const resp = await doFetch(url, { headers: headers() });
    if (!resp.ok) throw new Error(`domains service: list (${resp.status})`);
    const data = await resp.json();
    return {
      manageUrl: typeof data.manageUrl === 'string' && /^https?:\/\//i.test(data.manageUrl) ? data.manageUrl : null,
      limit: Number.isFinite(data.limit) ? data.limit : null,
      domains: Array.isArray(data.domains) ? data.domains.filter(d => d && typeof d.name === 'string').map(clean) : [],
    };
  }

  return {
    // { manageUrl, limit, domains }. Cached for 30 s; `fresh` asks again.
    async list({ fresh = false } = {}) {
      if (!fresh && cache && now() - cache.at < CACHE_MS) return cache.data;
      inflight ??= fetchList().then(data => { cache = { at: now(), data }; return data; }).finally(() => { inflight = null; });
      return inflight;
    },

    // Attach the domain to a project's release (null: detach). The domain as
    // listed, or { error } for the user.
    async attach(name, release) {
      const resp = await doFetch(`${url}/${encodeURIComponent(name)}`, {
        method: 'PUT', headers: headers(), body: JSON.stringify({ release: release ?? null }),
      });
      const data = await resp.json().catch(() => ({}));
      cache = null;
      if (!resp.ok) return { error: data.error || `domains service: attach (${resp.status})` };
      return clean(data);
    },

    // A project's domains, routed ones first.
    async forProject(id) {
      return projectDomains((await this.list()).domains, id);
    },
  };
}

// A project's domains: those attached to its release, then its names under
// wildcards (`wildcard` says which), routed ones first. A name of its own
// that another release has wins over the wildcard's.
export function projectDomains(domains, id) {
  const own = domains.filter(d => d.release === id && !d.name.startsWith('*.'));
  const taken = new Set(domains.map(d => d.name));
  const label = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(id);
  const wild = !label ? [] : domains.filter(d => d.name.startsWith('*.'))
    .map(d => ({ name: `${id}.${d.name.slice(2)}`, status: d.status, release: id, problem: d.problem, wildcard: d.name }))
    .filter(d => !taken.has(d.name));
  const routed = d => Number(ROUTED.has(d.status));
  return [...own, ...wild].sort((a, b) => routed(b) - routed(a) || Number(!!a.wildcard) - Number(!!b.wildcard) || a.name.localeCompare(b.name));
}

// The release's ports with its first routed domain as the first port's URL.
export function withDomains(ports, domains) {
  const routed = domains.find(d => ROUTED.has(d.status));
  if (!routed || !ports.length) return ports;
  return ports.map((p, i) => i === 0 ? { ...p, url: `https://${routed.name}` } : p);
}

export const appDomains = domainsFromEnv();
