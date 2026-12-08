import { LitElement, html, css } from 'lit';
import { iconClose } from './icons.js';

// "What's running": everything that holds this Loop's resources, in every
// project, each with a Stop (GET /api/running, POST /api/running/stop). With a
// limit on the Loop, also how much of it is taken. Opened from the account
// menu, and from a sandbox that had no room to start.
//
// `resource`: the limit to show (the one a start ran into); else the fullest.
// Event: close, with { stopped }: whether anything was stopped.

const KINDS = { agent: 'Agent', shell: 'Shell', dev: 'Dev', release: 'Release', buildkit: 'Image builder' };
const ORDER = Object.keys(KINDS);
const STATES = { starting: 'starting', stopping: 'stopping', crashing: 'keeps crashing' };
const REFRESH_MS = 4000;

const RESOURCES = {
  'limits.memory': 'Memory allocation',
  'requests.memory': 'Guaranteed memory',
  'requests.cpu': 'Guaranteed CPU',
};

const number = (resource, v) => Number((resource.endsWith('cpu') ? v / 1000 : v / 2 ** 30).toFixed(2));
const unit = resource => (resource.endsWith('cpu') ? 'CPU' : 'GiB');
export const amount = (resource, v) => `${number(resource, v)} ${unit(resource)}`;

// The limit to show, or null.
export function shownLimit(limits, resource) {
  return limits.find(l => l.resource === resource)
    ?? [...limits].sort((a, b) => b.used / b.limit - a.used / a.limit)[0] ?? null;
}

const keyOf = i => `${i.kind}:${i.projectId ?? ''}`;

class LoopRunningDialog extends LitElement {
  static properties = {
    resource: { type: String },
    _data: { state: true },
    _error: { state: true },
    _stopping: { state: true }, // Set of keys
  };

  static styles = css`
    .overlay { position: fixed; inset: 0; background: oklch(0 0 0 / 0.55); display: flex; align-items: center; justify-content: center; z-index: 200; font-family: var(--font-sans); line-height: 1.5; }
    .box { background: var(--bg-1); border: 1px solid var(--line); border-radius: var(--radius); width: 560px; max-width: calc(100vw - 32px); max-height: calc(100dvh - 64px); display: flex; flex-direction: column; box-shadow: 0 8px 32px oklch(0 0 0 / 0.4); }
    .head { display: flex; align-items: center; padding: 14px 14px 4px 20px; }
    h2 { flex: 1; margin: 0; font-size: 16px; font-weight: 600; color: var(--fg-0); }
    .close { display: flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; border: none; }
    .limit { padding: 6px 20px 14px; display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--fg-2); }
    .limit div:first-child { display: flex; justify-content: space-between; gap: 12px; color: var(--fg-0); font-size: 14px; }
    .track { height: 8px; border-radius: 4px; background: var(--bg-3); overflow: hidden; }
    .fill { height: 100%; background: var(--accent); }
    .fill.full { background: var(--warn); }
    .body { overflow-y: auto; border-top: 1px solid var(--line-soft); padding: 6px 20px 14px; }
    .row { display: flex; align-items: center; gap: 12px; padding: 10px 0; }
    .row + .row { border-top: 1px solid var(--line-soft); }
    .what { flex: 1; min-width: 0; font-size: 14px; color: var(--fg-0); overflow-wrap: anywhere; }
    .what small { display: block; font-size: 13px; color: var(--fg-2); }
    .n { flex: none; font-size: 13px; color: var(--fg-1); font-variant-numeric: tabular-nums; }
    .none { width: 72px; flex: none; }
    .msg { padding: 20px 0; font-size: 14px; color: var(--fg-2); text-align: center; }
    .error { padding: 10px 0 4px; font-size: 13px; color: var(--del); }
    button { flex: none; min-width: 72px; height: 32px; padding: 0 12px; font: 13px var(--font-sans); border-radius: var(--radius-sm); border: 1px solid var(--line); background: transparent; color: var(--fg-1); cursor: pointer; }
    button.close { min-width: 0; }
    button:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
    button:disabled { opacity: 0.6; cursor: default; }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  `;

  constructor() {
    super();
    this.resource = '';
    this._data = null;
    this._error = '';
    this._stopping = new Set();
    this._stopped = false;
  }

