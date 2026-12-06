import { LitElement, html, css } from 'lit';
import { iconMenu } from './icons.js';
import './loop-volumes-dialog.js';
import './loop-stack-dialog.js';
import './loop-resources-dialog.js';
import './loop-log-history-dialog.js';
import './loop-sandbox-dialog.js';
import './loop-settings-dialog.js';

// The account menu (avatar): who is signed in (GET /api/session: the login
// token's name and email; with no login check, the Git identity), GitHub
// (accounts, connect / install links), Settings… (loop-settings-dialog), the
// account page and Sign out when Loop is configured with them. The ☰ menu
// holds the workspace's actions (agent CLI, sandboxes, tools).
class LoopTopBar extends LitElement {
  static properties = {
    // The project (or workstream) the page is showing, when there is one. Its
    // `agentCli` is what the Agent CLI switch reads and writes; with no project
    // (home / new-project screens) the switch edits the global default instead.
    project: { attribute: false },
    _configOpen: { state: true },
    _pendingCli: { state: true },
    _config: { state: true },
    _github: { state: true },
    _session: { state: true },
    _settingsOpen: { state: true },
    _settingsSection: { state: true },
    _menuOpen: { state: true },
    _sandboxBusy: { state: true },
    _volumesOpen: { state: true },
    _resourcesOpen: { state: true },
    _logHistoryOpen: { state: true },
    _stackOpen: { state: true },
    _sandboxToolsOpen: { state: true },
  };

  static styles = css`
    :host {
      display: block;
      flex-shrink: 0;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 52px;
      padding: 0 20px;
      background: var(--bg-1);
      border-bottom: 1px solid var(--line-soft);
      flex-shrink: 0;
    }
    .left {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .logo-area {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .logo-svg {
      display: flex;
      align-items: center;
    }
    .logo-text {
      font-size: 17px;
      font-weight: 600;
      color: var(--fg-0);
      letter-spacing: -0.02em;
    }
    .breadcrumb {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      color: var(--fg-2);
    }
    .right {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .icon-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 32px;
      height: 32px;
      border-radius: var(--radius-sm);
      border: none;
      background: transparent;
      color: var(--fg-2);
      cursor: pointer;
      transition: background 0.12s, color 0.12s;
    }
    .icon-btn:hover {
      background: var(--bg-3);
      color: var(--fg-0);
    }
    .avatar-wrap {
      position: relative;
    }
    .menu-wrap {
      position: relative;
    }
    .menu-popup {
      padding: 6px;
      min-width: 210px;
    }
    .menu-section {
      padding: 4px 10px 8px;
    }
    .menu-label {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--fg-3);
      margin-bottom: 8px;
    }
    .menu-section .config-hint {
      margin-top: 6px;
    }
    .menu-divider {
      margin: 2px 0 6px;
    }
    .menu-item {
      display: block;
      width: 100%;
      text-align: left;
      padding: 8px 10px;
      border: none;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--fg-1);
      font-family: var(--font-sans);
      font-size: 13px;
      cursor: pointer;
      transition: background 0.1s, color 0.1s;
    }
    .menu-item:hover:not(:disabled) {
      background: var(--bg-3);
      color: var(--fg-0);
    }
    .menu-item:disabled {
      opacity: 0.5;
      cursor: default;
    }
    .avatar {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      background: var(--accent-soft);
      color: var(--accent);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      border: 1.5px solid var(--accent);
      user-select: none;
    }
    .config-popup {
      position: absolute;
      top: calc(100% + 8px);
      right: 0;
      background: var(--bg-1);
      border: 1px solid var(--line);
      border-radius: var(--radius);
      padding: 14px;
      min-width: 220px;
      box-shadow: 0 4px 20px rgba(0, 0, 0, 0.25);
      z-index: 100;
    }
    .config-hint {
      font-size: 11px;
      color: var(--fg-3);
      line-height: 1.4;
    }
    .config-divider {
      border: none;
      border-top: 1px solid var(--line-soft);
      margin: 12px 0;
    }
    .segmented {
      display: flex;
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      overflow: hidden;
    }
    .seg-btn {
      flex: 1;
      padding: 5px 10px;
      font-size: 12px;
      font-family: var(--font-sans);
      border: none;
      background: transparent;
      color: var(--fg-2);
      cursor: pointer;
      transition: background 0.1s, color 0.1s;
    }
    .seg-btn + .seg-btn {
      border-left: 1px solid var(--line-soft);
    }
    .seg-btn.active {
      background: var(--accent);
      color: var(--accent-fg);
    }
    .seg-btn:not(.active):hover {
      background: var(--bg-3);
      color: var(--fg-0);
    }
    .account-head {
      padding: 6px 10px 10px;
      min-width: 0;
    }
    .account-name {
      font-size: 13px;
      font-weight: 600;
      color: var(--fg-0);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .account-email {
      font-size: 12px;
      color: var(--fg-2);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    a.menu-item { text-decoration: none; box-sizing: border-box; }
    .gh-status {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .gh-status-value {
      color: var(--fg-2);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .gh-status-value.off { color: var(--accent); }
  `;

