import { LitElement, html, css } from 'lit';

// The agent's requests to read its apps' data (backend/src/agent-access.js),
// on the project page: a card asking to allow reading the release's logs
// (once, for this agent session, always for this project, or not), and a
// short note each time the agent read something. The project screen feeds
// it from its event stream (agent-permission, agent-read).

class LoopAgentAccess extends LitElement {
  static properties = {
    projectId: { type: String },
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
    :host { position: fixed; right: 16px; bottom: 16px; z-index: 150; display: flex; flex-direction: column; gap: 8px; align-items: flex-end; max-width: calc(100vw - 32px); }
    .card {
      width: 430px; max-width: 100%; background: var(--bg-1); border: 1px solid var(--line); border-radius: var(--radius);
      box-shadow: 0 8px 32px oklch(0 0 0 / 0.45); padding: 14px 16px; font-family: var(--font-sans);
      border-left: 3px solid var(--warn, #d28e05);
    }
    .title { font-size: 13px; font-weight: 600; color: var(--fg-0); margin-bottom: 4px; }
    .what { font-family: var(--font-mono); font-size: 12px; color: var(--fg-1); margin-bottom: 8px; word-break: break-word; }
    .why { font-size: 12px; color: var(--fg-2); line-height: 1.5; margin-bottom: 12px; }
    .buttons { display: flex; flex-wrap: wrap; gap: 6px; }
    button {
      padding: 5px 10px; font-size: 12px; font-family: var(--font-sans); border-radius: var(--radius-sm);
      border: 1px solid var(--line); background: var(--bg-2); color: var(--fg-1); cursor: pointer;
    }
    button:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
    button.primary { background: var(--accent, #A6E35B); border-color: transparent; color: #111; font-weight: 500; }
    button.primary:hover:not(:disabled) { filter: brightness(1.08); background: var(--accent, #A6E35B); color: #111; }
    button:disabled { opacity: 0.5; cursor: default; }
    .foot { display: flex; justify-content: space-between; margin-top: 10px; font-size: 11px; color: var(--fg-3); }
    .error { color: var(--del); font-size: 12px; margin-top: 8px; }
    .read {
      background: var(--bg-1); border: 1px solid var(--line-soft); border-radius: var(--radius-sm);
      padding: 6px 10px; font-size: 12px; color: var(--fg-2); font-family: var(--font-sans);
      box-shadow: 0 4px 16px oklch(0 0 0 / 0.3); max-width: 380px;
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
          <div class="title">The agent wants to read your release's logs</div>
          <div class="what">${req.what}</div>
          <div class="why">Your release serves real users: its logs can hold their data, and text anyone can send your app, which could try to steer the agent. Allow it if you asked the agent to look into a problem.</div>
          <div class="buttons">
            <button class="primary" ?disabled=${this._busy} @click=${() => this._answer(req, 'once')}>Allow once</button>
            <button ?disabled=${this._busy} @click=${() => this._answer(req, 'session')} title="Until the agent starts a new conversation or its sandbox stops">For this session</button>
            <button ?disabled=${this._busy} @click=${() => this._answer(req, 'always')} title="Change it back in Log history…">Always for this project</button>
            <button ?disabled=${this._busy} @click=${() => this._answer(req, 'deny')}>Deny</button>
          </div>
          ${this._error ? html`<div class="error">${this._error}</div>` : ''}
          <div class="foot"><span>${this.pending.length > 1 ? `${this.pending.length - 1} more waiting` : ''}</span><span>${left ? `The agent waits ${left}s` : 'Expired'}</span></div>
        </div>
      ` : ''}
    `;
  }
}

customElements.define('loop-agent-access', LoopAgentAccess);
