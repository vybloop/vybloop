import { LitElement, html, css } from 'lit';
import { iconMenu } from './icons.js';
import './loop-volumes-dialog.js';
import './loop-stack-dialog.js';
import './loop-sandbox-dialog.js';

const DEFAULT_TIMEZONE = 'America/Los_Angeles';

// Full IANA list where the browser exposes it; otherwise a small common set so
// the picker is still usable. The saved value is always included (below) so a
// zone configured elsewhere never silently disappears from the dropdown.
const FALLBACK_TIMEZONES = [
  'America/Los_Angeles', 'America/Denver', 'America/Chicago', 'America/New_York',
  'America/Sao_Paulo', 'Europe/London', 'Europe/Berlin', 'Europe/Moscow',
  'Asia/Dubai', 'Asia/Kolkata', 'Asia/Shanghai', 'Asia/Tokyo',
  'Australia/Sydney', 'Pacific/Auckland', 'UTC',
];

// Minutes east of UTC for `zone` right now (so the label reflects DST).
function zoneOffsetMinutes(zone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
      .formatToParts(new Date());
    const name = parts.find(p => p.type === 'timeZoneName')?.value ?? '';
    const m = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(name);
    if (!m) return 0; // plain "GMT" (UTC), or an unexpected format
    const sign = m[1] === '-' ? -1 : 1;
    return sign * (Number(m[2]) * 60 + Number(m[3] || 0));
  } catch {
    return 0;
  }
}

function formatOffset(minutes) {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `GMT${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, '0')}`;
}

// "Europe/Rome" -> "Rome"; "America/Indiana/Knox" -> "Knox, Indiana".
function zoneCity(zone) {
  const segments = zone.split('/').map(s => s.replace(/_/g, ' '));
  if (segments.length === 1) return segments[0];
  return segments.slice(1).reverse().join(', ');
}

let cachedOptions = null;