  constructor() {
    super();
    this._configOpen = false;
    this._config = { terminalMode: 'direct', agentCli: 'claude', gitName: '', gitEmail: '', portRange: '22000-23000', timezone: '', hostPorts: true };
    this._session = { user: null, signOutUrl: null, accountUrl: null };
    this._settingsOpen = false;
    this._github = { mode: 'none', installations: [], pat: { configured: false, fromEnv: false } };
    this._menuOpen = false;
    this._sandboxBusy = '';
    this._volumesOpen = false;
    this._resourcesOpen = false;
    this._logHistoryOpen = false;
    this._stackOpen = false;
    this._sandboxToolsOpen = false;
    // Optimistic per-project pick, so the switch flips immediately instead of
    // waiting for the parent screen to refetch the project.
    this._pendingCli = null;
    this._loadConfig();
  }

  connectedCallback() {
    super.connectedCallback();
    this._outsideClick = (e) => {
      if ((this._configOpen || this._menuOpen) && !e.composedPath().includes(this)) {
        this._configOpen = false;
        this._menuOpen = false;
      }
    };
    document.addEventListener('click', this._outsideClick);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('click', this._outsideClick);
  }

  async _loadConfig() {
    try {
      const [configRes, githubRes, sessionRes] = await Promise.all([
        fetch('/api/config'),
        fetch('/api/config/github'),
        fetch('/api/session'),
      ]);
      if (configRes.ok) this._config = await configRes.json();
      if (githubRes.ok) this._github = await githubRes.json();
      if (sessionRes.ok) this._session = await sessionRes.json();
    } catch {}
  }

