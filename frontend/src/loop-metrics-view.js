import { LitElement, html, svg, css } from 'lit';
import { APPS, RANGES, rangeLabel, releaseMarks, renderMarks, segmented, tickTime, viewStyles } from './project-views.js';

// A project's metrics, for its dev server or its release: what the app
// reports itself (GET /api/projects/:id/app-metrics[/series]) and what it
// uses (GET /api/projects/:id/resources; backend/src/resource-history.js).
// A page, or beside the agent (`compact`). App and range are the project
// screen's, shared with Logs; this asks for a change with view-change.

// Validated as a categorical set (lightness, chroma, colour-blind separation,
// contrast) on --bg-1, in this order.
const APP_COLOR = { dev: '#00a888', release: '#d28e05' };
const SERIES_COLOR = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b'];
const OTHER_COLOR = '#6E6862';
const REFRESH_MS = 60_000;
const FIRST = 6; // app metrics charted before "Show more"

const MiB = 2 ** 20;
const fmt = {
  cores: v => v.toFixed(v < 0.1 ? 3 : 2),
  bytes: v => (v >= 1024 * MiB ? `${(v / 1024 / MiB).toFixed(1)} GiB` : v >= MiB ? `${Math.round(v / MiB)} MiB` : `${Math.round(v / 1024)} KiB`),
  rate: v => (v >= 1e6 ? `${(v / 1e6).toFixed(1)} MB/s` : v >= 1e3 ? `${(v / 1e3).toFixed(1)} kB/s` : `${Math.round(v)} B/s`),
  num: v => {
    const a = Math.abs(v);
    return a >= 1e9 ? `${(v / 1e9).toPrecision(3)}G` : a >= 1e6 ? `${(v / 1e6).toPrecision(3)}M` : a >= 1e4 ? `${(v / 1e3).toPrecision(3)}k`
      : a === 0 ? '0' : a >= 100 ? String(Math.round(v)) : String(Number(v.toPrecision(3)));
  },
  seconds: v => (v === 0 ? '0' : v < 1e-3 ? `${(v * 1e6).toPrecision(3)} µs` : v < 1 ? `${(v * 1e3).toPrecision(3)} ms` : `${v.toPrecision(3)} s`),
  count: v => String(Math.round(v)),
};

// How to show an app metric's values, from its name (Prometheus naming:
// _seconds, _bytes) and type (counters and histograms as rates).
function metricUnit(name, type) {
  if (type === 'histogram') return /_seconds$/.test(name) ? fmt.seconds : fmt.num;
  const f = /_seconds(_total)?$/.test(name) ? fmt.seconds : /_bytes(_total)?$/.test(name) ? fmt.bytes : fmt.num;
  return type === 'counter' ? v => `${f(v)}/s` : f;
}
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
// What a language runtime's client library reports on its own comes last.
const isRuntime = name => /^(process|nodejs|go|python|jvm|ruby|dotnet|promhttp|prometheus)_/.test(name);

// Runs of indices where `covered(i)`: lines are drawn only there, so a time
// without samples is a gap, not a zero.
function runs(n, covered) {
  const out = [];
  let start = null;
  for (let i = 0; i <= n; i++) {
    if (i < n && covered(i)) { if (start === null) start = i; } else if (start !== null) { out.push([start, i - 1]); start = null; }
  }
  return out;
}

class LoopMetricsView extends LitElement {
  static properties = {
    project: { attribute: false },
    app: { type: String },
    range: { type: String }, // 'live' (from Logs) is the last hour here
    metric: { type: String }, // the one the agent showed
    release: { attribute: false },
    compact: { type: Boolean, reflect: true },
    agentSet: { type: Boolean },
    agentHidden: { type: Boolean },
    _res: { state: true },
    _resError: { state: true },
    _app: { state: true },
    _appError: { state: true },
    _series: { state: true },
    _find: { state: true },
    _count: { state: true },
    _hover: { state: true }, // 0-1 across every chart
  };

  constructor() {
    super();
    this.app = 'dev';
    this.range = '1h';
    this.metric = '';
    this._find = '';
    this._count = FIRST;
    this._hover = null;
    this._seq = 0;
    this._reset();
  }

  _reset() {
    this._res = null;
    this._resError = '';
    this._app = null;
    this._appError = '';
    this._series = new Map(); // metric name -> answer | { error }
  }

