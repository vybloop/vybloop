import { LitElement, html, svg, css } from 'lit';
import { iconClose, iconRefresh } from './icons.js';

// "Metrics" dialog (resources and app metrics), opened from the top-bar menu on a project page when
// this Loop has a resource history (GET /api/config: resourceHistory). Two
// tabs: the project's CPU, memory and network over time, per kind of pod
// (GET /api/projects/:id/resources), and its apps' own metrics
// (GET /api/projects/:id/app-metrics[/series]; backend/src/resource-history.js).

const RANGES = [['1h', '1 hour'], ['6h', '6 hours'], ['24h', '24 hours'], ['7d', '7 days']];
const KIND_LABEL = { agent: 'Agent', shell: 'Shell', dev: 'Dev server', release: 'Release' };
// Fixed per kind, so a kind keeps its colour whatever else is shown.
// Validated as a categorical set (lightness, chroma, colour-blind separation,
// contrast) on the dialog's surface, --bg-1.
const KIND_COLOR = { agent: '#338ced', shell: '#e76624', dev: '#00a888', release: '#d28e05' };
const NET_COLOR = { rx: '#338ced', tx: '#e76624' };
// App metric series, in this order (the same validated set), and the rest.
const SERIES_COLOR = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b'];
const OTHER_COLOR = '#6E6862';

const MiB = 2 ** 20;
export const fmt = {
  cores: v => `${v.toFixed(v < 0.1 ? 3 : 2)} cores`,
  bytes: v => (v >= 1024 * MiB ? `${(v / 1024 / MiB).toFixed(1)} GiB` : v >= MiB ? `${Math.round(v / MiB)} MiB` : `${Math.round(v / 1024)} KiB`),
  rate: v => (v >= 1e6 ? `${(v / 1e6).toFixed(1)} MB/s` : v >= 1e3 ? `${(v / 1e3).toFixed(1)} kB/s` : `${Math.round(v)} B/s`),
  num: v => {
    const a = Math.abs(v);
    return a >= 1e9 ? `${(v / 1e9).toPrecision(3)}G` : a >= 1e6 ? `${(v / 1e6).toPrecision(3)}M` : a >= 1e4 ? `${(v / 1e3).toPrecision(3)}k`
      : a === 0 ? '0' : a >= 100 ? String(Math.round(v)) : String(Number(v.toPrecision(3)));
  },
  seconds: v => (v === 0 ? '0' : v < 1e-3 ? `${(v * 1e6).toPrecision(3)} µs` : v < 1 ? `${(v * 1e3).toPrecision(3)} ms` : `${v.toPrecision(3)} s`),
};

// How to show an app metric's values, from its name (Prometheus naming:
// _seconds, _bytes) and type (counters and histograms as rates).
export function metricUnit(name, type) {
  if (type === 'histogram') return /_seconds$/.test(name) ? fmt.seconds : fmt.num;
  const f = /_seconds(_total)?$/.test(name) ? fmt.seconds : /_bytes(_total)?$/.test(name) ? fmt.bytes : fmt.num;
  return type === 'counter' ? v => `${f(v)}/s` : f;
}
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

// Chart geometry (viewBox units; the SVG scales to the dialog's width).
const W = 680, H = 150, L = 64, R = 8, T = 8, B = 22;

// Runs of indices where `covered(i)`: areas and lines are drawn only there,
// so a time without samples is a gap, not a zero.
function runs(n, covered) {
  const out = [];
  let start = null;
  for (let i = 0; i <= n; i++) {
    if (i < n && covered(i)) { if (start === null) start = i; } else if (start !== null) { out.push([start, i - 1]); start = null; }
  }
  return out;
}

