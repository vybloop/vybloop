import { LitElement, html, css } from 'lit';
import { iconClose, iconRefresh } from './icons.js';

// "Log history" dialog: a project's dev server's and releases' past output,
// searched, newest first (GET /api/projects/:id/log-history;
// backend/src/log-history.js). Offered when this Loop has a log history
// (GET /api/config: logHistory): from the top-bar menu, the Logs tab and the
// release dialog.

const RANGES = [['1h', '1 hour'], ['6h', '6 hours'], ['24h', '24 hours'], ['7d', '7 days']];
const KINDS = [['', 'Both'], ['dev', 'Dev server'], ['release', 'Release']];

// Whether this Loop has a log history: asked once per page.
let enabled = null;
export function logHistoryEnabled() {
  enabled ??= fetch('/api/config').then(r => (r.ok ? r.json() : {})).then(c => !!c.logHistory).catch(() => false);
  return enabled;
}

class LoopLogHistoryDialog extends LitElement {
  static properties = {
    project: { attribute: false },
    kind: { type: String },
    _range: { state: true },
    _q: { state: true },
    _lines: { state: true },
    _more: { state: true },
    _notice: { state: true },
    _off: { state: true },
    _manageUrl: { state: true },
    _loading: { state: true },
    _error: { state: true },
    _agent: { state: true },
  };