  async _patchConfig(updates) {
    try {
      const res = await fetch('/api/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      if (res.ok) this._config = await res.json();
    } catch {}
  }

  // Which CLI the agent terminal runs — for this project when the page has one,
  // otherwise the default new projects start on.
  get _agentCli() {
    const value = this.project
      ? (this._pendingCli?.id === this.project.id ? this._pendingCli.cli : this.project.agentCli)
      : this._config.agentCli;
    return value === 'codex' ? 'codex' : 'claude';
  }

  // With a project in view, only that project's agent session is restarted —
  // other projects and workstreams keep running the CLI they started with. The
  // pick also becomes the default for projects that have not chosen one.
  async _setAgentCli(cli) {
    if (cli === this._agentCli) return;
    if (!this.project) return this._patchConfig({ agentCli: cli });

    const id = this.project.id;
    this._pendingCli = { id, cli };
    try {
      const res = await fetch(`/api/projects/${id}/agent-cli`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentCli: cli }),
      });
      if (!res.ok) throw new Error('failed');
      this._config = { ...this._config, agentCli: cli };
      this.dispatchEvent(new CustomEvent('agent-cli-changed', {
        detail: { id, agentCli: cli }, bubbles: true, composed: true,
      }));
    } catch {
      this._pendingCli = null;
    }
  }

  _togglePopup(e) {
    e.stopPropagation();
    this._configOpen = !this._configOpen;
    // GitHub may have been connected in another tab since.
    if (this._configOpen) this._refreshGithub();
  }

  async _refreshGithub() {
    try {
      const res = await fetch('/api/config/github');
      if (res.ok) this._github = await res.json();
    } catch {}
  }

  _toggleMenu(e) {
    e.stopPropagation();
    this._menuOpen = !this._menuOpen;
  }

  async _sandboxAction(action) {
    if (this._sandboxBusy) return;
    this._sandboxBusy = action;
    try {
      // With a project in view, restart only its sandbox (e.g. to rebuild an
      // edited .loop/sandbox.Dockerfile); elsewhere, every sandbox.
      const url = action === 'restart' && this.project
        ? `/api/projects/${this.project.id}/sandbox/restart`
        : `/api/sandbox/${action}`;
      const res = await fetch(url, { method: 'POST' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      const body = await res.json().catch(() => ({}));
      this._menuOpen = false;
      const v = body.versions;
      if (v) {
        alert(`Agent CLIs updated — Claude Code ${v.claude ?? '?'}, Codex ${v.codex ?? '?'}`);
      }
    } catch (err) {
      alert(`${action === 'update-agents' ? 'Agent CLI update' : 'Sandbox restart'} failed: ${err.message}`);
    } finally {
      this._sandboxBusy = '';
    }
  }

  // Who the menu says is signed in: the login token's name and email, or
  // without a login check the Git identity.
  get _who() {
    const u = this._session.user;
    if (u && (u.name || u.email)) return { name: u.name || u.email, email: u.name ? u.email : null };
    const name = (this._config.gitName || '').trim();
    const email = (this._config.gitEmail || '').trim();
    return name || email ? { name: name || email, email: name ? email : null } : null;
  }

  get _initial() {
    const w = this._who;
    return w ? w.name.trim()[0].toUpperCase() : '?';
  }

  // Settings, from elsewhere on the page (e.g. the new-project screen's
  // "Connect GitHub"), at a section.
  openSettings(section = null) {
    this._openSettings(section);
  }

  // `section`: scroll the dialog to it (e.g. 'github').
  _openSettings(section = null) {
    this._configOpen = false;
    this._settingsSection = typeof section === 'string' ? section : null;
    this._settingsOpen = true;
  }

  // One line: which GitHub accounts this Loop can use, or that it can't
  // yet. Opens Settings at its GitHub section, where they're managed.
  _renderGithub() {
    const gh = this._github;
    const accounts = gh.mode === 'app' ? (gh.installations || []).map(i => i.account).filter(Boolean) : [];
    const status = gh.mode === 'app'
      ? (accounts.length ? `@${accounts[0]}${accounts.length > 1 ? ` +${accounts.length - 1}` : ''}` : 'Not connected')
      : (gh.pat?.configured ? 'Token' : 'Not connected');
    return html`
      <button class="menu-item gh-status" @click=${() => this._openSettings('github')}>
        <span>GitHub</span>
        <span class="gh-status-value ${status === 'Not connected' ? 'off' : ''}">${status}</span>
      </button>
    `;
  }

  render() {
    return html`
      <div class="topbar">
        <div class="left">
          <div class="logo-area">
            <div class="logo-svg">
              <svg width="26" height="20" viewBox="0 0 26 20" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M13 10C13 7.5 11 4 7.5 4C4 4 2 6.5 2 9.5C2 13.5 5 16 8 16C11 16 13 13.5 13 10Z" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
                <path d="M13 10C13 7.5 15 4 18.5 4C22 4 24 6.5 24 9.5C24 13.5 21 16 18 16C15 16 13 13.5 13 10Z" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
              </svg>
            </div>
            <span class="logo-text">loop</span>
          </div>
          <div class="breadcrumb">
            <slot name="breadcrumb"></slot>
          </div>
        </div>
        <div class="right">
          <div class="menu-wrap">
            <button class="icon-btn" title="Menu" @click=${this._toggleMenu}>${iconMenu}</button>
            ${this._menuOpen ? html`
              <div class="config-popup menu-popup">
                <div class="menu-section">
                  <div class="menu-label">Agent CLI</div>
                  <div class="segmented">
                    <button
                      class="seg-btn ${this._agentCli === 'claude' ? 'active' : ''}"
                      @click=${() => this._setAgentCli('claude')}
                    >Claude Code</button>
                    <button
                      class="seg-btn ${this._agentCli === 'codex' ? 'active' : ''}"
                      @click=${() => this._setAgentCli('codex')}
                    >Codex</button>
                  </div>
                  <div class="config-hint">${this.project
                    ? 'Applies to this workstream — its agent terminal restarts, others keep running their own CLI.'
                    : 'The CLI new projects start on.'}</div>
                </div>
                <hr class="config-divider menu-divider" />
                <button
                  class="menu-item"
                  ?disabled=${!!this._sandboxBusy}
                  @click=${() => this._sandboxAction('update-agents')}
                >${this._sandboxBusy === 'update-agents' ? 'Updating agent CLIs…' : 'Update agent CLIs'}</button>
                <button
                  class="menu-item"
                  ?disabled=${!!this._sandboxBusy}
                  @click=${() => this._sandboxAction('restart')}
                >${this._sandboxBusy === 'restart'
                  ? 'Restarting sandbox…'
                  : this.project ? 'Restart this sandbox' : 'Restart all sandboxes'}</button>
                <hr class="config-divider menu-divider" />
                <button
                  class="menu-item"
                  @click=${() => { this._menuOpen = false; this._sandboxToolsOpen = true; }}
                >Sandbox tools…</button>
                <button
                  class="menu-item"
                  @click=${() => { this._menuOpen = false; this._volumesOpen = true; }}
                >Manage volumes…</button>
                ${this.project && this._config.resourceHistory ? html`
                  <button
                    class="menu-item"
                    @click=${() => { this._menuOpen = false; this._resourcesOpen = true; }}
                  >Resources…</button>
                ` : ''}
                ${this.project && this._config.logHistory ? html`
                  <button
                    class="menu-item"
                    @click=${() => { this._menuOpen = false; this._logHistoryOpen = true; }}
                  >Log history…</button>
                ` : ''}
                ${this.project?.hasCompose ? html`
                  <button
                    class="menu-item"
                    @click=${() => { this._menuOpen = false; this._stackOpen = true; }}
                  >Stack manifest…</button>
                ` : ''}
              </div>
            ` : ''}
          </div>
          <div class="avatar-wrap">
            <div class="avatar" title="Account" @click=${this._togglePopup}>
              ${this._initial}
            </div>
            ${this._configOpen ? html`
              <div class="config-popup menu-popup account-popup">
                ${this._who ? html`
                  <div class="account-head">
                    <div class="account-name">${this._who.name}</div>
                    ${this._who.email ? html`<div class="account-email">${this._who.email}</div>` : ''}
                  </div>
                  <hr class="config-divider menu-divider" />
                ` : ''}
                ${this._renderGithub()}
                <button class="menu-item" @click=${() => this._openSettings()}>Settings…</button>
                ${this._session.accountUrl ? html`
                  <a class="menu-item" href=${this._session.accountUrl}>Account</a>
                ` : ''}
                ${this._session.signOutUrl ? html`
                  <a class="menu-item" href=${this._session.signOutUrl}>Sign out</a>
                ` : ''}
              </div>
            ` : ''}
          </div>
        </div>
      </div>
      ${this._settingsOpen ? html`
        <loop-settings-dialog
          .config=${this._config}
          .github=${this._github}
          .section=${this._settingsSection}
          @config-changed=${(e) => { this._config = e.detail; }}
          @github-changed=${(e) => { this._github = e.detail; }}
          @close=${() => { this._settingsOpen = false; }}
        ></loop-settings-dialog>
      ` : ''}
      ${this._sandboxToolsOpen ? html`
        <loop-sandbox-dialog
          .projectId=${this.project?.id ?? null}
          @close=${() => { this._sandboxToolsOpen = false; }}
        ></loop-sandbox-dialog>
      ` : ''}
      ${this._volumesOpen ? html`
        <loop-volumes-dialog
          .projectId=${this.project?.id ?? null}
          @close=${() => { this._volumesOpen = false; }}
        ></loop-volumes-dialog>
      ` : ''}
      ${this._resourcesOpen && this.project ? html`
        <loop-resources-dialog
          .project=${this.project}
          @close=${() => { this._resourcesOpen = false; }}
        ></loop-resources-dialog>
      ` : ''}
      ${this._logHistoryOpen && this.project ? html`
        <loop-log-history-dialog
          .project=${this.project}
          @close=${() => { this._logHistoryOpen = false; }}
        ></loop-log-history-dialog>
      ` : ''}
      ${this._stackOpen && this.project ? html`
        <loop-stack-dialog
          .project=${this.project}
          @close=${() => { this._stackOpen = false; }}
        ></loop-stack-dialog>
      ` : ''}
    `;
  }
}

customElements.define('loop-top-bar', LoopTopBar);
