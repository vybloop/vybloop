// A project's resource history (the Resources dialog): CPU, memory and
// network over time, per kind of pod, from a Prometheus-compatible query API.
// Loop doesn't collect or store any of it; whatever answers the API does.
//
// Settings: LOOP_METRICS_URL, the API's base (Loop asks
// <url>/api/v1/query_range), and, optionally, LOOP_METRICS_TOKEN_FILE: a
// bearer token sent with every call, re-read each time (as
// LOOP_GITHUB_BROKER_TOKEN_FILE).
//
// The series Loop reads (gauges, sampled as often as the source likes):
//   loop_cpu_usage_cores                      CPU in use, cores
//   loop_memory_usage_bytes                   memory in use, bytes
//   loop_network_receive_bytes_per_second     network in
//   loop_network_transmit_bytes_per_second    network out
//   loop_container_restarts                   container restarts since the
//                                             previous sample (not a counter)
//   loop_oom_kills                            of those, containers killed
//                                             for running out of memory
// with labels `project` (the project id, workstreams included) and `kind`
// (agent, shell, dev, release: the pod's loop.project label and its kind,
// from loop.kind/loop.session/loop.stack). Something like Prometheus
// recording rules over cAdvisor's container metrics and those pod labels can
// produce them; anything else that serves them works the same.
import { readFileSync } from 'fs';

// Each range and its step: about 60 to 170 points per series.
export const RANGES = { '1h': 60, '6h': 300, '24h': 600, '7d': 3600 };
export const KINDS = ['agent', 'shell', 'dev', 'release'];

// This Loop's history source, or null when none is configured.
export function resourceHistoryFromEnv(env = process.env, deps = {}) {
  const url = (env.LOOP_METRICS_URL || '').replace(/\/+$/, '');
  if (!url) return null;
  return createResourceHistory({ url, tokenFile: env.LOOP_METRICS_TOKEN_FILE || '', ...deps });
}

// A PromQL string literal.
export const promString = s => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;

export function createResourceHistory({ url, tokenFile = '', fetch: doFetch = fetch, readFile = p => readFileSync(p, 'utf8'), now = Date.now }) {
  url = url.replace(/\/+$/, '');
  const headers = () => {
    const h = { Accept: 'application/json' };
    if (tokenFile) h.Authorization = `Bearer ${readFile(tokenFile).trim()}`;
    return h;
  };

  // values[i] for each kind (or one series when not grouped), null where
  // there's no sample.
  async function range(query, { start, end, step, points }) {
    const q = new URLSearchParams({ query, start: String(start), end: String(end), step: String(step) });
    const resp = await doFetch(`${url}/api/v1/query_range?${q}`, { headers: headers(), signal: AbortSignal.timeout(20_000) });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || body.status !== 'success') throw new Error(`metrics: ${body.error || `HTTP ${resp.status}`}`);
    const out = new Map();
    for (const r of body.data?.result ?? []) {
      const v = new Array(points).fill(null);
      for (const [t, x] of r.values ?? []) {
        const i = Math.round((Number(t) - start) / step);
        const n = Number(x);
        if (i >= 0 && i < points && Number.isFinite(n)) v[i] = n;
      }
      out.set(r.metric?.kind ?? '', v);
    }
    return out;
  }

  return {
    // { range, step, from, points, since, kinds: [{ kind, cpu, mem, restarts, ooms }], net: { rx, tx } }
    // Times in ms. Arrays have one value per step, null where there was no
    // sample; `since` is the first step with any (null: none).
    async project(id, rangeName = '24h') {
      const step = RANGES[rangeName];
      if (!step) throw Object.assign(new Error('unknown range'), { status: 400 });
      // The last step ends at the next boundary, so the current partial
      // step (up to an hour, at 7 days) is shown too.
      const end = Math.ceil(now() / 1000 / step) * step;
      const start = end - (rangeName === '1h' ? 3600 : rangeName === '6h' ? 6 * 3600 : rangeName === '24h' ? 86400 : 7 * 86400);
      const points = (end - start) / step + 1;
      const opts = { start, end, step, points };
      const sel = `{project=${promString(id)}}`;
      const byKind = m => `sum by (kind) (avg_over_time(${m}${sel}[${step}s]))`;
      const total = m => `sum(avg_over_time(${m}${sel}[${step}s]))`;
      const events = m => `sum by (kind) (sum_over_time(${m}${sel}[${step}s]))`;
      const [cpu, mem, rx, tx, restarts, ooms] = await Promise.all([
        range(byKind('loop_cpu_usage_cores'), opts),
        range(byKind('loop_memory_usage_bytes'), opts),
        range(total('loop_network_receive_bytes_per_second'), opts),
        range(total('loop_network_transmit_bytes_per_second'), opts),
        range(events('loop_container_restarts'), opts),
        range(events('loop_oom_kills'), opts),
      ]);
      const empty = () => new Array(points).fill(null);
      const present = new Set([...cpu.keys(), ...mem.keys()]);
      const kinds = KINDS.filter(k => present.has(k)).map(kind => ({
        kind, cpu: cpu.get(kind) ?? empty(), mem: mem.get(kind) ?? empty(),
        restarts: restarts.get(kind) ?? empty(), ooms: ooms.get(kind) ?? empty(),
      }));
      const net = { rx: [...rx.values()][0] ?? empty(), tx: [...tx.values()][0] ?? empty() };
      const any = i => kinds.some(k => k.cpu[i] !== null || k.mem[i] !== null);
      let first = null;
      for (let i = 0; i < points; i++) if (any(i)) { first = i; break; }
      return {
        range: rangeName, step: step * 1000, from: start * 1000, points,
        since: first === null ? null : (start + first * step) * 1000,
        kinds, net,
      };
    },
  };
}