class LoopResourcesDialog extends LitElement {
  static properties = {
    project: { attribute: false },
    _range: { state: true },
    _data: { state: true },
    _loading: { state: true },
    _error: { state: true },
    // { chart: 'cpu' | 'mem' | 'net' | 'restarts' | 'app', i } while the
    // pointer is over a chart.
    _hover: { state: true },
    _tab: { state: true }, // resources | app
    _app: { state: true }, // { enabled, names, targets }
    _metric: { state: true }, // { name, type }
    _kind: { state: true }, // release | dev
    _series: { state: true },
  };

  static styles = css`
    .overlay {
      position: fixed; inset: 0; background: oklch(0 0 0 / 0.55);
      display: flex; align-items: center; justify-content: center; z-index: 200;
    }
    .box {
      background: var(--bg-1); border: 1px solid var(--line); border-radius: var(--radius);
      width: 760px; max-width: calc(100vw - 32px); max-height: calc(100vh - 64px);
      display: flex; flex-direction: column; box-shadow: 0 8px 32px oklch(0 0 0 / 0.4);
    }
    .head { display: flex; align-items: center; gap: 8px; padding: 16px 16px 4px 20px; }
    .title { flex: 1; font-size: 14px; font-weight: 600; color: var(--fg-0); }
    .hint { padding: 0 20px 8px; font-size: 12px; color: var(--fg-3); line-height: 1.5; }
    .icon-btn {
      display: flex; align-items: center; justify-content: center; width: 28px; height: 28px;
      border-radius: var(--radius-sm); border: none; background: transparent; color: var(--fg-2); cursor: pointer;
    }
    .icon-btn:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
    .icon-btn:disabled { opacity: 0.4; cursor: default; }
    .segmented { display: flex; border: 1px solid var(--line-soft); border-radius: var(--radius-sm); overflow: hidden; }
    .seg-btn {
      padding: 4px 10px; font-size: 12px; font-family: var(--font-sans); border: none;
      background: transparent; color: var(--fg-2); cursor: pointer;
    }
    .seg-btn + .seg-btn { border-left: 1px solid var(--line-soft); }
    .seg-btn.active { background: var(--bg-3); color: var(--fg-0); }
    .body { overflow-y: auto; padding: 12px 20px 18px; display: flex; flex-direction: column; gap: 18px; }
    .empty, .error { padding: 24px 8px; text-align: center; font-size: 13px; color: var(--fg-3); }
    .error { color: var(--del); }
    .chart-head { display: flex; align-items: baseline; gap: 12px; margin-bottom: 6px; }
    .chart-title { font-size: 12px; font-weight: 600; color: var(--fg-1); }
    .legend { display: flex; flex-wrap: wrap; gap: 12px; font-size: 11px; color: var(--fg-2); }
    .legend i { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; }
    .plot { position: relative; }
    .plot svg { display: block; width: 100%; height: auto; touch-action: pan-y; }
    .tip {
      position: absolute; top: 4px; pointer-events: none; z-index: 1;
      background: var(--bg-0); border: 1px solid var(--line); border-radius: var(--radius-sm);
      padding: 6px 8px; font-size: 11px; color: var(--fg-1); white-space: nowrap;
      box-shadow: 0 4px 16px oklch(0 0 0 / 0.35);
    }
    .tip .when { color: var(--fg-3); margin-bottom: 3px; }
    .tip .line { display: flex; gap: 10px; justify-content: space-between; }
    .tip .v { font-family: var(--font-mono); color: var(--fg-0); }
    .tip i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 5px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th { text-align: left; font-weight: 500; color: var(--fg-3); padding: 6px 8px; border-bottom: 1px solid var(--line-soft); }
    td { padding: 6px 8px; color: var(--fg-1); border-bottom: 1px solid var(--line-soft); }
    tr:last-child td { border-bottom: 0; }
    th.num, td.num { text-align: right; font-family: var(--font-mono); }
    td i { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 7px; }
    .fine { font-size: 11px; color: var(--fg-3); line-height: 1.5; }
    .tabs { display: flex; gap: 2px; padding: 0 16px; border-bottom: 1px solid var(--line-soft); }
    .tab {
      padding: 8px 10px; font-size: 12px; font-family: var(--font-sans); border: none; background: transparent;
      color: var(--fg-3); cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px;
    }
    .tab.active { color: var(--fg-0); border-bottom-color: var(--accent, var(--fg-1)); }
    .tab:hover { color: var(--fg-1); }
    .pick { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    select {
      flex: 1; min-width: 220px; padding: 5px 8px; font-size: 12px; font-family: var(--font-mono);
      background: var(--bg-2); color: var(--fg-0); border: 1px solid var(--line); border-radius: var(--radius-sm);
    }
    .status { font-size: 12px; color: var(--fg-2); line-height: 1.6; }
    .status b { font-weight: 500; color: var(--fg-1); }
    .status .warn { color: var(--warn, #d28e05); }
    pre {
      margin: 8px 0 0; padding: 10px 12px; background: var(--bg-2); border-radius: var(--radius-sm);
      font-family: var(--font-mono); font-size: 11.5px; color: var(--fg-1); text-align: left; line-height: 1.5;
    }
    .setup { font-size: 12px; color: var(--fg-2); line-height: 1.6; max-width: 560px; }
    td.label { font-family: var(--font-mono); font-size: 11.5px; word-break: break-all; }
  `;

