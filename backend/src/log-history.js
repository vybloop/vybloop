// A project's log history (the Logs page): its dev server's and
// releases' output, searched over past hours or days. Loop doesn't collect
// or store it; a log history service does, and Loop asks it.
//
// Settings: LOOP_LOGS_URL, the service's base, and, optionally,
// LOOP_LOGS_TOKEN_FILE: a bearer token sent with every call, re-read each
// time (as LOOP_METRICS_TOKEN_FILE).
//
// The service answers GET <url>/search with
//   project   the project id (workstreams included), required
//   kind      dev or release; absent: both
//   q         text to find (case-insensitive substring); absent: every line
//   start,end the range, ms since the epoch
//   limit     the most lines to return
//   service   a compose service's lines only; repeated for several; absent:
//             every service (a service that ignores it costs only speed:
//             Loop filters the answer too)
// with JSON { lines: [{ time, msg, kind, service }], more } newest first
// (`more`: there are older lines in the range), and optionally `notice` (a
// sentence to show, e.g. that lines were dropped), `off: true` (the service
// keeps nothing for this Loop) and `manageUrl` (where that's changed).
//
// Optionally it also answers GET <url>/counts, for the chart above the lines:
// project, kind, q, service, start and end as above, and step (ms; start and
// end are multiples of it), with { counts: [n, …], matches?: [n, …] }: lines
// per step, and with q also those matching it. A 404 means no chart.
import { readFileSync } from 'fs';

export const RANGES = { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 86400_000, '7d': 7 * 86400_000 };
export const PAGE = 200;
// The chart's steps: 60, 72, 96 and 84 bars.
export const STEPS = { '1h': 60_000, '6h': 300_000, '24h': 900_000, '7d': 2 * 3600_000 };
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export function logHistoryFromEnv(env = process.env, deps = {}) {
  const url = (env.LOOP_LOGS_URL || '').replace(/\/+$/, '');
  if (!url) return null;
  return createLogHistory({ url, tokenFile: env.LOOP_LOGS_TOKEN_FILE || '', ...deps });
}

const bad = message => Object.assign(new Error(message), { status: 400 });

export function createLogHistory({ url, tokenFile = '', fetch: doFetch = fetch, readFile = p => readFileSync(p, 'utf8'), now = Date.now }) {
  url = url.replace(/\/+$/, '');

  function check({ kind, q, range, services }) {
    if (kind && kind !== 'dev' && kind !== 'release') throw bad('kind is dev or release');
    if (!RANGES[range]) throw bad(`range is one of ${Object.keys(RANGES).join(', ')}`);
    if (q.length > 200) throw bad('That search is too long.');
    if (services && (services.length > 50 || !services.every(s => SERVICE.test(s)))) throw bad('No such service.');
  }

  async function get(path, params, { kind, q, services }) {
    if (kind) params.set('kind', kind);
    if (q) params.set('q', q);
    for (const s of services ?? []) params.append('service', s);
    const headers = { Accept: 'application/json' };
    if (tokenFile) headers.Authorization = `Bearer ${readFile(tokenFile).trim()}`;
    const resp = await doFetch(`${url}${path}?${params}`, { headers, signal: AbortSignal.timeout(20_000) });
    return { resp, body: await resp.json().catch(() => ({})) };
  }

  // The range asked for: { start, end } in ms. `before` (ms) pages back:
  // lines older than the last one shown.
  function span(range, before) {
    const end = now();
    const start = end - RANGES[range];
    return { start, end: before && before > start && before <= end ? before : end };
  }

  // { kind, q, range, before, services }; services null: every one.
  async function search(project, { kind = '', q = '', range = '24h', before, services = null } = {}) {
    check({ kind, q, range, services });
    if (services && !services.length) return { lines: [], more: false };
    const { start, end } = span(range, before);
    const { resp, body } = await get('/search', new URLSearchParams({ project, start: String(start), end: String(end), limit: String(PAGE) }), { kind, q, services });
    if (resp.status === 400 || resp.status === 429) throw Object.assign(new Error(body.error || 'The log history refused that search.'), { status: 400 });
    if (!resp.ok) throw new Error(`logs: ${body.error || `HTTP ${resp.status}`}`);
    const lines = (Array.isArray(body.lines) ? body.lines : []).map(l => ({
      time: String(l.time ?? ''), msg: String(l.msg ?? ''), kind: String(l.kind ?? ''), service: String(l.service ?? ''),
    }));
    // Paging goes by the last line the service sent, filtered out or not.
    const oldest = body.more && lines.length ? Date.parse(lines.at(-1).time) : NaN;
    return {
      lines: services ? lines.filter(l => services.includes(l.service)) : lines, more: !!body.more,
      ...(services && Number.isFinite(oldest) ? { next: oldest + 1 } : {}),
      ...(body.notice ? { notice: String(body.notice) } : {}),
      ...(body.off ? { off: true } : {}),
      ...(typeof body.manageUrl === 'string' && /^https?:\/\//.test(body.manageUrl) ? { manageUrl: body.manageUrl } : {}),
    };
  }

  // Lines per step over the range: { from, step, counts, matches } (matches
  // null without q), or null when the service doesn't count.
  async function counts(project, { kind = '', q = '', range = '24h', services = null } = {}) {
    check({ kind, q, range, services });
    if (services && !services.length) return null;
    const step = STEPS[range];
    const end = Math.ceil(now() / step) * step;
    const from = end - RANGES[range];
    const n = RANGES[range] / step;
    const { resp, body } = await get('/counts', new URLSearchParams({ project, start: String(from), end: String(end), step: String(step) }), { kind, q, services });
    if (resp.status === 404) return null;
    if (!resp.ok) throw new Error(`log counts: ${body.error || `HTTP ${resp.status}`}`);
    const list = v => (Array.isArray(v) && v.length === n ? v.map(x => Math.max(0, Number(x) || 0)) : null);
    const total = list(body.counts);
    return total && { from, step, counts: total, matches: q ? list(body.matches) : null };
  }

  return { search, counts, span };
}
