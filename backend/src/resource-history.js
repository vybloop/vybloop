// A project's resource history (the Metrics dialog): CPU, memory and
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
//
// App metrics (the dialog's second tab): whatever else the API holds with
// `loop_project` and `loop_kind` (dev or release), e.g. scraped from stack
// pods that carry Prometheus scrape annotations (compose.js). The labels are
// prefixed so that an app's own `project` or `kind` keeps its name; the
// scraper's `job` and `instance` are left out of the series shown. Names
// starting with loop_ or scrape_, and `up`, aren't listed. The scraper's own
// per-target series, where present (up, scrape_series_current,
// scrape_series_limit_samples_dropped, scrape_samples_scraped,
// scrape_samples_limit), say whether collection works.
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

// The names worth listing, with how to chart each: counter (rate), gauge or
// histogram (from its _bucket series; its _sum and _count aren't listed).
export function metricCatalog(names) {
  const set = new Set(names);
  const out = [];
  for (const n of [...set].sort()) {
    if (/^(loop_|scrape_)/.test(n) || n === 'up' || n === 'exported_up') continue;
    if (n.endsWith('_bucket')) { out.push({ name: n.slice(0, -7), type: 'histogram' }); continue; }
    const base = n.replace(/_(sum|count)$/, '');
    if (base !== n && set.has(`${base}_bucket`)) continue;
    out.push({ name: n, type: /_(total|count|sum)$/.test(n) ? 'counter' : 'gauge' });
  }
  return out;
}

export const METRIC_NAME = /^[A-Za-z_:][A-Za-z0-9_:]{0,200}$/;
// Series shown per chart; the rest are summed into "Other".
export const MAX_SERIES = 5;

// A PromQL string literal.
export const promString = s => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;

