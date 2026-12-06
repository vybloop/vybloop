import { LitElement, html, css } from 'lit';
import { iconClose, iconRefresh, iconExternal } from './icons.js';
import { classifyHostname, zoneOf } from './domain-hostname.js';
import { logHistoryEnabled } from './loop-log-history-dialog.js';

// "Releases" dialog, opened from the project sidebar. A release is the
// project's compose stack built from a commit and run apart from Run/Stop
// (backend/src/releases.js): deploy, stop/start, roll back, its logs, the
// release env, who may reach the release and the dev stack, and its custom
// domains (when this Loop has a domains service: backend/src/app-domains.js).
class LoopReleaseDialog extends LitElement {
  static properties = {
    project: { attribute: false },
    // The latest summary pushed over SSE by the project screen, if any.
    summary: { attribute: false },
    _summary: { state: true },
    _error: { state: true },
    _busy: { state: true },
    _logs: { state: true },
    _showLogs: { state: true },
    _logHistory: { state: true },
    _logHistoryOpen: { state: true },
    _env: { state: true },
    _envSaved: { state: true },
    _access: { state: true },
    _accessText: { state: true },
    _accessSaved: { state: true },
    _domains: { state: true },
    _domainBusy: { state: true },
    _hostInput: { state: true },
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
    .hint {
      padding: 0 20px 12px; font-size: 12px; color: var(--fg-3); line-height: 1.5;
      border-bottom: 1px solid var(--line-soft);
    }
    .icon-btn {
      display: flex; align-items: center; justify-content: center; width: 28px; height: 28px;
      border-radius: var(--radius-sm); border: none; background: transparent; color: var(--fg-2); cursor: pointer;
    }
    .icon-btn:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
    .body { overflow-y: auto; padding: 12px 20px 18px; font-size: 13px; color: var(--fg-1); }
    .section {
      margin: 18px 0 8px; font-size: 11px; font-weight: 600; text-transform: uppercase;
      letter-spacing: 0.07em; color: var(--fg-2);
    }
    .section:first-child { margin-top: 4px; }
    .status { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--fg-3); flex-shrink: 0; }
    .dot.running { background: var(--add); }
    .dot.starting, .dot.deploying, .dot.stopping { background: oklch(0.85 0.18 90); }
    .dot.crashing, .dot.failed { background: var(--del); }
    a.url { color: var(--accent); text-decoration: none; display: inline-flex; gap: 4px; align-items: center; }
    a.url:hover { text-decoration: underline; }
    .row { display: flex; align-items: center; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
    button.btn {
      height: 30px; padding: 0 12px; border-radius: var(--radius-sm); border: 1px solid var(--line);
      background: var(--bg-2); color: var(--fg-0); font: inherit; font-size: 12.5px; cursor: pointer;
    }
    button.btn.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; font-weight: 600; }
    button.btn:hover:not(:disabled) { opacity: 0.85; }
    button.btn:disabled { opacity: 0.45; cursor: default; }
    .muted { color: var(--fg-3); font-size: 12px; }
    .warn { color: var(--warn, var(--fg-2)); font-size: 12px; }
    .err { color: var(--del); font-size: 12px; word-break: break-word; }
    code, .sha { font-family: var(--font-mono, monospace); font-size: 12px; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    td { padding: 5px 6px; border-top: 1px solid var(--line-soft); vertical-align: middle; }
    td.n { width: 28px; color: var(--fg-3); }
    td.subject { color: var(--fg-1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 280px; }
    td.when { color: var(--fg-3); white-space: nowrap; }
    td.act { text-align: right; white-space: nowrap; }
    .tag { font-size: 11px; padding: 1px 6px; border-radius: 8px; background: var(--bg-3); color: var(--fg-2); }
    .tag.live { background: oklch(0.72 0.17 150 / 0.18); color: var(--add); }
    .tag.failed { background: oklch(0.72 0.18 25 / 0.15); color: var(--del); }
    pre {
      margin: 6px 0 0; padding: 10px 12px; background: var(--bg-0); border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm); font-size: 11.5px; line-height: 1.45; overflow: auto;
      max-height: 34vh; color: var(--fg-1); white-space: pre-wrap; word-break: break-all;
    }
    textarea {
      width: 100%; box-sizing: border-box; min-height: 96px; resize: vertical;
      background: var(--bg-0); color: var(--fg-0); border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm); padding: 8px 10px; font-family: var(--font-mono, monospace); font-size: 12px;
    }
    .access { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    .access h4 { margin: 0 0 6px; font-size: 12.5px; font-weight: 600; color: var(--fg-0); }
    .domains-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-top: 18px; }
    .domains-head .section { margin: 0 0 8px; }
    .domains { border: 1px solid var(--line-soft); border-radius: var(--radius-sm); overflow: hidden; }
    .domains th { text-align: left; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: var(--fg-3); padding: 8px 10px; }
    .domains td { padding: 8px 10px; }
    .domains .none { padding: 10px 12px; }
    .domains .problem { color: var(--fg-3); font-size: 12px; margin-top: 3px; }
    .domains .add { padding: 12px; border-top: 1px solid var(--line-soft); background: var(--bg-0); display: flex; flex-direction: column; gap: 8px; }
    .domains .add label { font-size: 12.5px; font-weight: 500; color: var(--fg-1); }
    .add-row { display: flex; gap: 8px; }
    .host-field {
      flex: 1; display: flex; align-items: center; height: 30px; border-radius: var(--radius-sm);
      border: 1px solid var(--line); background: var(--bg-1); padding-left: 10px;
    }
    .host-field input { flex: 1; height: 100%; border: 0; background: transparent; color: var(--fg-0); outline: none; padding: 0 10px 0 1px; }
    .host-field.covered { border-color: var(--add); }
    .host-field.unverified { border-color: oklch(0.75 0.12 250); }
    .host-field.inuse { border-color: oklch(0.85 0.18 90); }
    .host-field.invalid, .host-field.deep, .host-field.foreign { border-color: var(--del); }
    button.btn.move { border-color: oklch(0.85 0.18 90); color: oklch(0.85 0.18 90); }
    .hint-line { font-size: 12px; line-height: 1.5; min-height: 18px; }
    .hint-line .ok { color: var(--add); }
    .hint-line .info, .tag.pending { color: oklch(0.75 0.12 250); }
    .hint-line .warn { color: oklch(0.85 0.18 90); }
    .tag.pending { background: oklch(0.75 0.12 250 / 0.15); }
    .tag.failing { background: oklch(0.85 0.18 90 / 0.15); color: oklch(0.85 0.18 90); }
    .tag.suspended { background: oklch(0.72 0.18 25 / 0.15); color: var(--del); }
    .tag.active { background: oklch(0.72 0.17 150 / 0.18); color: var(--add); }
    .sr { position: absolute; left: -9999px; }
    select {
      height: 30px; padding: 0 8px; border-radius: var(--radius-sm); border: 1px solid var(--line);
      background: var(--bg-2); color: var(--fg-0); font: inherit; font-size: 12.5px;
    }
    label.radio { display: flex; gap: 6px; align-items: center; font-size: 12.5px; margin: 3px 0; cursor: pointer; }
  `;

  constructor() {
    super();
    this._summary = null;
    this._error = null;
    this._busy = false;
    this._logs = null;
    this._showLogs = false;
    this._env = null;
    this._access = null;
    this._accessText = {};
    this._accessSaved = {};
    this._domains = null;
    this._domainBusy = false;
    this._hostInput = '';
  }

  connectedCallback() {
    super.connectedCallback();
    logHistoryEnabled().then(on => { this._logHistory = on; });
    this._onKeyDown = (e) => { if (e.key === 'Escape') this._close(); };
    document.addEventListener('keydown', this._onKeyDown);
    this._load();
    this._loadEnv();
    this._loadAccess();
    this._loadDomains();
    // While a deploy runs, follow it (the SSE summary covers status, not logs).
    this._poll = setInterval(() => {
      if (this._summary?.deploying != null) {
        this._load();
        if (this._showLogs) this._loadLogs();
      }
    }, 2000);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('keydown', this._onKeyDown);
    clearInterval(this._poll);
  }

  willUpdate(changed) {
    if (changed.has('summary') && this.summary) this._summary = this.summary;
  }

  _close() {
    this.dispatchEvent(new CustomEvent('close'));
  }

  get _base() {
    return `/api/projects/${this.project.id}`;
  }

  async _api(path, { method = 'GET', body } = {}) {
    const res = await fetch(this._base + path, {
      method,
      ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async _load() {
    try {
      this._summary = await this._api('/release');
      this._error = null;
    } catch (err) {
      this._error = err.message;
    }
  }

  async _loadLogs() {
    try { this._logs = await this._api('/release/logs'); } catch (err) { this._error = err.message; }
  }

  async _loadEnv() {
    try { this._env = (await this._api('/release/env')).env; } catch (err) { this._error = err.message; }
  }

  async _loadAccess() {
    try {
      this._access = await this._api('/access');
      this._accessText = Object.fromEntries(Object.entries(this._access).map(([k, a]) => [k, a.allowed.join('\n')]));
    } catch (err) {
      this._error = err.message;
    }
  }

  async _loadDomains() {
    try {
      const res = await fetch('/api/domains?fresh=1');
      const data = await res.json().catch(() => ({}));
      this._domains = res.ok ? data : { enabled: true, error: data.error || `HTTP ${res.status}` };
    } catch (err) {
      this._domains = { enabled: true, error: err.message };
    }
  }

  // Attach a domain to this release (or detach it: release null).
  async _attach(name, release) {
    this._domainBusy = true;
    try {
      const res = await fetch(`/api/domains/${encodeURIComponent(name)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ release }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      this._error = null;
    } catch (err) {
      this._error = err.message;
    }
    await this._loadDomains();
    await this._load();
    this._domainBusy = false;
  }

  async _act(fn) {
    this._busy = true;
    this._error = null;
    try {
      await fn();
      await this._load();
    } catch (err) {
      this._error = err.message;
    } finally {
      this._busy = false;
    }
  }

  _deploy(from) {
    return this._act(async () => {
      await this._api('/release/deploy', { method: 'POST', body: from != null ? { from } : {} });
      this._showLogs = true;
      await this._loadLogs();
    });
  }

  _stop() {
    if (!confirm('Stop the release? Its app goes offline until you start it again.')) return;
    return this._act(() => this._api('/release/stop', { method: 'POST', body: {} }));
  }

  async _saveEnv() {
    await this._act(() => this._api('/release/env', { method: 'PUT', body: { env: this._env } }));
    if (!this._error) this._envSaved = true;
  }

  async _saveAccess(kind, patch) {
    const current = this._access[kind];
    const allowed = (this._accessText[kind] ?? '').split(/[\s,]+/).filter(Boolean);
    const next = { public: current.public, allowed, ...patch };
    try {
      const saved = await this._api(`/access/${kind}`, { method: 'PUT', body: next });
      this._access = { ...this._access, [kind]: saved };
      this._accessText = { ...this._accessText, [kind]: saved.allowed.join('\n') };
      this._accessSaved = { ...this._accessSaved, [kind]: true };
      this._error = null;
    } catch (err) {
      this._error = err.message;
    }
  }

  _when(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  _appUrl(port) {
    return port.url || `http://${window.location.hostname}:${port.hostPort}`;
  }

  _renderStatus() {
    const s = this._summary;
    const deploying = s.deploying != null;
    const live = s.releases.find(r => r.n === s.live);
    const port = s.ports?.find(p => p.url || p.hostPort);
    const state = deploying ? 'deploying' : s.state;
    return html`
      <div class="status">
        <span class="dot ${state}"></span>
        ${deploying ? html`<span>Deploying release ${s.deploying}…</span>`
          : live ? html`<span>Release ${live.n} · ${s.state}</span>`
          : html`<span class="muted">No release running</span>`}
        ${live && port && s.state === 'running' ? html`
          <a class="url" href=${this._appUrl(port)} target="_blank" rel="noopener noreferrer">
            ${this._appUrl(port).replace(/^https?:\/\//, '').replace(/\/$/, '')} ${iconExternal}
          </a>` : ''}
      </div>
      <div class="row">
        <button class="btn primary" ?disabled=${this._busy || deploying || !s.candidate?.commit} @click=${() => this._deploy()}>
          Deploy ${s.candidate?.commit ? html`<span class="sha">${s.candidate.commit.slice(0, 7)}</span>` : ''}
        </button>
        ${s.live != null && !deploying ? html`
          <button class="btn" ?disabled=${this._busy} @click=${() => this._stop()}>Stop</button>` : ''}
        ${s.live == null && !deploying && s.lastDeployed != null ? html`
          <button class="btn" ?disabled=${this._busy} @click=${() => this._deploy(s.lastDeployed)}>Start release ${s.lastDeployed}</button>` : ''}
      </div>
      ${s.candidate?.commit ? html`
        <div class="row muted">Deploys the latest commit: ${s.candidate.subject}</div>` : html`
        <div class="row muted">Nothing to deploy yet: commit your work first.</div>`}
      ${s.candidate?.dirty ? html`<div class="row warn">There are uncommitted changes; they won't be in the release.</div>` : ''}
    `;
  }

  // Add the hostname typed in the Custom domains field (or move it here).
  async _addHostname() {
    const c = classifyHostname(this._hostInput, this._domains?.domains ?? [], this.project.id);
    if (!['covered', 'unverified', 'inuse'].includes(c.kind)) return;
    await this._attach(c.h, this.project.id);
    if (!this._error) this._hostInput = '';
  }

  _renderDomainStatus(x) {
    const verify = x.manageUrl ?? this._domains.manageUrl;
    const zone = zoneOf(x.under ?? x.name);
    const link = (text) => verify ? html`<a class="url" href=${verify} target="_blank" rel="noopener noreferrer">${text} ${iconExternal}</a>` : '';
    if (x.status === 'active') return html`<span class="tag active">Active</span>`;
    if (x.status === 'failing') return html`
      <span class="tag failing">DNS check failing</span> ${link(`Check ${zone}`)}
      ${x.problem ? html`<div class="problem">${x.problem} Still live for now.</div>` : ''}`;
    if (x.status === 'suspended') return html`
      <span class="tag suspended">Suspended</span> ${link(`Fix ${zone}`)}
      ${x.problem ? html`<div class="problem">${x.problem}</div>` : ''}`;
    return html`
      <span class="tag pending">Not verified</span> ${link(`Verify ${zone}`)}
      <div class="problem">Goes live once DNS checks pass.</div>`;
  }

  _renderHostnameHint(c, d) {
    const manage = (text, url = d.manageUrl) => url ? html`<a class="url" href=${url} target="_blank" rel="noopener noreferrer">${text} ${iconExternal}</a>` : text;
    const mono = t => html`<code>${t}</code>`;
    const count = d.limit != null ? `${d.domains.filter(x => !x.under).length} of ${d.limit} domains used` : '';
    switch (c.kind) {
      case 'empty': return html`<span class="muted">Any hostname under one of your domains, like ${mono('shop.example.com')}.</span>`;
      case 'invalid': return html`<span class="err">That isn't a valid hostname.</span>`;
      case 'dup': return html`<span class="muted">Already on this release.</span>`;
      case 'covered': return html`<span class="ok">Covered by ${mono(c.via)}. No DNS changes needed.</span>`;
      case 'unverified': return html`<span class="info">${mono(c.via)} isn't verified yet. You can add it now; it goes live once DNS checks pass. ${manage(`Finish verifying ${zoneOf(c.via)}`, c.domain?.manageUrl ?? d.manageUrl)}</span>`;
      case 'inuse': return html`<span class="warn">Serving ${mono(c.from)} now. Moving it takes it off that release.</span>`;
      case 'deep': return c.via.startsWith('*.')
        ? html`<span class="err">${mono(c.via)} covers one level of subdomain, so ${mono(c.h)} needs its own domain. ${manage('Manage domains')}</span>`
        : html`<span class="err">${mono(c.via)} doesn't cover its subdomains. Add ${mono(c.h)} or ${mono(`*.${c.h.slice(c.h.indexOf('.') + 1)}`)} as a domain. ${manage('Manage domains')}</span>`;
      default: return html`<span class="err">${mono(c.apex)} isn't one of your domains${count ? ` (${count})` : ''}. ${manage('Add it on your account page')}</span>`;
    }
  }

  _renderDomains() {
    const d = this._domains;
    if (!d?.enabled) return '';
    if (d.error) return html`
      <div class="section">Custom domains</div>
      <div class="err">${d.error}</div>`;
    const id = this.project.id;
    const mine = d.domains.filter(x => x.release === id)
      .sort((a, b) => a.name.localeCompare(b.name));
    const c = classifyHostname(this._hostInput, d.domains, id);
    const canAdd = ['covered', 'unverified', 'inuse'].includes(c.kind);
    const used = d.domains.filter(x => !x.under).length;
    return html`
      <div class="domains-head">
        <div class="section">Custom domains</div>
        <span class="muted">${d.limit != null ? `${used} of ${d.limit} domains used · ` : ''}${d.manageUrl ? html`<a class="url" href=${d.manageUrl} target="_blank" rel="noopener noreferrer">Manage domains ${iconExternal}</a>` : ''}</span>
      </div>
      <div class="domains">
        ${mine.length ? html`
          <table>
            <thead><tr><th>Hostname</th><th>Routed via</th><th>Status</th><th><span class="sr">Actions</span></th></tr></thead>
            <tbody>
              ${mine.map(x => html`
                <tr>
                  <td>${x.status === 'active' || x.status === 'failing'
                    ? html`<a class="url sha" href=${`https://${x.name}`} target="_blank" rel="noopener noreferrer">${x.name} ${iconExternal}</a>`
                    : html`<span class="sha">${x.name}</span>`}</td>
                  <td class="sha muted">${x.under ?? x.name}</td>
                  <td>${this._renderDomainStatus(x)}</td>
                  <td class="act"><button class="btn" ?disabled=${this._domainBusy} @click=${() => this._attach(x.name, null)}>Remove</button></td>
                </tr>`)}
            </tbody>
          </table>` : html`<div class="muted none">This release isn't on a custom domain.</div>`}
        <div class="add">
          <label for="hostname">Add a hostname</label>
          <div class="add-row">
            <div class="host-field ${c.kind}">
              <span class="sha muted">https://</span>
              <input id="hostname" class="sha" spellcheck="false" autocapitalize="none" autocomplete="off"
                placeholder=${d.domains.length ? `e.g. ${id}.${zoneOf(d.domains.find(x => !x.under)?.name ?? 'example.com')}` : 'e.g. shop.example.com'}
                .value=${this._hostInput}
                @input=${(e) => { this._hostInput = e.target.value; }}
                @keydown=${(e) => { if (e.key === 'Enter') this._addHostname(); }} />
            </div>
            ${c.kind === 'inuse'
              ? html`<button class="btn move" ?disabled=${this._domainBusy} @click=${() => this._addHostname()}>Move here</button>`
              : html`<button class="btn primary" ?disabled=${this._domainBusy || !canAdd} @click=${() => this._addHostname()}>Add domain</button>`}
          </div>
          <div class="hint-line">${this._renderHostnameHint(c, d)}</div>
        </div>
      </div>
    `;
  }

  _renderHistory() {
    const s = this._summary;
    if (!s.releases.length) return '';
    return html`
      <div class="section">History</div>
      <table>
        ${s.releases.map(r => html`
          <tr>
            <td class="n">${r.n}</td>
            <td><span class="sha">${r.commit.slice(0, 7)}</span></td>
            <td class="subject" title=${r.error || r.subject || ''}>${r.subject || ''}${r.from != null ? html` <span class="muted">(from ${r.from})</span>` : ''}</td>
            <td class="when">${this._when(r.createdAt)}</td>
            <td>
              ${r.n === s.live ? html`<span class="tag live">live</span>`
                : r.status === 'failed' ? html`<span class="tag failed" title=${r.error || ''}>failed</span>`
                : r.status === 'deploying' ? html`<span class="tag">deploying</span>` : ''}
            </td>
            <td class="act">
              ${r.status === 'deployed' && r.n !== s.live ? html`
                <button class="btn" ?disabled=${this._busy || s.deploying != null} @click=${() => this._deploy(r.n)}>
                  ${s.live != null && r.n < s.live ? 'Roll back' : 'Deploy'}
                </button>` : ''}
            </td>
          </tr>`)}
      </table>
    `;
  }

  _renderLogs() {
    return html`
      <div class="section">Logs</div>
      ${this._showLogs ? html`
        <div class="row">
          <button class="btn" @click=${() => this._loadLogs()}>Refresh</button>
          <button class="btn" @click=${() => { this._showLogs = false; }}>Hide</button>
          ${this._logHistory ? html`<button class="btn" @click=${() => { this._logHistoryOpen = true; }}>Search history…</button>` : ''}
        </div>
        ${this._logs ? html`
          <div class="muted" style="margin-top:8px">Last deploy</div>
          <pre>${this._logs.deploy || '(none since Loop started)'}</pre>
          <div class="muted" style="margin-top:8px">App (last 500 lines)</div>
          <pre>${this._logs.app?.length ? this._logs.app.join('\n') : '(not running)'}</pre>
        ` : html`<div class="muted">Loading…</div>`}
      ` : html`
        <div class="row">
          <button class="btn" @click=${() => { this._showLogs = true; this._loadLogs(); }}>Show logs</button>
          ${this._logHistory ? html`<button class="btn" @click=${() => { this._logHistoryOpen = true; }}>Search history…</button>` : ''}
        </div>`}
      ${this._logHistoryOpen ? html`
        <loop-log-history-dialog .project=${this.project} kind="release" @close=${() => { this._logHistoryOpen = false; }}></loop-log-history-dialog>
      ` : ''}
    `;
  }

  _renderEnv() {
    return html`
      <div class="section">Release environment</div>
      <div class="muted">The release's <code>.env</code> (a commit doesn't carry one). Started as a copy of the dev <code>.env</code>; changes apply on the next deploy.</div>
      ${this._env == null ? html`<div class="muted">Loading…</div>` : html`
        <textarea spellcheck="false" .value=${this._env}
          @input=${(e) => { this._env = e.target.value; this._envSaved = false; }}></textarea>
        <div class="row">
          <button class="btn" ?disabled=${this._busy} @click=${() => this._saveEnv()}>Save</button>
          ${this._envSaved ? html`<span class="muted">Saved</span>` : ''}
        </div>`}
    `;
  }

  _renderAccessBlock(kind, title) {
    const a = this._access[kind];
    return html`
      <div>
        <h4>${title}</h4>
        <label class="radio">
          <input type="radio" name="access-${kind}" .checked=${!a.public} @change=${() => this._saveAccess(kind, { public: false })} />
          Private: only these people
        </label>
        <label class="radio">
          <input type="radio" name="access-${kind}" .checked=${a.public} @change=${() => this._saveAccess(kind, { public: true })} />
          Public: anyone with the link
        </label>
        <textarea spellcheck="false" placeholder="email addresses, one per line" ?disabled=${a.public}
          .value=${this._accessText[kind] ?? ''}
          @input=${(e) => { this._accessText = { ...this._accessText, [kind]: e.target.value }; this._accessSaved = { ...this._accessSaved, [kind]: false }; }}></textarea>
        <div class="row">
          <button class="btn" ?disabled=${a.public} @click=${() => this._saveAccess(kind, {})}>Save</button>
          ${this._accessSaved[kind] ? html`<span class="muted">Saved</span>` : ''}
        </div>
      </div>
    `;
  }

  _renderAccess() {
    if (!this._access) return '';
    return html`
      <div class="section">Who can open the app</div>
      <div class="muted">Recorded for the proxy that serves your apps, which asks visitors to sign in. An app reached directly on a host port is not protected by this.</div>
      <div class="access" style="margin-top:10px">
        ${this._renderAccessBlock('release', 'Release')}
        ${this._renderAccessBlock('dev', 'Dev stack (Run)')}
      </div>
    `;
  }

  render() {
    return html`
      <div class="overlay" @click=${(e) => e.target === e.currentTarget && this._close()}>
        <div class="box" role="dialog" aria-label="Releases">
          <div class="head">
            <span class="title">Releases — ${this.project?.name}</span>
            <button class="icon-btn" title="Reload" @click=${() => { this._load(); this._loadDomains(); if (this._showLogs) this._loadLogs(); }}>${iconRefresh}</button>
            <button class="icon-btn" title="Close" @click=${() => this._close()}>${iconClose}</button>
          </div>
          <div class="hint">A release runs your compose stack from a commit, apart from Run/Stop: the agent's changes and restarts don't touch it, and it has its own data volumes.</div>
          <div class="body">
            ${this._error ? html`<div class="err">${this._error}</div>` : ''}
            ${this._summary ? html`
              <div class="section">Status</div>
              ${this._renderStatus()}
              ${this._renderDomains()}
              ${this._renderHistory()}
              ${this._renderLogs()}
              ${this._renderEnv()}
              ${this._renderAccess()}
            ` : html`<div class="muted">Loading…</div>`}
          </div>
        </div>
      </div>
    `;
  }
}

customElements.define('loop-release-dialog', LoopReleaseDialog);