  constructor() {
    super();
    this.kind = '';
    this._range = '24h';
    this._q = '';
    this._lines = null;
    this._more = false;
    this._loading = false;
    this._error = '';
    this._seq = 0;
    // Escape closes this one only, not a dialog it was opened from.
    this._onKeyDown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); this._close(); } };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('keydown', this._onKeyDown, true);
    this._load();
    this._loadAgent();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('keydown', this._onKeyDown, true);
    clearTimeout(this._typing);
  }

  // A fresh search, or (older) the page before the last line shown.
  async _load(older = false) {
    if (!this.project) return;
    const seq = ++this._seq;
    const params = new URLSearchParams({ range: this._range });
    if (this.kind) params.set('kind', this.kind);
    if (this._q.trim()) params.set('q', this._q.trim());
    const last = older ? this._lines?.at(-1) : null;
    // Up to and including the last line's millisecond (the end is
    // exclusive): lines shown already are dropped below.
    if (last) params.set('before', String(Date.parse(last.time) + 1));
    this._loading = true;
    this._error = '';
    try {
      const r = await fetch(`/api/projects/${encodeURIComponent(this.project.id)}/log-history?${params}`);
      const body = await r.json().catch(() => ({}));
      if (seq !== this._seq) return;
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      // Paging back by time: a line at the boundary's millisecond comes again.
      const seen = new Set((older ? this._lines : []).map(l => `${l.time}\n${l.msg}`));
      const lines = (body.lines || []).filter(l => !seen.has(`${l.time}\n${l.msg}`));
      this._lines = older ? [...this._lines, ...lines] : lines;
      this._more = !!body.more;
      this._notice = body.notice || '';
      this._off = !!body.off;
      this._manageUrl = body.manageUrl || '';
    } catch (err) {
      if (seq === this._seq) this._error = err.message;
    } finally {
      if (seq === this._seq) this._loading = false;
    }
  }

  _set(k, v) { this[k] = v; this._load(); }

  // Whether the agent may read the release's logs without asking
  // (backend/src/agent-access.js).
  async _loadAgent() {
    try {
      const r = await fetch(`/api/projects/${encodeURIComponent(this.project.id)}/agent-access`);
      if (r.ok) this._agent = await r.json();
    } catch { /* the line just isn't shown */ }
  }

  async _setAgent(releaseLogs) {
    const r = await fetch(`/api/projects/${encodeURIComponent(this.project.id)}/agent-access`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ releaseLogs }),
    });
    if (r.ok) this._agent = { ...this._agent, ...(await r.json()) };
  }

  _onInput(e) {
    this._q = e.target.value;
    clearTimeout(this._typing);
    this._typing = setTimeout(() => this._load(), 400);
  }

  _close() { this.dispatchEvent(new CustomEvent('close')); }

  _time(t) {
    const d = new Date(t);
    if (Number.isNaN(d.getTime())) return t;
    const today = new Date().toDateString() === d.toDateString();
    const p = n => String(n).padStart(2, '0');
    const hms = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    return today ? hms : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${hms}`;
  }

  static styles = css`
    .overlay {
      position: fixed; inset: 0; background: oklch(0 0 0 / 0.55);
      display: flex; align-items: center; justify-content: center; z-index: 210;
    }
    .box {
      background: var(--bg-1); border: 1px solid var(--line); border-radius: var(--radius);
      width: 900px; max-width: calc(100vw - 32px); height: calc(100vh - 96px); max-height: 820px;
      display: flex; flex-direction: column; box-shadow: 0 8px 32px oklch(0 0 0 / 0.4);
    }
    .head { display: flex; align-items: center; gap: 8px; padding: 16px 16px 4px 20px; }
    .title { flex: 1; font-size: 14px; font-weight: 600; color: var(--fg-0); }
    .hint { padding: 0 20px 10px; font-size: 12px; color: var(--fg-3); line-height: 1.5; }
    .icon-btn {
      display: flex; align-items: center; justify-content: center; width: 28px; height: 28px;
      border-radius: var(--radius-sm); border: none; background: transparent; color: var(--fg-2); cursor: pointer;
    }
    .icon-btn:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
    .icon-btn:disabled { opacity: 0.4; cursor: default; }
    .bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 0 20px 10px; }
    .segmented { display: flex; border: 1px solid var(--line-soft); border-radius: var(--radius-sm); overflow: hidden; }
    .seg-btn {
      padding: 4px 10px; font-size: 12px; font-family: var(--font-sans); border: none;
      background: transparent; color: var(--fg-2); cursor: pointer;
    }
    .seg-btn + .seg-btn { border-left: 1px solid var(--line-soft); }
    .seg-btn.active { background: var(--bg-3); color: var(--fg-0); }
    input[type=search] {
      flex: 1; min-width: 200px; padding: 5px 9px; font-size: 12.5px; font-family: var(--font-sans);
      background: var(--bg-2); color: var(--fg-0); border: 1px solid var(--line); border-radius: var(--radius-sm);
    }
    input[type=search]:focus { outline: none; border-color: var(--fg-3); }
    .notice {
      margin: 0 20px 10px; padding: 8px 10px; font-size: 12px; line-height: 1.5; color: var(--fg-1);
      background: var(--bg-2); border-left: 3px solid var(--warn, #d28e05); border-radius: var(--radius-sm);
    }
    .notice a { color: var(--fg-0); }
    .log {
      flex: 1; min-height: 0; overflow: auto; margin: 0 20px; background: var(--bg-0);
      border: 1px solid var(--line-soft); border-radius: var(--radius-sm);
      font-family: var(--font-mono); font-size: 12px; line-height: 1.55;
    }
    .row { display: flex; gap: 10px; padding: 0 10px; }
    .row:hover { background: var(--bg-2); }
    .t { flex: none; color: var(--fg-3); white-space: nowrap; }
    .src { flex: none; width: 18ch; overflow: hidden; text-overflow: ellipsis; color: var(--fg-3); white-space: nowrap; }
    .src.release { color: var(--fg-2); }
    .m { flex: 1; color: var(--fg-1); white-space: pre-wrap; word-break: break-word; }
    @media (max-width: 600px) {
      .row { flex-wrap: wrap; gap: 0 8px; padding: 3px 10px; border-bottom: 1px solid var(--line-soft); }
      .src { width: auto; }
      .m { flex-basis: 100%; }
    }
    .empty, .error { padding: 32px 12px; text-align: center; font-family: var(--font-sans); font-size: 13px; color: var(--fg-3); }
    .error { color: var(--del); }
    .foot { display: flex; align-items: center; gap: 10px; padding: 10px 20px 16px; font-size: 11.5px; color: var(--fg-3); }
    .foot .grow { flex: 1; text-align: right; }
    .foot b { font-weight: 500; color: var(--fg-1); }
    .foot a { color: var(--fg-2); }
    .btn {
      padding: 5px 12px; font-size: 12px; font-family: var(--font-sans); border-radius: var(--radius-sm);
      border: 1px solid var(--line); background: var(--bg-2); color: var(--fg-1); cursor: pointer;
    }
    .btn:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
    .btn:disabled { opacity: 0.5; cursor: default; }
  `;

  render() {
    const name = this.project?.workstream ? `${this.project.parentId} · ${this.project.workstream}` : this.project?.name ?? '';
    const lines = this._lines;
    return html`
      <div class="overlay" @click=${(e) => e.target === e.currentTarget && this._close()}>
        <div class="box" role="dialog" aria-label="Log history">
          <div class="head">
            <span class="title">Log history</span>
            <div class="segmented" role="group" aria-label="Time range">
              ${RANGES.map(([r, label]) => html`<button class="seg-btn ${r === this._range ? 'active' : ''}" title=${`The last ${label}`} aria-pressed=${r === this._range} @click=${() => this._set('_range', r)}>${r}</button>`)}
            </div>
            <button class="icon-btn" title="Refresh" ?disabled=${this._loading} @click=${() => this._load()}>${iconRefresh}</button>
            <button class="icon-btn" title="Close" @click=${this._close}>${iconClose}</button>
          </div>
          <div class="hint">What ${name}'s dev server and release printed, newest first. Lines are kept for 7 days.</div>
          <div class="bar">
            <div class="segmented" role="group" aria-label="Which app">
              ${KINDS.map(([k, label]) => html`<button class="seg-btn ${k === this.kind ? 'active' : ''}" aria-pressed=${k === this.kind} @click=${() => this._set('kind', k)}>${label}</button>`)}
            </div>
            <input type="search" placeholder="Find text (not case-sensitive)" aria-label="Find text" maxlength="200"
              .value=${this._q} @input=${this._onInput} @keydown=${e => { if (e.key === 'Enter') { clearTimeout(this._typing); this._load(); } }}>
          </div>
          ${this._notice ? html`<div class="notice" role="status">${this._notice}${this._manageUrl ? html` <a href=${this._manageUrl} target="_blank" rel="noopener">${this._off ? 'Turn it on ↗' : 'Account ↗'}</a>` : ''}</div>` : ''}
          <div class="log" aria-live="polite">
            ${this._error ? html`<div class="error">${this._error}</div>`
              : lines === null ? html`<div class="empty">Loading…</div>`
              : !lines.length ? html`<div class="empty">${this._off ? 'Nothing is kept.' : this._q.trim() ? 'No lines match in this time range.' : 'Nothing in this time range.'}</div>`
              : lines.map(l => html`<div class="row"><span class="t" title=${l.time}>${this._time(l.time)}</span><span class="src ${l.kind}">${l.kind === 'release' ? 'release' : 'dev'}${l.service ? html` · ${l.service}` : ''}</span><span class="m">${l.msg}</span></div>`)}
          </div>
          <div class="foot">
            ${this._agent && !this.project.parentId ? html`<span title="The agent can read the dev server's logs and the metrics without asking">Agent and release logs: ${this._agent.releaseLogs === 'always'
              ? html`<b>always allowed</b> · <a href="#" @click=${e => { e.preventDefault(); this._setAgent('ask'); }}>Ask each time</a>`
              : html`asks you each time`}</span>` : ''}
            ${this._agent && this.project.parentId && this._agent.releaseLogs === 'always' ? html`<span>Agent and release logs: <b>always allowed</b> · <a href="#" @click=${e => { e.preventDefault(); this._setAgent('ask'); }}>Ask each time</a></span>` : ''}
            <span class="grow">${lines?.length ? `${lines.length.toLocaleString()} line${lines.length === 1 ? '' : 's'}${this._more ? ', more before' : ''}` : ''}</span>
            ${this._more ? html`<button class="btn" ?disabled=${this._loading} @click=${() => this._load(true)}>Load older</button>` : ''}
          </div>
        </div>
      </div>
    `;
  }
}

customElements.define('loop-log-history-dialog', LoopLogHistoryDialog);
