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
//           under: for a hostname under a wildcard, the wildcard
//           manageUrl (optional): where this domain's DNS is set up
//           A wildcard, `*.example.com` (release null), serves nothing by
//           itself: any name under it can be attached to a release with
//           PUT <url>/<name>, which creates it (and detaching removes it).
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
  under: typeof d.under === 'string' && d.under.startsWith('*.') ? d.under : null,
  manageUrl: typeof d.manageUrl === 'string' && /^https?:\/\//i.test(d.manageUrl) ? d.manageUrl : null,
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

    // Detach every domain from a project's release (the project is being
    // deleted). The names detached; a refusal is logged and skipped.
    async detachProject(id) {
      const { domains } = await this.list({ fresh: true });
      const done = [];
      for (const d of domains.filter(x => x.release === id)) {
        const r = await this.attach(d.name, null);
        if (r.error) console.error(`[domains] detaching ${d.name} from ${id}: ${r.error}`);
        else done.push(d.name);
      }
      return done;
    },

    // A project's domains, routed ones first.
    async forProject(id) {
      return projectDomains((await this.list()).domains, id);
    },
  };
}

// A project's domains: those attached to its release, routed ones first.
export function projectDomains(domains, id) {
  return domains.filter(d => d.release === id)
    .sort((a, b) => Number(ROUTED.has(b.status)) - Number(ROUTED.has(a.status)) || a.name.localeCompare(b.name));
}

// The release's ports with its first routed domain as the first port's URL.
export function withDomains(ports, domains) {
  const routed = domains.find(d => ROUTED.has(d.status));
  if (!routed || !ports.length) return ports;
  return ports.map((p, i) => i === 0 ? { ...p, url: `https://${routed.name}` } : p);
}

export const appDomains = domainsFromEnv();