export function createResourceHistory({ url, tokenFile = '', fetch: doFetch = fetch, readFile = p => readFileSync(p, 'utf8'), now = Date.now }) {
  url = url.replace(/\/+$/, '');
  const headers = () => {
    const h = { Accept: 'application/json' };
    if (tokenFile) h.Authorization = `Bearer ${readFile(tokenFile).trim()}`;
    return h;
  };

  async function get(path, params) {
    const resp = await doFetch(`${url}/api/v1/${path}?${new URLSearchParams(params)}`, { headers: headers(), signal: AbortSignal.timeout(20_000) });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || body.status !== 'success') throw new Error(`metrics: ${body.error || `HTTP ${resp.status}`}`);
    return body.data;
  }

  // [{ metric, values }]: values[i] per step, null where there's no sample.
  async function rangeSeries(query, { start, end, step, points }) {
    const data = await get('query_range', { query, start: String(start), end: String(end), step: String(step) });
    return (data?.result ?? []).map(r => {
      const v = new Array(points).fill(null);
      for (const [t, x] of r.values ?? []) {
        const i = Math.round((Number(t) - start) / step);
        const n = Number(x);
        if (i >= 0 && i < points && Number.isFinite(n)) v[i] = n;
      }
      return { metric: r.metric ?? {}, values: v };
    });
  }
  // The same, by kind (or '' when not grouped).
  async function range(query, opts) {
    return new Map((await rangeSeries(query, opts)).map(r => [r.metric.kind ?? '', r.values]));
  }
  // kind -> value, for an instant query grouped by `key`.
  async function instant(query, key = 'kind') {
    const data = await get('query', { query });
    return new Map((data?.result ?? []).map(r => [r.metric?.[key] ?? '', Number(r.value?.[1])]));
  }

  function window(rangeName) {
    const step = RANGES[rangeName];
    if (!step) throw Object.assign(new Error('unknown range'), { status: 400 });
    // The last step ends at the next boundary, so the current partial
    // step (up to an hour, at 7 days) is shown too.
    const end = Math.ceil(now() / 1000 / step) * step;
    const start = end - (rangeName === '1h' ? 3600 : rangeName === '6h' ? 6 * 3600 : rangeName === '24h' ? 86400 : 7 * 86400);
    return { start, end, step, points: (end - start) / step + 1 };
  }

  return {
    // { range, step, from, points, since, kinds: [{ kind, cpu, mem, rx, tx, restarts, ooms }], net: { rx, tx } }
    // (each kind has its own rx and tx too; net is their sum.) Times in ms. Arrays have one value per step, null where there was no
    // sample; `since` is the first step with any (null: none).
    async project(id, rangeName = '24h') {
      const opts = window(rangeName);
      const { start, step, points } = opts;
      const sel = `{project=${promString(id)}}`;
      const byKind = m => `sum by (kind) (avg_over_time(${m}${sel}[${step}s]))`;
      const events = m => `sum by (kind) (sum_over_time(${m}${sel}[${step}s]))`;
      const [cpu, mem, rx, tx, restarts, ooms] = await Promise.all([
        range(byKind('loop_cpu_usage_cores'), opts),
        range(byKind('loop_memory_usage_bytes'), opts),
        range(byKind('loop_network_receive_bytes_per_second'), opts),
        range(byKind('loop_network_transmit_bytes_per_second'), opts),
        range(events('loop_container_restarts'), opts),
        range(events('loop_oom_kills'), opts),
      ]);
      const empty = () => new Array(points).fill(null);
      const present = new Set([...cpu.keys(), ...mem.keys()]);
      const kinds = KINDS.filter(k => present.has(k)).map(kind => ({
        kind, cpu: cpu.get(kind) ?? empty(), mem: mem.get(kind) ?? empty(),
        restarts: restarts.get(kind) ?? empty(), ooms: ooms.get(kind) ?? empty(),
        rx: rx.get(kind) ?? empty(), tx: tx.get(kind) ?? empty(),
      }));
      const total = m => empty().map((_, i) => [...m.values()].reduce((a, v) => (v[i] === null ? a : (a ?? 0) + v[i]), null));
      const net = { rx: total(rx), tx: total(tx) };
      const any = i => kinds.some(k => k.cpu[i] !== null || k.mem[i] !== null);
      let first = null;
      for (let i = 0; i < points; i++) if (any(i)) { first = i; break; }
      return {
        range: rangeName, step: step * 1000, from: start * 1000, points,
        since: first === null ? null : (start + first * step) * 1000,
        kinds, net,
      };
    },

    // The project's own metrics: { names: [{ name, type }], targets: [{ kind,
    // up, series, seriesLimit, dropped, samples, sampleLimit }] } (a target
    // field is null when the scraper doesn't report it).
    async appMetrics(id) {
      const sel = `{loop_project=${promString(id)},loop_kind=~"dev|release"}`;
      const t = Math.floor(now() / 1000);
      const by = q => instant(`max by (loop_kind) (${q})`, 'loop_kind');
      const [names, up, series, seriesLimit, dropped, samples, sampleLimit] = await Promise.all([
        get('label/__name__/values', { 'match[]': sel, start: String(t - 7 * 86400), end: String(t) }),
        by(`up${sel}`), by(`scrape_series_current${sel}`), by(`scrape_series_limit${sel}`),
        by(`max_over_time(scrape_series_limit_samples_dropped${sel}[1h])`),
        by(`scrape_samples_scraped${sel}`), by(`scrape_samples_limit${sel}`),
      ]);
      const v = (m, k) => (m.has(k) && Number.isFinite(m.get(k)) ? m.get(k) : null);
      const targets = ['release', 'dev'].filter(k => up.has(k)).map(kind => ({
        kind, up: up.get(kind) === 1, series: v(series, kind), seriesLimit: v(seriesLimit, kind),
        dropped: v(dropped, kind), samples: v(samples, kind), sampleLimit: v(sampleLimit, kind),
      }));
      return { names: metricCatalog(Array.isArray(names) ? names : []), targets };
    },

    // One metric over time, for one kind: { name, type, range, step, from,
    // points, series: [{ label, values }], other: { count, values } | null }.
    // Counters as per-second rates, gauges as averages per step, histograms
    // as their 50th, 95th and 99th percentiles. At most MAX_SERIES series,
    // the largest on average; the rest summed into `other`.
    async appMetric(id, { name, type, kind, range: rangeName = '24h' }) {
      const bad = msg => Object.assign(new Error(msg), { status: 400 });
      if (!METRIC_NAME.test(name || '')) throw bad('unknown metric');
      if (!['counter', 'gauge', 'histogram'].includes(type)) throw bad('unknown metric type');
      if (!['dev', 'release'].includes(kind)) throw bad('unknown kind');
      const opts = window(rangeName);
      const { start, step, points } = opts;
      const sel = `{loop_project=${promString(id)},loop_kind=${promString(kind)}}`;
      const w = `[${Math.max(step, 120)}s]`;
      const drop = 'instance, job, loop_project, loop_kind';
      let rows;
      if (type === 'histogram') {
        const qs = [['p50', 0.5], ['p95', 0.95], ['p99', 0.99]];
        const res = await Promise.all(qs.map(([, q]) => rangeSeries(`histogram_quantile(${q}, sum by (le) (rate(${name}_bucket${sel}${w})))`, opts)));
        rows = qs.map(([label], i) => ({ label, values: res[i][0]?.values ?? new Array(points).fill(null) }));
      } else {
        const inner = type === 'counter' ? `rate(${name}${sel}${w})` : `avg_over_time(${name}${sel}[${step}s])`;
        const res = await rangeSeries(`sum without (${drop}) (${inner})`, opts);
        rows = res.map(r => ({
          label: Object.entries(r.metric).filter(([k]) => k !== '__name__').sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => `${k}=${x}`).join(', ') || name,
          values: r.values,
        }));
      }
      const mean = v => { const xs = v.filter(x => x !== null); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : -1; };
      let other = null;
      if (type !== 'histogram' && rows.length > MAX_SERIES) {
        rows.sort((a, b) => mean(b.values) - mean(a.values));
        const rest = rows.slice(MAX_SERIES);
        rows = rows.slice(0, MAX_SERIES);
        other = {
          count: rest.length,
          values: Array.from({ length: points }, (_, i) => (rest.some(r => r.values[i] !== null) ? rest.reduce((a, r) => a + (r.values[i] ?? 0), 0) : null)),
        };
      }
      return { name, type, range: rangeName, step: step * 1000, from: start * 1000, points, series: rows, other };
    },
  };
}
