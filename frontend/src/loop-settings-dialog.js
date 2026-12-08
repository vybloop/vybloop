import { LitElement, html, css } from 'lit';
import { iconClose } from './icons.js';

// "Settings" dialog, opened from the account menu: the Git identity commits
// are made with, the terminal mode, the agents' timezone, the port range
// (only when published ports are bound on the node: `hostPorts` in
// /api/config) and GitHub: with an App (or a broker), the accounts this
// Loop can use, each with a link to adjust its access on GitHub, and one
// button to connect or add an account; without one, a token. Each field
// saves on blur/change; the dialog sends `config-changed` with the new
// config. `section` scrolls to a section when it opens (e.g. 'github').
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

class LoopSettingsDialog extends LitElement {
  static properties = {
    config: { attribute: false },
    github: { attribute: false },
    section: { attribute: false },
    _error: { state: true },
  };

  static styles = css`
    .overlay {
      position: fixed;
      inset: 0;
      background: oklch(0 0 0 / 0.55);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 200;
    }
    .box {
      background: var(--bg-1);
      border: 1px solid var(--line);
      border-radius: var(--radius);
      width: 460px;
      max-width: calc(100vw - 32px);
      max-height: calc(100vh - 64px);
      max-height: calc(100dvh - 64px);
      display: flex;
      flex-direction: column;
      box-shadow: 0 8px 32px oklch(0 0 0 / 0.4);
    }
    .head {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 16px 16px 8px 20px;
      border-bottom: 1px solid var(--line-soft);
    }
    .title {
      flex: 1;
      font-size: 14px;
      font-weight: 600;
      color: var(--fg-0);
    }
    .icon-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border-radius: var(--radius-sm);
      border: none;
      background: transparent;
      color: var(--fg-2);
      cursor: pointer;
    }
    .icon-btn:hover { background: var(--bg-3); color: var(--fg-0); }
    .body {
      overflow-y: auto;
      padding: 8px 20px 20px;
    }
    .section { padding-top: 14px; }
    .section + .section { margin-top: 14px; border-top: 1px solid var(--line-soft); }
    .section-name {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--fg-3);
      margin-bottom: 10px;
    }
    .row {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .row + .row { margin-top: 12px; }
    .label {
      font-size: 12px;
      font-weight: 500;
      color: var(--fg-1);
    }
    .input {
      width: 100%;
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      color: var(--fg-0);
      font-family: var(--font-sans);
      font-size: 12px;
      padding: 6px 8px;
      outline: none;
      box-sizing: border-box;
      transition: border-color 0.12s;
    }
    select.input {
      cursor: pointer;
      appearance: none;
      padding-right: 22px;
      background-image: linear-gradient(45deg, transparent 50%, var(--fg-3) 50%),
                        linear-gradient(135deg, var(--fg-3) 50%, transparent 50%);
      background-position: calc(100% - 13px) 50%, calc(100% - 8px) 50%;
      background-size: 5px 5px, 5px 5px;
      background-repeat: no-repeat;
    }
    .input:focus { border-color: var(--accent); }
    .input::placeholder { color: var(--fg-3); }
    .input:disabled { opacity: 0.5; cursor: not-allowed; }
    .hint {
      font-size: 11px;
      color: var(--fg-3);
      line-height: 1.4;
    }
    code {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--fg-1);
    }
    .gh-row {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 0;
    }
    .gh-row + .gh-row { border-top: 1px solid var(--line-soft); }
    .gh-avatar {
      width: 24px;
      height: 24px;
      flex-shrink: 0;
      border-radius: 50%;
      background: var(--bg-3);
      color: var(--fg-1);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      font-weight: 600;
    }
    .gh-avatar.org { border-radius: var(--radius-sm); }
    .gh-name {
      flex: 1;
      min-width: 0;
      font-size: 13px;
      color: var(--fg-0);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .gh-kind {
      font-size: 11px;
      color: var(--fg-3);
      margin-left: 6px;
    }
    .gh-note {
      display: block;
      font-size: 11px;
      color: var(--fg-3);
      white-space: normal;
    }
    .gh-remove {
      font-size: 12px;
      font-family: var(--font-sans);
      color: var(--fg-2);
      background: transparent;
      border: none;
      padding: 2px 4px;
      cursor: pointer;
      white-space: nowrap;
    }
    .gh-remove:hover:not(:disabled) { color: var(--del); }
    .gh-remove:disabled { opacity: 0.5; cursor: default; }
    .link {
      font-size: 12px;
      color: var(--accent);
      text-decoration: none;
      white-space: nowrap;
    }
    .link:hover { text-decoration: underline; }
    .btn {
      display: inline-block;
      margin-top: 10px;
      padding: 6px 12px;
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      background: var(--bg-2);
      color: var(--fg-0);
      font-family: var(--font-sans);
      font-size: 12px;
      text-decoration: none;
    }
    .btn:hover { background: var(--bg-3); }
    .btn.again { margin-top: 0; cursor: pointer; }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
    .btn.primary:hover { filter: brightness(1.08); }
    .error {
      margin-top: 12px;
      font-size: 12px;
      color: var(--del);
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
    .seg-btn + .seg-btn { border-left: 1px solid var(--line-soft); }
    .seg-btn.active { background: var(--accent); color: var(--accent-fg); }
    .seg-btn:not(.active):hover { background: var(--bg-3); color: var(--fg-0); }
  `;

