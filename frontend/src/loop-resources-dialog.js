import { LitElement, html, svg, css } from 'lit';
import { iconClose, iconRefresh } from './icons.js';

// "Resources" dialog, opened from the top-bar menu on a project page when
// this Loop has a resource history (GET /api/config: resourceHistory). The
// project's CPU, memory and network over time, per kind of pod, from
// GET /api/projects/:id/resources (backend/src/resource-history.js).

const RANGES = [['1h', '1 hour'], ['6h', '6 hours'], ['24h', '24 hours'], ['7d', '7 days']];
const KIND_LABEL = { agent: 'Agent', shell: 'Shell', dev: 'Dev server', release: 'Release' };
// Fixed per kind, so a kind keeps its colour whatever else is shown.
// Validated as a categorical set (lightness, chroma, colour-blind separation,
// contrast) on the dialog's surface, --bg-1.
const KIND_COLOR = { agent: '#338ced', shell: '#e76624', dev: '#00a888', release: '#d28e05' };
const NET_COLOR = { rx: '#338ced', tx: '#e76624' };

const MiB = 2 ** 20;
export const fmt = {
  cores: v => `${v.toFixed(v < 0.1 ? 3 : 2)} cores`,
  bytes: v => (v >= 1024 * MiB ? `${(v / 1024 / MiB).toFixed(1)} GiB` : v >= MiB ? `${Math.round(v / MiB)} MiB` : `${Math.round(v / 1024)} KiB`),
  rate: v => (v >= 1e6 ? `${(v / 1e6).toFixed(1)} MB/s` : v >= 1e3 ? `${(v / 1e3).toFixed(1)} kB/s` : `${Math.round(v)} B/s`),
};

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
    // { chart: 'cpu' | 'mem' | 'net', i } while the pointer is over a chart.
    _hover: { state: true },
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
    .hint { padding: 0 20px 12px; font-size: 12px; color: var(--fg-3); line-height: 1.5; border-bottom: 1px solid var(--line-soft); }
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
  `;

  constructor() {
    super();
    this.project = null;
    this._range = '24h';
    this._data = null;
    this._loading = false;
    this._error = '';
    this._hover = null;
    this._onKeyDown = (e) => { if (e.key === 'Escape') this._close(); };
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('keydown', this._onKeyDown);
    this._load();
    this._timer = setInterval(() => this._load(), 60_000);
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
    this._hover = null;
    this._load();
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

  // x for step i; the pointer's step for an event over the SVG.
  _x(i) { return L + (i / Math.max(1, this._data.points - 1)) * (W - L - R); }
  _indexAt(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    const i = Math.round(((x - L) / (W - L - R)) * (this._data.points - 1));
    return Math.max(0, Math.min(this._data.points - 1, i));
  }

  // series: [{ key, label, color, values, note? }]; stacked areas, stacked
  // bars (counts per step) or lines. note(i): more for the tooltip.
  _chart(id, series, unit, { stacked, bars = false }) {
    const d = this._data;
    const n = d.points;
    const covered = i => series.some(s => s.values[i] !== null);
    const totals = Array.from({ length: n }, (_, i) => (stacked
      ? series.reduce((a, s) => a + (s.values[i] ?? 0), 0)
      : Math.max(0, ...series.map(s => s.values[i] ?? 0))));
    const top = Math.max(...totals, 0) * 1.1 || 1;
    const y = v => T + (1 - v / top) * (H - T - B);
    const x = i => this._x(i);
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
    const label = `${{ cpu: 'CPU', mem: 'Memory', net: 'Network', restarts: 'Restarts' }[id]} over the last ${RANGES.find(r => r[0] === this._range)[1]}`;
    return html`
      <div class="plot">
        <svg viewBox="0 0 ${W} ${H}" role="img" aria-label=${label}
          @pointermove=${e => { this._hover = { chart: id, i: this._indexAt(e) }; }}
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

  render() {
    const name = this.project?.workstream ? `${this.project.parentId} · ${this.project.workstream}` : this.project?.name ?? '';
    return html`
      <div class="overlay" @click=${(e) => e.target === e.currentTarget && this._close()}>
        <div class="box" role="dialog" aria-label="Resources">
          <div class="head">
            <span class="title">Resources</span>
            <div class="segmented" role="group" aria-label="Time range">
              ${RANGES.map(([r, label]) => html`<button class="seg-btn ${r === this._range ? 'active' : ''}" title=${`The last ${label}`} aria-pressed=${r === this._range} @click=${() => this._setRange(r)}>${r}</button>`)}
            </div>
            <button class="icon-btn" title="Refresh" ?disabled=${this._loading} @click=${() => this._load()}>${iconRefresh}</button>
            <button class="icon-btn" title="Close" @click=${this._close}>${iconClose}</button>
          </div>
          <div class="hint">What ${name}'s agent, shell, dev server and release use over time, and when their containers restarted. Hover a chart for the numbers.</div>
          <div class="body">${this._renderBody()}</div>
        </div>
      </div>
    `;
  }
}

customElements.define('loop-resources-dialog', LoopResourcesDialog);
