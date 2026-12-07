import { LitElement, html, css } from 'lit';

// The agent's requests to read its apps' data (backend/src/agent-access.js),
// in the agent's column under its terminal: a card asking to allow reading the release's logs
// (once, for this agent session, always for this project, or not), and a
// short note each time the agent read something. The project screen feeds
// it from its event stream (agent-permission, agent-read). `floating`: the
// agent isn't on screen, so it's in the page's corner instead.

class LoopAgentAccess extends LitElement {
  static properties = {
    projectId: { type: String },
    floating: { type: Boolean, reflect: true },
    pending: { attribute: false }, // [{ id, what, at, expiresAt }]
    lastRead: { attribute: false }, // { what, lines?, at }
    _busy: { state: true },
    _error: { state: true },
    _now: { state: true },
    _readShown: { state: true },
  };

  constructor() {
    super();
    this.pending = [];
    this.lastRead = null;
    this._busy = false;
    this._error = '';
    this._now = Date.now();
  }

  connectedCallback() {
    super.connectedCallback();
    this._tick = setInterval(() => { if (this.pending?.length) this._now = Date.now(); }, 1000);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this._tick);
    clearTimeout(this._readTimer);
  }

  updated(changed) {
    if (changed.has('lastRead') && this.lastRead) {
      this._readShown = this.lastRead;
      clearTimeout(this._readTimer);
      this._readTimer = setTimeout(() => { this._readShown = null; }, 6000);
    }
    if (changed.has('pending')) this._error = '';
  }

  async _answer(req, decision) {
    this._busy = true;
    this._error = '';
    try {
      const r = await fetch(`/api/projects/${encodeURIComponent(this.projectId)}/agent-access/requests/${encodeURIComponent(req.id)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    } catch (err) {
      this._error = err.message;
    } finally {
      this._busy = false;
    }
  }

  static styles = css`
    :host { display: block; flex: none; }
    :host([floating]) { position: fixed; right: 16px; bottom: 16px; z-index: 150; width: 440px; max-width: calc(100vw - 32px); }
    @media (max-width: 768px) { :host([floating]) { bottom: 76px; } }
    :host([floating]) .card { margin: 0; box-shadow: 0 8px 32px oklch(0 0 0 / 0.45); }
    .card {
      margin: 8px 12px 12px; background: var(--bg-2); border: 1px solid oklch(0.78 0.16 65 / 0.5); border-radius: var(--radius);
      padding: 14px 16px; font-family: var(--font-sans); display: flex; flex-direction: column; gap: 10px;
    }
    .head { display: flex; justify-content: space-between; gap: 12px; font-size: 13px; color: var(--fg-2); }
    .title { font-size: 14px; font-weight: 600; color: var(--fg-0); }
    .what { font-family: var(--font-mono); font-size: 12px; color: var(--fg-1); word-break: break-word; }
    .why { font-size: 13px; color: var(--fg-1); line-height: 1.45; }
    .buttons { display: flex; flex-wrap: wrap; gap: 6px; }
    button {
      height: 32px; padding: 0 12px; font-size: 13px; font-family: var(--font-sans); border-radius: var(--radius-sm);
      border: 1px solid var(--line); background: transparent; color: var(--fg-1); cursor: pointer;
    }
    button:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
    button.primary { background: var(--accent, #A6E35B); border-color: transparent; color: #111; font-weight: 500; }
    button.primary:hover:not(:disabled) { filter: brightness(1.08); background: var(--accent, #A6E35B); color: #111; }
    button:disabled { opacity: 0.5; cursor: default; }
    .error { color: var(--del); font-size: 12px; }
    .read {
      background: var(--bg-1); border-top: 1px solid var(--line-soft);
      padding: 6px 14px; font-size: 12px; color: var(--fg-2); font-family: var(--font-sans);
    }
    .read b { font-weight: 500; color: var(--fg-1); }
  `;

  render() {
    const req = this.pending?.[0];
    const left = req ? Math.max(0, Math.round((req.expiresAt - this._now) / 1000)) : 0;
    return html`
      ${this._readShown ? html`<div class="read" role="status">The agent read <b>${this._readShown.what}</b>${typeof this._readShown.lines === 'number' ? ` (${this._readShown.lines} line${this._readShown.lines === 1 ? '' : 's'})` : ''}.</div>` : ''}
      ${req ? html`
        <div class="card" role="alertdialog" aria-label="The agent asks to read the release's logs">
          <div class="head"><span class="title">Let the agent read these release logs?</span><span>${left ? `Waits ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Expired'}</span></div>
          <div class="what">${req.what}</div>
          <div class="why">They can hold your users' data, secrets from the release's environment if the app or its build prints them, and text anyone can send your app, which could try to steer the agent.</div>
          <div class="buttons">
            <button class="primary" ?disabled=${this._busy} @click=${() => this._answer(req, 'once')}>Allow once</button>
            <button ?disabled=${this._busy} @click=${() => this._answer(req, 'session')} title="Until the agent starts a new conversation or its sandbox stops">For this session</button>
            <button ?disabled=${this._busy} @click=${() => this._answer(req, 'always')} title="Change it back on the Release page, under Access">Always for this project</button>
            <button ?disabled=${this._busy} @click=${() => this._answer(req, 'deny')}>Deny</button>
          </div>
          ${this._error ? html`<div class="error">${this._error}</div>` : ''}
          ${this.pending.length > 1 ? html`<div class="why">${this.pending.length - 1} more waiting</div>` : ''}
        </div>
      ` : ''}
    `;
  }
}

customElements.define('loop-agent-access', LoopAgentAccess);