  constructor() {
    super();
    this.config = {};
    this.github = { mode: 'none', pat: {} };
    this._error = '';
    this._onKey = (e) => { if (e.key === 'Escape') this._close(); };
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('keydown', this._onKey);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('keydown', this._onKey);
  }

  _close() {
    this.dispatchEvent(new CustomEvent('close'));
  }

  async _patch(updates) {
    this._error = '';
    try {
      const res = await fetch('/api/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.config = await res.json();
      this.dispatchEvent(new CustomEvent('config-changed', { detail: this.config }));
    } catch (err) {
      this._error = `Couldn't save: ${err.message}`;
    }
  }

  async _askAgent() {
    await this._patch({ agentChosen: false });
    if (this._error) return;
    this.dispatchEvent(new CustomEvent('ask-agent', { bubbles: true, composed: true }));
    this._close();
  }

  // Save a text field when it lost focus with a changed value.
  _saveText(key) {
    return (e) => {
      const val = e.target.value.trim();
      if (val !== (this.config[key] || '')) this._patch({ [key]: val });
    };
  }

  // Broker mode: this Loop stops using the account (it stays installed on
  // GitHub).
  async _removeInstallation(inst) {
    if (!confirm(`Remove ${inst.account} from this Loop? Its repositories can't be cloned or pushed from here until you connect it again. The app stays installed on GitHub.`)) return;
    this._error = '';
    this._removing = inst.id;
    this.requestUpdate();
    try {
      const res = await fetch(`/api/config/github/installations/${encodeURIComponent(inst.id)}`, { method: 'DELETE' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      this.github = body;
      this.dispatchEvent(new CustomEvent('github-changed', { detail: this.github }));
    } catch (err) {
      this._error = `Couldn't remove ${inst.account}: ${err.message}`;
    } finally {
      this._removing = null;
      this.requestUpdate();
    }
  }

  async _savePat(e) {
    const val = e.target.value;
    if (!val) return;
    this._error = '';
    try {
      const res = await fetch('/api/config/github/pat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pat: val }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.github = await res.json();
      e.target.value = '';
      this.dispatchEvent(new CustomEvent('github-changed', { detail: this.github }));
    } catch (err) {
      this._error = `Couldn't save the token: ${err.message}`;
    }
  }

  _text(key, label, { type = 'text', placeholder = '' } = {}) {
    return html`
      <div class="row">
        <div class="label">${label}</div>
        <input
          class="input"
          type=${type}
          placeholder=${placeholder}
          .value=${this.config[key] || ''}
          @blur=${this._saveText(key)}
          @keydown=${e => e.key === 'Enter' && e.target.blur()}
        />
      </div>
    `;
  }

  updated(changed) {
    if (changed.has('section') && this.section) {
      this.renderRoot.querySelector(`[data-section="${this.section}"]`)?.scrollIntoView({ block: 'start' });
    }
  }

  // The accounts this Loop can use, and one way to add more. With a
  // connectUrl (a broker), connecting and adding both end back in Loop, so
  // they open here; the App's own install page opens in a new tab.
  _renderGithubApp() {
    const gh = this.github;
    const accounts = gh.installations || [];
    const addUrl = accounts.length ? gh.installUrl : (gh.connectUrl || gh.installUrl);
    const sameTab = !!gh.connectUrl;
    return html`
      <div class="section" data-section="github">
        <div class="section-name">GitHub</div>
        ${gh.error ? html`<div class="hint">Couldn't reach GitHub right now; try again in a moment.</div>` : ''}
        ${accounts.length ? accounts.map(inst => html`
          <div class="gh-row">
            <span class="gh-avatar ${inst.type === 'Organization' ? 'org' : ''}">${(inst.account || '?')[0].toUpperCase()}</span>
            <span class="gh-name">${inst.account}<span class="gh-kind">${inst.type === 'Organization' ? 'Organization' : 'Personal'}</span>${inst.note ? html`<span class="gh-note">${inst.note}</span>` : ''}</span>
            ${inst.manageUrl ? html`<a class="link" href=${inst.manageUrl} target="_blank" rel="noopener">Manage access ↗</a>` : ''}
            ${inst.removable ? html`<button class="gh-remove" ?disabled=${this._removing === inst.id} title=${`Stop using ${inst.account} in this Loop`} @click=${() => this._removeInstallation(inst)}>${this._removing === inst.id ? 'Removing…' : 'Remove'}</button>` : ''}
          </div>
        `) : html`<div class="hint">Connect GitHub to clone private repositories, push, and create new ones.</div>`}
        ${addUrl ? html`
          <a class="btn ${accounts.length ? '' : 'primary'}" href=${addUrl}
            target=${sameTab ? '_self' : '_blank'} rel="noopener">
            ${accounts.length ? 'Add account or organization' : 'Connect GitHub'}
          </a>
        ` : ''}
        ${accounts.length ? html`<div class="hint" style="margin-top: 8px">Manage access chooses which repositories this Loop can use in that account.</div>` : ''}
      </div>
    `;
  }

  _renderGithubToken() {
    const gh = this.github;
    if (gh.mode === 'app') return this._renderGithubApp();
    const fromEnv = gh.pat?.fromEnv;
    return html`
      <div class="section" data-section="github">
        <div class="section-name">GitHub</div>
        <div class="row">
          <div class="label">Personal access token</div>
          <input
            class="input"
            type="password"
            ?disabled=${fromEnv}
            placeholder=${fromEnv ? 'Set via environment variable' : gh.pat?.configured ? 'Set — enter a new value to replace it' : 'ghp_…'}
            @blur=${this._savePat}
            @keydown=${e => e.key === 'Enter' && e.target.blur()}
          />
          <div class="hint">${fromEnv
            ? html`Provided by the <code>GITHUB_TOKEN</code> environment variable.`
            : html`Or configure a GitHub App (<code>GITHUB_APP_ID</code> + private key) to grant repository access by installing the app.`}</div>
        </div>
      </div>
    `;
  }

  render() {
    const c = this.config;
    const zone = c.timezone || DEFAULT_TIMEZONE;
    return html`
      <div class="overlay" @click=${(e) => e.target === e.currentTarget && this._close()}>
        <div class="box" role="dialog" aria-label="Settings">
          <div class="head">
            <span class="title">Settings</span>
            <button class="icon-btn" title="Close" @click=${this._close}>${iconClose}</button>
          </div>
          <div class="body">
            <div class="section">
              <div class="section-name">Git identity</div>
              ${this._text('gitName', 'Name', { placeholder: 'Your name' })}
              ${this._text('gitEmail', 'Email', { type: 'email', placeholder: 'you@example.com' })}
              <div class="row"><div class="hint">Used as the author of commits made here.</div></div>
            </div>
            <div class="section">
              <div class="section-name">Terminal</div>
              <div class="row">
                <div class="label">Mode</div>
                <div class="segmented">
                  <button class="seg-btn ${c.terminalMode === 'tmux' ? 'active' : ''}" @click=${() => this._patch({ terminalMode: 'tmux' })}>tmux</button>
                  <button class="seg-btn ${c.terminalMode === 'direct' ? 'active' : ''}" @click=${() => this._patch({ terminalMode: 'direct' })}>direct</button>
                </div>
              </div>
            </div>
            <div class="section">
              <div class="section-name">Agents</div>
              <div class="row">
                <div class="label">Timezone</div>
                <select class="input" .value=${zone} @change=${e => e.target.value !== c.timezone && this._patch({ timezone: e.target.value })}>
                  ${timezoneOptions(c.timezone).map(tz => html`
                    <option value=${tz.zone} ?selected=${tz.zone === zone}>${tz.label}</option>
                  `)}
                </select>
                <div class="hint">Used by agents in the sandbox. Applies to new sessions.</div>
              </div>
              <div class="row">
                <div class="label">First-time setup</div>
                <div class="hint">Asks which coding agent to use, as it did the first time. Nothing is deleted.</div>
                <div><button class="btn again" @click=${this._askAgent}>Show it again</button></div>
              </div>
            </div>
            ${c.hostPorts !== false ? html`
              <div class="section">
                <div class="section-name">Ports</div>
                ${this._text('portRange', 'Port range', { placeholder: '22000-23000' })}
                <div class="row"><div class="hint">Host ports given to dev servers and releases.</div></div>
              </div>
            ` : ''}
            ${this._renderGithubToken()}
            ${this._error ? html`<div class="error">${this._error}</div>` : ''}
          </div>
        </div>
      </div>
    `;
  }
}

customElements.define('loop-settings-dialog', LoopSettingsDialog);