  constructor() {
    super();
    this.project = null;
    this._range = '24h';
    this._data = null;
    this._loading = false;
    this._error = '';
    this._hover = null;
    this._tab = 'resources';
    this._app = null;
    this._appError = '';
    this._metric = null;
    this._kind = 'release';
    this._series = null;
    this._onKeyDown = (e) => { if (e.key === 'Escape') this._close(); };
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('keydown', this._onKeyDown);
    this._load();
    this._timer = setInterval(() => (this._tab === 'app' ? this._loadApp() : this._load()), 60_000);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('keydown', this._onKeyDown);
    clearInterval(this._timer);
  }

  async _load() {
    if (!this.project) return;
    const range = this._range;
    this._loading = true;
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(this.project.id)}/resources?range=${range}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      if (range !== this._range) return; // a newer range was picked meanwhile
      this._data = body;
      this._error = '';
    } catch (err) {
      this._error = err.message;
    } finally {
      this._loading = false;
    }
  }

  _setRange(r) {
    if (r === this._range) return;
    this._range = r;
    this._data = null;
    this._series = null;
    this._hover = null;
    if (this._tab === 'app') this._loadSeries(); else this._load();
  }

  _setTab(t) {
    if (t === this._tab) return;
    this._tab = t;
    this._hover = null;
    if (t === 'app') this._loadApp(); else this._load();
  }

  async _get(path) {
    const res = await fetch(`/api/projects/${encodeURIComponent(this.project.id)}/${path}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    return body;
  }

  // The metric list and collection status, then the chosen metric's chart.
  async _loadApp() {
    if (!this.project) return;
    this._loading = true;
    try {
      const app = await this._get('app-metrics');
      this._app = app;
      this._appError = '';
      const kinds = this._appKinds();
      if (kinds.length && !kinds.includes(this._kind)) this._kind = kinds[0];
      if (!this._metric || !app.names?.some(n => n.name === this._metric.name)) this._metric = app.names?.[0] ?? null;
    } catch (err) {
      this._appError = err.message;
    } finally {
      this._loading = false;
    }
    await this._loadSeries();
  }

  _appKinds() {
    const t = (this._app?.targets ?? []).map(x => x.kind);
    return t.length ? t : ['release', 'dev'];
  }

  async _loadSeries() {
    const m = this._metric;
    if (!m || !this._app?.enabled) { this._series = null; return; }
    const want = `${m.name}|${this._kind}|${this._range}`;
    this._loading = true;
    try {
      const q = new URLSearchParams({ name: m.name, type: m.type, kind: this._kind, range: this._range });
      const body = await this._get(`app-metrics/series?${q}`);
      if (want !== `${this._metric?.name}|${this._kind}|${this._range}`) return; // changed meanwhile
      this._series = body;
      this._appError = '';
    } catch (err) {
      this._appError = err.message;
    } finally {
      this._loading = false;
    }
  }

  _pickMetric(name) {
    this._metric = this._app.names.find(n => n.name === name) ?? null;
    this._series = null;
    this._hover = null;
    this._loadSeries();
  }

  _pickKind(kind) {
    if (kind === this._kind) return;
    this._kind = kind;
    this._series = null;
    this._hover = null;
    this._loadSeries();
  }

  _refresh() {
    if (this._tab === 'app') this._loadApp(); else this._load();
  }

  _close() {
    this.dispatchEvent(new CustomEvent('close'));
  }

  _time(t) {
    const d = new Date(t);
    return this._range === '7d'
      ? d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })
      : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // x for step i of n; the pointer's step for an event over the SVG.
  _x(i, n) { return L + (i / Math.max(1, n - 1)) * (W - L - R); }
  _indexAt(e, n) {
    const r = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    const i = Math.round(((x - L) / (W - L - R)) * (n - 1));
    return Math.max(0, Math.min(n - 1, i));
  }

  // series: [{ key, label, color, values, note? }]; stacked areas, stacked
  // bars (counts per step) or lines. note(i): more for the tooltip.
  // data: { from, step, points } (default: the resources answer).
  _chart(id, series, unit, { stacked, bars = false, data = this._data, title = '' }) {
    const d = data;
    const n = d.points;
    const covered = i => series.some(s => s.values[i] !== null);
    const totals = Array.from({ length: n }, (_, i) => (stacked
      ? series.reduce((a, s) => a + (s.values[i] ?? 0), 0)
      : Math.max(0, ...series.map(s => s.values[i] ?? 0))));
    const top = Math.max(...totals, 0) * 1.1 || 1;
    const y = v => T + (1 - v / top) * (H - T - B);
    const x = i => this._x(i, n);
    const segs = runs(n, covered);
    const marks = [];
    if (bars) {
      const w = Math.max(2, ((W - L - R) / Math.max(1, n - 1)) * 0.7);
      for (let i = 0; i < n; i++) {
        let base = 0;
        for (const s of series) {
          const v = s.values[i] ?? 0;
          if (v <= 0) continue;
          marks.push(svg`<rect x=${x(i) - w / 2} y=${y(base + v)} width=${w} height=${Math.max(1, y(base) - y(base + v) - (base > 0 ? 1 : 0))} fill=${s.color}></rect>`);
          base += v;
        }
      }
    } else if (stacked) {
      for (const [a, b] of segs) {
        const base = new Array(n).fill(0);
        for (const s of series) {
          const lower = [];
          const upper = [];
          for (let i = a; i <= b; i++) {
            lower.push(`${x(i).toFixed(1)},${y(base[i]).toFixed(1)}`);
            base[i] += s.values[i] ?? 0;
            upper.push(`${x(i).toFixed(1)},${y(base[i]).toFixed(1)}`);
          }
          // A lone sample is drawn as a thin bar.
          if (a === b) {
            const w = (W - L - R) / Math.max(1, n - 1) / 2;
            marks.push(svg`<rect x=${x(a) - w / 2} y=${y(base[a])} width=${w} height=${Math.max(0, y(base[a] - (s.values[a] ?? 0)) - y(base[a]))} fill=${s.color}></rect>`);
          } else {
            marks.push(svg`<polygon points=${[...upper, ...lower.reverse()].join(' ')} fill=${s.color} fill-opacity="0.85" stroke="var(--bg-1)" stroke-width="1"></polygon>`);
          }
        }
      }
    } else {
      for (const s of series) {
        for (const [a, b] of runs(n, i => s.values[i] !== null)) {
          const pts = [];
          for (let i = a; i <= b; i++) pts.push(`${x(i).toFixed(1)},${y(s.values[i]).toFixed(1)}`);
          marks.push(a === b
            ? svg`<circle cx=${x(a)} cy=${y(s.values[a])} r="2" fill=${s.color}></circle>`
            : svg`<polyline points=${pts.join(' ')} fill="none" stroke=${s.color} stroke-width="2" stroke-linejoin="round"></polyline>`);
        }
      }
    }
    // The axis in one unit and precision, from its largest label.
    const max = top / 1.1;
    const axis = id === 'restarts' ? v => String(Math.round(v))
      : id === 'app' ? unit
      : id === 'cpu' ? v => v.toFixed(max < 0.1 ? 3 : 2)
      : id === 'mem' ? (max >= 1024 * MiB ? v => `${(v / 1024 / MiB).toFixed(1)} GiB` : v => `${Math.round(v / MiB)} MiB`)
      : (max >= 1e6 ? v => `${(v / 1e6).toFixed(1)} MB/s` : max >= 1e3 ? v => `${(v / 1e3).toFixed(1)} kB/s` : v => `${Math.round(v)} B/s`);
    const grid = (id === 'restarts' && max < 2 ? [0, 1] : [0, 0.5, 1]).map(f => {
      const v = max * f;
      return svg`<line x1=${L} x2=${W - R} y1=${y(v)} y2=${y(v)} stroke="var(--line-soft)"></line>
        <text x=${L - 6} y=${y(v) + 3.5} text-anchor="end" font-size="10" fill="var(--fg-3)" font-family="var(--font-mono)">${f === 0 ? '0' : axis(v)}</text>`;
    });
    const ticks = [0, 0.25, 0.5, 0.75, 1].map(f => {
      const i = Math.round(f * (n - 1));
      const anchor = f === 0 ? 'start' : f === 1 ? 'end' : 'middle';
      return svg`<text x=${x(i)} y=${H - 6} text-anchor=${anchor} font-size="10" fill="var(--fg-3)" font-family="var(--font-mono)">${this._time(d.from + i * d.step)}</text>`;
    });
    const h = this._hover?.chart === id ? this._hover.i : null;
    const cross = h === null ? '' : svg`<line x1=${x(h)} x2=${x(h)} y1=${T} y2=${H - B} stroke="var(--fg-2)" stroke-width="1" stroke-dasharray="3 3"></line>`;
    const left = h !== null && x(h) > W / 2;
    const tip = h === null ? '' : html`
      <div class="tip" style=${left ? `right:${(((W - x(h)) / W) * 100 + 1.5).toFixed(1)}%` : `left:${((x(h) / W) * 100 + 1.5).toFixed(1)}%`}>
        <div class="when">${this._time(d.from + h * d.step)}</div>
        ${[...series].reverse().map(s => html`<div class="line"><span><i style="background:${s.color}"></i>${s.label}</span><span class="v">${s.values[h] === null ? '—' : unit(s.values[h])}${s.note?.(h) ?? ''}</span></div>`)}
      </div>`;
    const label = `${title || { cpu: 'CPU', mem: 'Memory', net: 'Network', restarts: 'Restarts' }[id]} over the last ${RANGES.find(r => r[0] === this._range)[1]}`;
    return html`
      <div class="plot">
        <svg viewBox="0 0 ${W} ${H}" role="img" aria-label=${label}
          @pointermove=${e => { this._hover = { chart: id, i: this._indexAt(e, n) }; }}
          @pointerleave=${() => { this._hover = null; }}>
          ${grid}${marks}${ticks}${cross}
          <rect x=${L} y=${T} width=${W - L - R} height=${H - T - B} fill="transparent"></rect>
        </svg>
        ${tip}
      </div>`;
  }

  _legend(series) {
    return html`<div class="legend">${series.map(s => html`<span><i style="background:${s.color}"></i>${s.label}</span>`)}</div>`;
  }

  _summary(kinds) {
    const sum = v => (v ?? []).reduce((a, b) => a + (b ?? 0), 0);
    const stats = v => {
      const xs = v.filter(x => x !== null);
      return xs.length ? { avg: xs.reduce((a, b) => a + b, 0) / xs.length, max: Math.max(...xs) } : null;
    };
    return html`
      <table>
        <thead><tr><th>Kind</th><th class="num">CPU average</th><th class="num">CPU peak</th><th class="num">Memory average</th><th class="num">Memory peak</th><th class="num">Restarts</th><th class="num">Out of memory</th></tr></thead>
        <tbody>${kinds.map(k => {
          const c = stats(k.cpu), m = stats(k.mem);
          return html`<tr><td><i style="background:${KIND_COLOR[k.kind]}"></i>${KIND_LABEL[k.kind]}</td>
            <td class="num">${c ? fmt.cores(c.avg) : '—'}</td><td class="num">${c ? fmt.cores(c.max) : '—'}</td>
            <td class="num">${m ? fmt.bytes(m.avg) : '—'}</td><td class="num">${m ? fmt.bytes(m.max) : '—'}</td>
            <td class="num">${sum(k.restarts)}</td><td class="num">${sum(k.ooms)}</td></tr>`;
        })}</tbody>
      </table>`;
  }

  // Container restarts per step, stacked by kind; out-of-memory kills in
  // the tooltip and the table. A line instead when there were none.
  _restarts(d, span) {
    const total = d.kinds.reduce((a, k) => a + (k.restarts ?? []).reduce((x, y) => x + (y ?? 0), 0), 0);
    if (!total) return html`<div><div class="chart-head"><span class="chart-title">Restarts</span><span class="legend">No container restarted in the last ${span}.</span></div></div>`;
    const series = d.kinds.map(k => ({
      key: k.kind, label: KIND_LABEL[k.kind], color: KIND_COLOR[k.kind], values: k.restarts,
      note: i => (k.ooms?.[i] ? ` (${k.ooms[i]} out of memory)` : ''),
    }));
    return html`
      <div>
        <div class="chart-head"><span class="chart-title">Restarts</span>${this._legend(series)}</div>
        ${this._chart('restarts', series, v => String(Math.round(v)), { stacked: true, bars: true })}
      </div>`;
  }

  _renderBody() {
    const d = this._data;
    if (this._error && !d) return html`<div class="error">${this._error}</div>`;
    if (!d) return html`<div class="empty">Loading…</div>`;
    if (!d.enabled) return html`<div class="empty">This Loop doesn't keep a resource history.</div>`;
    const span = RANGES.find(r => r[0] === this._range)[1];
    if (d.since === null) return html`<div class="empty">Nothing recorded for this project in the last ${span}: its sandboxes and apps show here while they run.</div>`;
    const kinds = d.kinds.map(k => ({ key: k.kind, label: KIND_LABEL[k.kind], color: KIND_COLOR[k.kind], cpu: k.cpu, mem: k.mem }));
    const cpu = kinds.map(k => ({ ...k, values: k.cpu }));
    const mem = kinds.map(k => ({ ...k, values: k.mem }));
    const net = [
      { key: 'rx', label: 'In', color: NET_COLOR.rx, values: d.net.rx },
      { key: 'tx', label: 'Out', color: NET_COLOR.tx, values: d.net.tx },
    ];
    const step = d.step >= 3_600_000 ? `${d.step / 3_600_000} hour` : `${d.step / 60_000} minutes`;
    return html`
      ${this._error ? html`<div class="error" style="padding:0">${this._error}</div>` : ''}
      <div>
        <div class="chart-head"><span class="chart-title">CPU</span>${this._legend(cpu)}</div>
        ${this._chart('cpu', cpu, fmt.cores, { stacked: true })}
      </div>
      <div>
        <div class="chart-head"><span class="chart-title">Memory</span>${this._legend(mem)}</div>
        ${this._chart('mem', mem, fmt.bytes, { stacked: true })}
      </div>
      <div>
        <div class="chart-head"><span class="chart-title">Network</span>${this._legend(net)}</div>
        ${this._chart('net', net, fmt.rate, { stacked: false })}
      </div>
      ${this._restarts(d, span)}
      ${this._summary(d.kinds)}
      <div class="fine">Averages per ${step === '1 hour' ? 'hour' : step}. ${d.since > d.from ? html`History starts at ${this._time(d.since)}.` : ''} CPU in cores; memory includes each sandbox's own overhead.</div>
    `;
  }

  // The app metrics tab: how collection is going, a metric picker, its chart
  // and a table; how to turn it on when nothing is collected.
  _renderApp() {
    const a = this._app;
    if (this._appError && !a) return html`<div class="error">${this._appError}</div>`;
    if (!a) return html`<div class="empty">Loading…</div>`;
    if (!a.enabled) return html`<div class="empty">This Loop doesn't keep a resource history.</div>`;
    const span = RANGES.find(r => r[0] === this._range)[1];
    const status = a.targets.map(t => {
      const who = KIND_LABEL[t.kind];
      if (!t.up) {
        const over = t.samples !== null && t.sampleLimit && t.samples > t.sampleLimit;
        return html`<div><b>${who}:</b> <span class="warn">the last collection failed</span>${over
          ? html`: it returned ${plural(t.samples, 'sample')}, over the limit of ${t.sampleLimit.toLocaleString()} per scrape, so none were kept.`
          : '. Check that the app serves Prometheus metrics on the port and path its labels name.'}</div>`;
      }
      return html`<div><b>${who}:</b> collected${t.series !== null ? html`, ${plural(t.series, 'series', 'series')}${t.seriesLimit ? ` of the ${t.seriesLimit.toLocaleString()} allowed` : ''}` : ''}.${t.dropped
        ? html` <span class="warn">New series over the limit are being dropped (${plural(t.dropped, 'sample')} at the last scrape): use fewer distinct label values.</span>` : ''}</div>`;
    });
    if (!a.targets.length && !a.names.length) {
      return html`<div class="setup">
        Nothing is collected from this project's apps yet. To chart an app's own metrics, serve them in the Prometheus format and label its service in the compose file:
        <pre>services:
  web:
    labels:
      prometheus.io/scrape: "true"
      prometheus.io/port: "9100"   # where the metrics are served
      prometheus.io/path: /metrics # optional</pre>
        <p>Then restart the dev server or deploy a release. One service per stack; keep label values few (no user ids or URLs with ids as labels).</p>
      </div>`;
    }
    const s = this._series;
    const m = this._metric;
    const kinds = this._appKinds();
    const unit = m ? metricUnit(m.name, m.type) : fmt.num;
    let body = html`<div class="empty">${m ? 'Loading…' : `No metrics from the ${KIND_LABEL[this._kind].toLowerCase()} in the last 7 days.`}</div>`;
    if (s && m) {
      const series = s.series.map((x, i) => ({ key: x.label, label: x.label, color: SERIES_COLOR[i], values: x.values }));
      if (s.other) series.push({ key: '__other', label: `Other (${plural(s.other.count, 'series', 'series')})`, color: OTHER_COLOR, values: s.other.values });
      const stats = v => { const xs = v.filter(x => x !== null); return xs.length ? { avg: xs.reduce((p, q) => p + q, 0) / xs.length, max: Math.max(...xs), last: xs.at(-1) } : null; };
      const any = series.some(x => x.values.some(v => v !== null));
      const what = m.type === 'counter' ? 'per second' : m.type === 'histogram' ? '50th, 95th and 99th percentiles' : 'average per step';
      body = !any ? html`<div class="empty">No samples of ${m.name} from the ${KIND_LABEL[this._kind].toLowerCase()} in the last ${span}.</div>` : html`
        <div>
          <div class="chart-head"><span class="chart-title">${m.name}</span><span class="legend">${what}</span></div>
          ${series.length > 1 ? html`<div style="margin-bottom:6px">${this._legend(series)}</div>` : ''}
          ${this._chart('app', series, unit, { stacked: false, data: s, title: m.name })}
        </div>
        <table>
          <thead><tr><th>${m.type === 'histogram' ? 'Percentile' : 'Series'}</th><th class="num">Average</th><th class="num">Peak</th><th class="num">Latest</th></tr></thead>
          <tbody>${series.map(x => {
            const st = stats(x.values);
            return html`<tr><td class="label"><i style="background:${x.color}"></i>${x.label}</td>
              <td class="num">${st ? unit(st.avg) : '—'}</td><td class="num">${st ? unit(st.max) : '—'}</td><td class="num">${st ? unit(st.last) : '—'}</td></tr>`;
          })}</tbody>
        </table>`;
    }
    return html`
      ${this._appError ? html`<div class="error" style="padding:0">${this._appError}</div>` : ''}
      ${status.length ? html`<div class="status">${status}</div>` : ''}
      <div class="pick">
        <select aria-label="Metric" @change=${e => this._pickMetric(e.target.value)}>
          ${a.names.map(n => html`<option value=${n.name} ?selected=${n.name === m?.name}>${n.name}${n.type === 'histogram' ? ' (histogram)' : ''}</option>`)}
        </select>
        ${kinds.length > 1 ? html`<div class="segmented" role="group" aria-label="Which app">
          ${kinds.map(k => html`<button class="seg-btn ${k === this._kind ? 'active' : ''}" aria-pressed=${k === this._kind} @click=${() => this._pickKind(k)}>${KIND_LABEL[k]}</button>`)}
        </div>` : ''}
      </div>
      ${body}
      <div class="fine">From the app's own Prometheus metrics. Counters are shown per second, histograms as percentiles; the five largest series are drawn and the rest summed as Other.</div>
    `;
  }

  render() {
    const name = this.project?.workstream ? `${this.project.parentId} · ${this.project.workstream}` : this.project?.name ?? '';
    return html`
      <div class="overlay" @click=${(e) => e.target === e.currentTarget && this._close()}>
        <div class="box" role="dialog" aria-label="Metrics">
          <div class="head">
            <span class="title">Metrics</span>
            <div class="segmented" role="group" aria-label="Time range">
              ${RANGES.map(([r, label]) => html`<button class="seg-btn ${r === this._range ? 'active' : ''}" title=${`The last ${label}`} aria-pressed=${r === this._range} @click=${() => this._setRange(r)}>${r}</button>`)}
            </div>
            <button class="icon-btn" title="Refresh" ?disabled=${this._loading} @click=${() => this._refresh()}>${iconRefresh}</button>
            <button class="icon-btn" title="Close" @click=${this._close}>${iconClose}</button>
          </div>
          <div class="hint">${this._tab === 'app'
            ? html`What ${name}'s dev server and release report about themselves, from their own metrics. Hover a chart for the numbers.`
            : html`What ${name}'s agent, shell, dev server and release use over time, and when their containers restarted. Hover a chart for the numbers.`}</div>
          <div class="tabs" role="tablist">
            <button class="tab ${this._tab === 'resources' ? 'active' : ''}" role="tab" aria-selected=${this._tab === 'resources'} @click=${() => this._setTab('resources')}>Resources</button>
            <button class="tab ${this._tab === 'app' ? 'active' : ''}" role="tab" aria-selected=${this._tab === 'app'} @click=${() => this._setTab('app')}>App metrics</button>
          </div>
          <div class="body">${this._tab === 'app' ? this._renderApp() : this._renderBody()}</div>
        </div>
      </div>
    `;
  }
}

customElements.define('loop-resources-dialog', LoopResourcesDialog);
