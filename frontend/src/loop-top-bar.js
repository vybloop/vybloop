import { LitElement, html, css } from 'lit';
import { offered, agentId, versionList } from './agents.js';
import { iconMenu } from './icons.js';
import './loop-volumes-dialog.js';
import './loop-sandbox-dialog.js';
import './loop-settings-dialog.js';
import './loop-running-dialog.js';

// The account menu (avatar): who is signed in (GET /api/session: the login
// token's name and email; with no login check, the Git identity), GitHub
// (accounts, connect / install links), Settings… (loop-settings-dialog),
// What's running… (loop-running-dialog), the
// account page and Sign out when Loop is configured with them. The ☰ menu
// (home and new-project screens) holds what applies to every project: the
// default agent CLI, sandboxes, tools, volumes. A project page has no ☰: its
// own are on the Setup page (loop-setup-page.js), and the `actions` slot
// holds dev's and the release's controls.
class LoopTopBar extends LitElement {
  static properties = {
    noMenu: { type: Boolean }, // without the ☰ menu
    homeLink: { type: Boolean }, // the logo goes to the project list (always, in a project)
    // The project (or workstream) the page is showing, when there is one.
    project: { attribute: false },
    _configOpen: { state: true },
    _config: { state: true },
    _github: { state: true },
    _session: { state: true },
    _settingsOpen: { state: true },
    _settingsSection: { state: true },
    _menuOpen: { state: true },
    _sandboxBusy: { state: true },
    _volumesOpen: { state: true },
    _runningOpen: { state: true },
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
      min-width: 0;
    }
    .logo-area {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    a.logo-area { text-decoration: none; border-radius: var(--radius); }
    a.logo-area:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    /* In a project the logo is as wide as the buttons of the rail below it
       (.rail in loop-project-screen.js) and lines up with them; the name
       lines up with the sidebar's contents. */
    .in-project { padding-left: 6px; }
    .in-project .left { gap: 19px; }
    .in-project .logo-area { flex: none; width: 72px; height: 40px; justify-content: center; transition: background 0.12s; }
    .in-project .logo-area:hover { background: var(--bg-2); }
    .in-project .logo-area:focus-visible { outline-offset: -2px; }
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
      min-width: 0;
      font-size: 13px;
      color: var(--fg-2);
    }
    .right {
      flex: none;
      margin-left: 12px;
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
    .agent { display: flex; justify-content: space-between; padding: 6px 10px; }
    .agent[aria-checked="true"] { color: var(--accent); font-weight: 600; }
    .agent[aria-checked="true"]::after { content: '✓'; }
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
    this._runningOpen = false;
    this._sandboxToolsOpen = false;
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

  // The CLI new projects start on.
  get _agentCli() {
    return agentId(this._config.agentCli);
  }

  _setAgentCli(cli) {
    if (cli !== this._agentCli) this._patchConfig({ agentCli: cli });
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
      const res = await fetch(`/api/sandbox/${action}`, { method: 'POST' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      const body = await res.json().catch(() => ({}));
      this._menuOpen = false;
      const v = body.versions;
      if (v) {
        alert(`Agent CLIs updated: ${versionList(v, this._config)}`);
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

  // A plain click stays in the app; the browser handles the rest (new tab…).
  _goHome(e) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    this.dispatchEvent(new CustomEvent('navigate-home', { bubbles: true, composed: true }));
  }

  // In a project, its name takes the place of "loop".
  _renderLogo() {
    return html`
      <svg width="26" height="20" viewBox="0 0 26 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <path d="M13 10C13 7.5 11 4 7.5 4C4 4 2 6.5 2 9.5C2 13.5 5 16 8 16C11 16 13 13.5 13 10Z" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
        <path d="M13 10C13 7.5 15 4 18.5 4C22 4 24 6.5 24 9.5C24 13.5 21 16 18 16C15 16 13 13.5 13 10Z" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      </svg>
      ${this.project ? '' : html`<span class="logo-text">loop</span>`}
    `;
  }

  render() {
    return html`
      <div class="topbar ${this.project ? 'in-project' : ''}">
        <div class="left">
          ${this.project || this.homeLink ? html`
            <a class="logo-area" href="/" title="All projects" aria-label="All projects" @click=${this._goHome}>${this._renderLogo()}</a>
          ` : html`<div class="logo-area">${this._renderLogo()}</div>`}
          <div class="breadcrumb">
            <slot name="breadcrumb"></slot>
          </div>
        </div>
        <div class="right">
          <slot name="actions"></slot>
          ${this.project || this.noMenu ? '' : html`<div class="menu-wrap">
            <button class="icon-btn" title="Menu" @click=${this._toggleMenu}>${iconMenu}</button>
            ${this._menuOpen ? html`
              <div class="config-popup menu-popup">
                <div class="menu-section">
                  <div class="menu-label">Agent CLI</div>
                  <div role="radiogroup" aria-label="Agent CLI">
                    ${offered(this._config).map(a => html`
                      <button
                        class="menu-item agent" role="radio" aria-checked=${a.id === this._agentCli ? 'true' : 'false'}
                        @click=${() => this._setAgentCli(a.id)}
                      >${a.label}</button>
                    `)}
                  </div>
                  <div class="config-hint">The CLI new projects start on.</div>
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
                  : 'Restart all sandboxes'}</button>
                <hr class="config-divider menu-divider" />
                <button
                  class="menu-item"
                  @click=${() => { this._menuOpen = false; this._sandboxToolsOpen = true; }}
                >Sandbox tools…</button>
                <button
                  class="menu-item"
                  @click=${() => { this._menuOpen = false; this._volumesOpen = true; }}
                >Manage volumes…</button>
              </div>
            ` : ''}
          </div>`}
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
                <button class="menu-item" @click=${() => { this._configOpen = false; this._runningOpen = true; }}>What's running…</button>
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
          @close=${() => { this._sandboxToolsOpen = false; }}
        ></loop-sandbox-dialog>
      ` : ''}
      ${this._runningOpen ? html`<loop-running-dialog @close=${() => { this._runningOpen = false; }}></loop-running-dialog>` : ''}
      ${this._volumesOpen ? html`
        <loop-volumes-dialog
          @close=${() => { this._volumesOpen = false; }}
        ></loop-volumes-dialog>
      ` : ''}
    `;
  }
}

customElements.define('loop-top-bar', LoopTopBar);