// [{ zone, label }] sorted west-to-east, e.g. "(GMT+1:00) Rome".
function timezoneOptions(current) {
  if (!cachedOptions) {
    let zones;
    try {
      zones = Intl.supportedValuesOf('timeZone');
    } catch {
      zones = FALLBACK_TIMEZONES;
    }
    cachedOptions = zones
      .map(zone => ({ zone, offset: zoneOffsetMinutes(zone) }))
      .sort((a, b) => a.offset - b.offset || zoneCity(a.zone).localeCompare(zoneCity(b.zone)))
      .map(({ zone, offset }) => ({ zone, label: `(${formatOffset(offset)}) ${zoneCity(zone)}` }));
  }
  // A zone configured elsewhere must never silently disappear from the picker.
  if (current && !cachedOptions.some(o => o.zone === current)) {
    const offset = zoneOffsetMinutes(current);
    return [{ zone: current, label: `(${formatOffset(offset)}) ${zoneCity(current)}` }, ...cachedOptions];
  }
  return cachedOptions;
}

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
    _menuOpen: { state: true },
    _sandboxBusy: { state: true },
    _volumesOpen: { state: true },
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
    .popup-title {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--fg-3);
      margin-bottom: 12px;
    }
    .config-row {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .config-row + .config-row {
      margin-top: 12px;
    }
    .config-label {
      font-size: 12px;
      font-weight: 500;
      color: var(--fg-1);
    }
    .config-input {
      width: 100%;
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      color: var(--fg-0);
      font-family: var(--font-sans);
      font-size: 12px;
      padding: 5px 8px;
      outline: none;
      box-sizing: border-box;
      transition: border-color 0.12s;
    }
    select.config-input {
      cursor: pointer;
      appearance: none;
      padding-right: 22px;
      background-image: linear-gradient(45deg, transparent 50%, var(--fg-3) 50%),
                        linear-gradient(135deg, var(--fg-3) 50%, transparent 50%);
      background-position: calc(100% - 13px) 50%, calc(100% - 8px) 50%;
      background-size: 5px 5px, 5px 5px;
      background-repeat: no-repeat;
    }
    .config-input:focus { border-color: var(--accent); }
    .config-input::placeholder { color: var(--fg-3); }
    .config-input:disabled {
      opacity: 0.5;
      cursor: not-allowed;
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
    .gh-account {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      color: var(--fg-1);
      padding: 4px 0;
    }
    .gh-account + .gh-account { border-top: 1px solid var(--line-soft); }
    .gh-link {
      display: inline-block;
      font-size: 12px;
      color: var(--accent);
      text-decoration: none;
    }
    .gh-link:hover { text-decoration: underline; }
    .gh-link.button {
      margin-top: 4px;
      padding: 5px 10px;
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      color: var(--fg-0);
      text-align: center;
    }
    .gh-link.button:hover { background: var(--bg-3); text-decoration: none; }
  `;

  constructor() {
    super();
    this._configOpen = false;
    this._config = { terminalMode: 'direct', agentCli: 'claude', gitName: '', gitEmail: '', portRange: '22000-23000', timezone: DEFAULT_TIMEZONE };
    this._github = { mode: 'none', installations: [], pat: { configured: false, fromEnv: false } };
    this._menuOpen = false;
    this._sandboxBusy = '';
    this._volumesOpen = false;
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
      const [configRes, githubRes] = await Promise.all([
        fetch('/api/config'),
        fetch('/api/config/github'),
      ]);
      if (configRes.ok) this._config = await configRes.json();
      if (githubRes.ok) this._github = await githubRes.json();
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

  async _setTerminalMode(mode) {
    return this._patchConfig({ terminalMode: mode });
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

  _onNameBlur(e) {
    const val = e.target.value.trim();
    if (val !== this._config.gitName) this._patchConfig({ gitName: val });
  }

  _onEmailBlur(e) {
    const val = e.target.value.trim();
    if (val !== this._config.gitEmail) this._patchConfig({ gitEmail: val });
  }

  _onTimezoneChange(e) {
    const val = e.target.value;
    if (val !== this._config.timezone) this._patchConfig({ timezone: val });
  }

  _onPortRangeBlur(e) {
    const val = e.target.value.trim();
    if (val !== this._config.portRange) this._patchConfig({ portRange: val });
  }

  async _onPatBlur(e) {
    const val = e.target.value;
    if (!val) return;
    try {
      const res = await fetch('/api/config/github/pat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pat: val }),
      });
      if (res.ok) {
        this._github = await res.json();
        e.target.value = '';
      }
    } catch {}
  }

  _togglePopup(e) {
    e.stopPropagation();
    this._configOpen = !this._configOpen;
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

  _renderGithub() {
    const gh = this._github;
    if (gh.mode === 'app') {
      return html`
        <div class="config-row">
          <div class="config-label">GitHub App — ${gh.slug}</div>
          ${gh.error ? html`<div class="config-hint">Could not reach GitHub: ${gh.error}</div>` : ''}
          ${gh.installations?.length ? gh.installations.map(inst => html`
            <div class="gh-account">
              <span>${inst.account}</span>
              <a class="gh-link" href=${inst.manageUrl} target="_blank" rel="noopener">Manage repos</a>
            </div>
          `) : html`<div class="config-hint">Not installed on any account yet.</div>`}
          <a class="gh-link button" href=${gh.installUrl} target="_blank" rel="noopener">
            ${gh.installations?.length ? 'Add / configure repositories' : 'Install on GitHub'}
          </a>
        </div>
      `;
    }
    // PAT / none mode
    const fromEnv = gh.pat?.fromEnv;
    const configured = gh.pat?.configured;
    return html`
      <div class="config-row">
        <div class="config-label">GitHub PAT</div>
        <input
          class="config-input"
          type="password"
          ?disabled=${fromEnv}
          placeholder=${fromEnv ? 'Set via environment variable' : configured ? 'Set — enter new value to replace' : 'ghp_…'}
          @blur=${this._onPatBlur}
          @keydown=${e => e.key === 'Enter' && e.target.blur()}
        />
        ${fromEnv ? html`
          <div class="config-hint">Token is provided by the <code>GITHUB_TOKEN</code> environment variable.</div>
        ` : html`
          <div class="config-hint">Configure a GitHub App (<code>GITHUB_APP_ID</code> + private key) to grant repo access by installing the app instead.</div>
        `}
      </div>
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
            <div class="avatar" @click=${this._togglePopup}>
              ${this._config.gitName ? this._config.gitName.trim()[0].toUpperCase() : '?'}
            </div>
            ${this._configOpen ? html`
              <div class="config-popup">
                <div class="popup-title">Settings</div>
                <div class="config-row">
                  <div class="config-label">Name</div>
                  <input
                    class="config-input"
                    type="text"
                    placeholder="Your name"
                    .value=${this._config.gitName || ''}
                    @blur=${this._onNameBlur}
                    @keydown=${e => e.key === 'Enter' && e.target.blur()}
                  />
                </div>
                <div class="config-row">
                  <div class="config-label">Email</div>
                  <input
                    class="config-input"
                    type="email"
                    placeholder="you@example.com"
                    .value=${this._config.gitEmail || ''}
                    @blur=${this._onEmailBlur}
                    @keydown=${e => e.key === 'Enter' && e.target.blur()}
                  />
                </div>
                <hr class="config-divider" />
                <div class="config-row">
                  <div class="config-label">Terminal mode</div>
                  <div class="segmented">
                    <button
                      class="seg-btn ${this._config.terminalMode === 'tmux' ? 'active' : ''}"
                      @click=${() => this._setTerminalMode('tmux')}
                    >tmux</button>
                    <button
                      class="seg-btn ${this._config.terminalMode === 'direct' ? 'active' : ''}"
                      @click=${() => this._setTerminalMode('direct')}
                    >direct</button>
                  </div>
                </div>
                <hr class="config-divider" />
                <div class="config-row">
                  <div class="config-label">Timezone</div>
                  <select
                    class="config-input"
                    .value=${this._config.timezone || DEFAULT_TIMEZONE}
                    @change=${this._onTimezoneChange}
                  >
                    ${timezoneOptions(this._config.timezone).map(tz => html`
                      <option value=${tz.zone} ?selected=${tz.zone === (this._config.timezone || DEFAULT_TIMEZONE)}>${tz.label}</option>
                    `)}
                  </select>
                  <div class="config-hint">Used by agents in the sandbox. Applies to new sessions.</div>
                </div>
                <hr class="config-divider" />
                <div class="config-row">
                  <div class="config-label">Port range</div>
                  <input
                    class="config-input"
                    type="text"
                    placeholder="22000-23000"
                    .value=${this._config.portRange || ''}
                    @blur=${this._onPortRangeBlur}
                    @keydown=${e => e.key === 'Enter' && e.target.blur()}
                  />
                </div>
                <hr class="config-divider" />
                ${this._renderGithub()}
              </div>
            ` : ''}
          </div>
        </div>
      </div>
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