  connectedCallback() {
    super.connectedCallback();
    this._onKey = (e) => { if (e.key === 'Escape') this._close(); };
    window.addEventListener('keydown', this._onKey);
    this._load();
    this._timer = setInterval(() => this._load(), REFRESH_MS);
  }

  disconnectedCallback() {
    window.removeEventListener('keydown', this._onKey);
    clearInterval(this._timer);
    super.disconnectedCallback();
  }

  firstUpdated() { this.renderRoot.querySelector('.close').focus(); }

  _close() { this.dispatchEvent(new CustomEvent('close', { detail: { stopped: this._stopped } })); }

  async _load() {
    try {
      const res = await fetch('/api/running');
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      this._data = body;
    } catch {
      if (!this._data) this._error = "Couldn't load what's running. Trying again…";
      return;
    }
    if (this._error.startsWith("Couldn't load")) this._error = '';
  }

  async _stop(item) {
    const key = keyOf(item);
    this._error = '';
    this._stopping = new Set([...this._stopping, key]);
    try {
      const res = await fetch('/api/running/stop', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: item.kind, projectId: item.projectId }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "It couldn't be stopped. Try again.");
      this._stopped = true;
    } catch (err) {
      this._error = err.message;
    }
    await this._load();
    this._stopping = new Set([...this._stopping].filter(k => k !== key));
  }

  _note(item) {
    const parts = item.projectId ? [KINDS[item.kind]] : ['Stops automatically when not in use'];
    if (item.busy) parts.push('working');
    if (STATES[item.state]) parts.push(STATES[item.state]);
    return html`<small>${parts.join(' · ')}</small>`;
  }

  _renderRow(item, limit) {
    const key = keyOf(item);
    const stopping = this._stopping.has(key) || item.state === 'stopping';
    const name = item.projectId ? item.label : KINDS[item.kind];
    return html`<div class="row">
      <div class="what">${name}${this._note(item)}</div>
      ${limit ? html`<span class="n">${amount(limit.resource, item.uses[limit.resource] ?? 0)}</span>` : ''}
      <button ?disabled=${stopping} aria-label=${`Stop ${name}${item.projectId ? `, ${KINDS[item.kind]}` : ''}`}
        @click=${() => this._stop(item)}>${stopping ? 'Stopping…' : 'Stop'}</button>
    </div>`;
  }

  render() {
    const items = [...(this._data?.items ?? [])].sort((a, b) => !a.projectId - !b.projectId
      || (a.label ?? '').localeCompare(b.label ?? '') || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
    const limit = shownLimit(this._data?.limits ?? [], this.resource);
    // What else counts: Loop's own pod, where it shares the limit.
    const rest = limit ? limit.used - items.reduce((n, i) => n + (i.uses[limit.resource] ?? 0), 0) : 0;
    return html`
      <div class="overlay" @click=${e => e.target === e.currentTarget && this._close()}>
        <div class="box" role="dialog" aria-modal="true" aria-label="What's running">
          <div class="head"><h2>What's running</h2><button class="close" aria-label="Close" @click=${this._close}>${iconClose}</button></div>
          ${limit ? html`<div class="limit">
            <div><span>${RESOURCES[limit.resource]}</span><span>${number(limit.resource, limit.used)} of ${amount(limit.resource, limit.limit)}</span></div>
            <div class="track"><div class="fill ${limit.used / limit.limit > 0.8 ? 'full' : ''}" style="width:${Math.min(100, 100 * limit.used / limit.limit)}%"></div></div></div>` : ''}
          <div class="body">
            ${this._error ? html`<div class="error" role="alert">${this._error}</div>` : ''}
            ${!this._data ? (this._error ? '' : html`<div class="msg">Loading…</div>`)
              : items.length ? items.map(i => this._renderRow(i, limit)) : html`<div class="msg">Nothing is running.</div>`}
            ${rest > 0 ? html`<div class="row"><div class="what">Loop<small>Always on</small></div><span class="n">${amount(limit.resource, rest)}</span><span class="none"></span></div>` : ''}
          </div>
        </div>
      </div>`;
  }
}

customElements.define('loop-running-dialog', LoopRunningDialog);