  connectedCallback() {
    super.connectedCallback();
    this._timer = setInterval(() => { if (document.visibilityState === 'visible') this._load(); }, REFRESH_MS);
    if (this.hasUpdated) this._load();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this._timer);
    clearTimeout(this._typing);
    this._seq++;
  }

  get _range() { return this.range === 'live' ? '1h' : this.range; }
  get _base() {
    const id = this.app === 'release' ? this.project.parentId || this.project.id : this.project.id;
    return `/api/projects/${encodeURIComponent(id)}`;
  }

  willUpdate(changed) {
    if (!this.project) return;
    const what = `${this.project.id}/${this.app}/${this._range}`;
    if (what !== this._what) {
      this._what = what;
      this._reset();
      this._load();
    } else if (changed.has('metric')) {
      this._loadSeries(this._seq);
    }
  }

  async _get(path) {
    const r = await fetch(this._base + path);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    return body;
  }

  async _load() {
    const seq = ++this._seq;
    const ok = fn => v => { if (seq === this._seq) fn(v); };
    this._get(`/resources?range=${this._range}`).then(ok(b => { this._res = b; this._resError = ''; }), ok(e => { this._resError = e.message; }));
    try {
      const app = await this._get('/app-metrics');
      if (seq !== this._seq) return;
      this._app = app;
      this._appError = '';
    } catch (err) {
      if (seq === this._seq) this._appError = err.message;
      return;
    }
    this._loadSeries(seq, true);
  }

  get _matching() {
    const names = this._app?.names ?? [];
    const q = this._find.trim().toLowerCase();
    return names.filter(n => n.name.toLowerCase().includes(q))
      .sort((a, b) => (b.name === this.metric) - (a.name === this.metric) || isRuntime(a.name) - isRuntime(b.name));
  }

  // The charted metrics, three at a time: the browser allows six connections.
  async _loadSeries(seq, refresh = false) {
    if (!this._app?.enabled) return;
    const todo = this._matching.slice(0, this._count).filter(m => refresh || !this._series.has(m.name));
    const next = async () => {
      for (let m = todo.shift(); m && seq === this._seq; m = todo.shift()) {
        const q = new URLSearchParams({ name: m.name, type: m.type, kind: this.app, range: this._range });
        const answer = await this._get(`/app-metrics/series?${q}`).catch(err => ({ error: err.message }));
        if (seq !== this._seq) return;
        this._series = new Map(this._series).set(m.name, answer);
      }
    };
    await Promise.all([next(), next(), next()]);
  }

  _onFind(e) {
    this._find = e.target.value;
    this._count = FIRST;
    clearTimeout(this._typing);
    this._typing = setTimeout(() => this._loadSeries(this._seq), 300);
  }

  _change(patch) {
    this.dispatchEvent(new CustomEvent('view-change', { detail: patch }));
  }

  _onMove(e) {
    const r = e.currentTarget.getBoundingClientRect();
    this._hover = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  }

  static styles = [viewStyles, css`
    :host { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow-y: auto; background: var(--bg-0); }
    .all { padding: 16px 24px 24px; display: flex; flex-direction: column; gap: 18px; }
    :host([compact]) .all { padding: 12px 14px 20px; }
    .row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    section { display: flex; flex-direction: column; gap: 8px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 400px), 1fr)); gap: 16px; }
    .chart { min-width: 0; background: var(--bg-1); border: 1px solid var(--line-soft); border-radius: var(--radius); padding: 12px 14px 10px; }
    .chart.shown { border-color: var(--fg-3); }
    .head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 16px; min-height: 22px; }
    .name { font-weight: 600; color: var(--fg-0); overflow-wrap: anywhere; }
    .legend { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 12px; color: var(--fg-2); }
    .legend > span { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
    .legend .l { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 24ch; }
    .legend i { width: 9px; height: 9px; border-radius: 2px; flex: none; }
    .legend b { font: 12px var(--font-mono); color: var(--fg-0); white-space: nowrap; }
    .area { display: flex; gap: 8px; margin-top: 22px; }
    .axis { width: 62px; flex: none; height: 132px; display: flex; flex-direction: column; justify-content: space-between; text-align: right; font-size: 11.5px; line-height: 1; color: var(--fg-2); }
    .plot { position: relative; flex: 1; min-width: 0; height: 132px; border-bottom: 1px solid var(--line); touch-action: pan-y; }
    .plot svg { position: absolute; inset: 0; width: 100%; height: 100%; }
    .grid-line { position: absolute; left: 0; right: 0; border-top: 1px solid var(--line-soft); }
    .cursor { position: absolute; top: 0; bottom: 0; width: 0; border-left: 1px solid var(--fg-0); pointer-events: none; }
    .ticks { display: flex; justify-content: space-between; margin: 5px 0 0 70px; font-size: 11.5px; color: var(--fg-2); }
    .ticks b { font-weight: 400; color: var(--fg-0); }
    .none { height: 132px; display: flex; align-items: center; justify-content: center; color: var(--fg-2); margin-top: 8px; text-align: center; }
    pre { margin: 10px 0; padding: 10px 12px; background: var(--bg-1); border: 1px solid var(--line-soft); border-radius: var(--radius-sm); font: 12px/1.6 var(--font-mono); overflow-x: auto; }
    .help { max-width: 640px; }
  `];

  // One chart. series: [{ label, color, values, note? }]; data: { from, step,
  // points }. bars: counts per step, with the total in the legend.
  _chart(title, data, series, unit, { bars = false, shown = false } = {}) {
    const n = data.points;
    const any = series.some(s => s.values.some(v => v !== null));
    if (!any) return html`<div class="chart ${shown ? 'shown' : ''}"><div class="head"><span class="name">${title}</span></div><div class="none">Nothing in the last ${rangeLabel(this._range)}.</div></div>`;
    const peak = Math.max(0, ...series.flatMap(s => s.values.map(v => v ?? 0)));
    const top = bars ? Math.max(2, Math.ceil(peak / 2) * 2) : peak * 1.1 || 1;
    const x = i => (i / Math.max(1, n - 1)) * 1000;
    const y = v => 100 - (v / top) * 100;
    const i = this._hover === null ? null : Math.round(this._hover * (n - 1));
    const at = s => {
      if (i !== null) return s.values[i];
      if (bars) return s.values.reduce((a, v) => a + (v ?? 0), 0);
      return s.values.findLast(v => v !== null);
    };
    const shapes = series.map(s => {
      if (bars) {
        const w = 1000 / n;
        return svg`<path fill=${s.color} d=${s.values.map((v, k) => (v > 0 ? `M${(k * w).toFixed(1)} 100V${y(v).toFixed(1)}h${(w * 0.7).toFixed(1)}V100z` : '')).join('')}></path>`;
      }
      // A lone sample is drawn as a short dash.
      const d = runs(n, k => s.values[k] !== null).map(([a, b]) => (a === b
        ? `M${(x(a) - 2).toFixed(1)} ${y(s.values[a]).toFixed(2)}h4`
        : `M${Array.from({ length: b - a + 1 }, (_, k) => `${x(a + k).toFixed(1)} ${y(s.values[a + k]).toFixed(2)}`).join('L')}`)).join('');
      return svg`<path d=${d} fill="none" stroke=${s.color} stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"></path>`;
    });
    const to = data.from + data.step * (n - 1);
    const marks = this.app === 'release' ? releaseMarks(this.release, data.from, to) : [];
    const cursor = i === null ? null : i / Math.max(1, n - 1);
    return html`
      <div class="chart ${shown ? 'shown' : ''}">
        <div class="head">
          <span class="name">${title}</span>
          <span class="legend">${series.map(s => {
            const v = at(s);
            return html`<span><i style="background:${s.color}"></i><span class="l" title=${s.label}>${bars && i === null ? 'Total' : s.label}</span><b>${v === null || v === undefined ? '–' : unit(v)}${i !== null ? s.note?.(i) ?? '' : ''}</b></span>`;
          })}</span>
        </div>
        <div class="area">
          <div class="axis"><span>${unit(top)}</span><span>${unit(top / 2)}</span><span>0</span></div>
          <div class="plot" @pointermove=${this._onMove} @pointerdown=${this._onMove} @pointerleave=${() => { this._hover = null; }}>
            <div class="grid-line" style="top:0"></div><div class="grid-line" style="top:50%"></div>
            <svg viewBox="0 0 1000 100" preserveAspectRatio="none" role="img" aria-label=${`${title} over the last ${rangeLabel(this._range)}: ${series.map(s => `${s.label} ${(v => (v === null || v === undefined ? 'none' : unit(v)))(at(s))}`).join(', ')}`}>${shapes}</svg>
            ${renderMarks(marks)}
            ${cursor === null ? '' : html`<div class="cursor" style="left:${(cursor * 100).toFixed(2)}%"></div>`}
          </div>
        </div>
        <div class="ticks"><span>${tickTime(data.from, this._range)}</span>${i === null ? '' : html`<b>${tickTime(data.from + i * data.step, this._range)}</b>`}<span>${tickTime(to, this._range)}</span></div>
      </div>`;
  }

  _renderMetric(m) {
    const s = this._series.get(m.name);
    const shown = m.name === this.metric;
    if (!s) return html`<div class="chart"><div class="head"><span class="name">${m.name}</span></div><div class="none">Loading…</div></div>`;
    if (s.error) return html`<div class="chart"><div class="head"><span class="name">${m.name}</span></div><div class="none err">${s.error}</div></div>`;
    const series = s.series.map((x, i) => ({ label: x.label === m.name ? (m.type === 'counter' ? 'Per second' : 'Value') : x.label, color: SERIES_COLOR[i], values: x.values }));
    if (s.other) series.push({ label: `Other (${s.other.count})`, color: OTHER_COLOR, values: s.other.values });
    return this._chart(m.name, s, series, metricUnit(m.name, m.type), { shown });
  }

  // Why the app's metrics may be missing or incomplete; nothing when they're fine.
  _renderStatus(t) {
    if (!t) return '';
    if (!t.up) {
      const over = t.samples !== null && t.sampleLimit && t.samples > t.sampleLimit;
      return html`<div class="notice">${over
        ? `The last collection returned ${plural(t.samples, 'sample')}, over the limit of ${t.sampleLimit.toLocaleString()}, so none were kept.`
        : 'The last collection failed. Check that the app serves Prometheus metrics on the port and path its labels name.'}</div>`;
    }
    return t.dropped ? html`<div class="notice">New series over the limit${t.seriesLimit ? ` of ${t.seriesLimit.toLocaleString()}` : ''} are being dropped. Use fewer distinct label values.</div>` : '';
  }

  _renderApp() {
    const a = this._app;
    if (!a) return this._appError ? html`<div class="err">${this._appError}</div>` : html`<div class="muted">Loading…</div>`;
    if (!a.enabled) return html`<div class="muted">This Loop doesn't keep metrics.</div>`;
    if (!a.targets.length && !a.names.length) {
      return html`<div class="help muted">
        None yet. Serve your app's metrics in the Prometheus format and label its service in the compose file:
        <pre>services:
  web:
    labels:
      prometheus.io/scrape: "true"
      prometheus.io/port: "9100"
      prometheus.io/path: /metrics</pre>
        Then restart dev or deploy. One service per app; keep label values few.</div>`;
    }
    const all = this._matching;
    const charts = all.slice(0, this._count);
    return html`
      ${this._renderStatus(a.targets.find(t => t.kind === this.app))}
      ${a.names.length > FIRST ? html`<input type="search" placeholder=${`Find one of ${a.names.length} metrics`} aria-label="Find a metric" .value=${this._find} @input=${this._onFind}>` : ''}
      ${this.metric && !a.names.some(m => m.name === this.metric) ? html`<div class="muted">There's no metric called ${this.metric}.</div>` : ''}
      ${charts.length ? html`<div class="grid">${charts.map(m => this._renderMetric(m))}</div>` : html`<div class="muted">No metric matches.</div>`}
      ${all.length > charts.length ? html`<div><button class="btn" @click=${() => { this._count += FIRST; this._loadSeries(this._seq); }}>Show more</button></div>` : ''}`;
  }

  _renderResources() {
    const d = this._res;
    if (!d) return this._resError ? html`<div class="err">${this._resError}</div>` : html`<div class="muted">Loading…</div>`;
    if (!d.enabled) return html`<div class="muted">This Loop doesn't keep metrics.</div>`;
    const k = d.kinds?.find(x => x.kind === this.app);
    if (!k) return html`<div class="muted">${this.app === 'release' ? 'The release' : 'Dev'} hasn't run in the last ${rangeLabel(this._range)}.</div>`;
    const color = APP_COLOR[this.app];
    return html`<div class="grid">
      ${this._chart('CPU', d, [{ label: 'Cores', color, values: k.cpu }], fmt.cores)}
      ${this._chart('Memory', d, [{ label: 'Used', color, values: k.mem }], fmt.bytes)}
      ${this._chart('Network', d, [{ label: 'In', color: '#338ced', values: k.rx }, { label: 'Out', color: '#e76624', values: k.tx }], fmt.rate)}
      ${this._chart('Restarts', d, [{ label: 'Restarts', color, values: k.restarts.map(v => v ?? 0), note: i => (k.ooms?.[i] ? ` (${k.ooms[i]} out of memory)` : '') }], fmt.count, { bars: true })}
    </div>`;
  }

  render() {
    if (!this.project) return '';
    return html`<div class="all">
      <div class="row">
        ${this.compact ? '' : html`<h1>Metrics</h1>`}
        ${segmented('Which app', APPS, this.app, app => this._change({ app }))}
        <span class="grow"></span>
        ${segmented('Time', RANGES.map(([r, l]) => [r, r, `The last ${l}`]), this._range, range => this._change({ range }))}
        ${this.agentHidden ? html`<button class="btn" @click=${() => this.dispatchEvent(new CustomEvent('show-agent'))}>Show agent</button>` : ''}
      </div>
      ${this.agentSet ? html`<div class="row muted"><span class="grow">The agent set these filters.</span>
        <button class="link" @click=${() => this.dispatchEvent(new CustomEvent('my-filters'))}>Back to my filters</button></div>` : ''}
      <section><h2>App metrics</h2>${this._renderApp()}</section>
      <section><h2>Resources</h2>${this._renderResources()}</section>
    </div>`;
  }
}

customElements.define('loop-metrics-view', LoopMetricsView);
