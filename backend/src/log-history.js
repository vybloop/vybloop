// A project's log history (the Log history dialog): its dev server's and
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
// with JSON { lines: [{ time, msg, kind, service }], more } newest first
// (`more`: there are older lines in the range), and optionally `notice` (a
// sentence to show, e.g. that lines were dropped), `off: true` (the service
// keeps nothing for this Loop) and `manageUrl` (where that's changed).
import { readFileSync } from 'fs';

export const RANGES = { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 86400_000, '7d': 7 * 86400_000 };
export const PAGE = 200;

export function logHistoryFromEnv(env = process.env, deps = {}) {
  const url = (env.LOOP_LOGS_URL || '').replace(/\/+$/, '');
  if (!url) return null;
  return createLogHistory({ url, tokenFile: env.LOOP_LOGS_TOKEN_FILE || '', ...deps });
}

const bad = message => Object.assign(new Error(message), { status: 400 });

export function createLogHistory({ url, tokenFile = '', fetch: doFetch = fetch, readFile = p => readFileSync(p, 'utf8'), now = Date.now }) {
  url = url.replace(/\/+$/, '');

  // { project, kind, q, range, before }: `before` (ms) pages back: lines
  // older than the last one shown.
  async function search(project, { kind = '', q = '', range = '24h', before } = {}) {
    if (kind && kind !== 'dev' && kind !== 'release') throw bad('kind is dev or release');
    if (!RANGES[range]) throw bad(`range is one of ${Object.keys(RANGES).join(', ')}`);
    if (q.length > 200) throw bad('That search is too long.');
    const end = now();
    const start = end - RANGES[range];
    const params = new URLSearchParams({ project, start: String(start), end: String(before && before > start && before <= end ? before : end), limit: String(PAGE) });
    if (kind) params.set('kind', kind);
    if (q) params.set('q', q);
    const headers = { Accept: 'application/json' };
    if (tokenFile) headers.Authorization = `Bearer ${readFile(tokenFile).trim()}`;
    const resp = await doFetch(`${url}/search?${params}`, { headers, signal: AbortSignal.timeout(20_000) });
    const body = await resp.json().catch(() => ({}));
    if (resp.status === 400 || resp.status === 429) throw Object.assign(new Error(body.error || 'The log history refused that search.'), { status: 400 });
    if (!resp.ok) throw new Error(`logs: ${body.error || `HTTP ${resp.status}`}`);
    const lines = (Array.isArray(body.lines) ? body.lines : []).map(l => ({
      time: String(l.time ?? ''), msg: String(l.msg ?? ''), kind: String(l.kind ?? ''), service: String(l.service ?? ''),
    }));
    return {
      lines, more: !!body.more,
      ...(body.notice ? { notice: String(body.notice) } : {}),
      ...(body.off ? { off: true } : {}),
      ...(typeof body.manageUrl === 'string' && /^https?:\/\//.test(body.manageUrl) ? { manageUrl: body.manageUrl } : {}),
    };
  }

  return { search };
}
