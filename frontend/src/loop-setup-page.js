import { LitElement, html, css } from 'lit';
import './loop-sandbox-dialog.js';
import './loop-volumes-dialog.js';
import { offered, agentId, versionList } from './agents.js';
import { tabBar, viewStyles } from './project-views.js';

// What the Setup page says about updates Loop makes by itself (agent-toolchain.js).
const autoUpdate = hours => !(hours > 0) ? ''
  : ` Loop also updates them by itself ${hours === 24 ? 'once a day' : `every ${hours} hours`}; running agents get the new version when they next start.`;

// The Setup page: the agent CLI of this project or workstream, updating the
// CLIs, restarting its sandbox; the sandbox's tools; dev's volumes.
class LoopSetupPage extends LitElement {
  static properties = {
    project: { attribute: false },
    config: { attribute: false }, // GET /api/config
    _tab: { state: true },
    _cli: { state: true }, // picked, until the project row has it
    _busy: { state: true },
    _note: { state: true }, // { action, text, error }
    _hostNetwork: { state: true }, // null: not offered here
    _keepRunning: { state: true }, // set, until the project row has it
  };

  constructor() {
    super();
    this._tab = 'agent';
    this._busy = '';
    this._note = null;
    this._hostNetwork = null;
  }

  willUpdate(changed) {
    if (changed.has('project') && this.project?.id !== this._id) {
      this._id = this.project?.id;
      this._cli = null;
      this._note = null;
      this._hostNetwork = null;
      this._keepRunning = null;
      if (this.project?.hasCompose) this._loadHostNetwork();
    }
  }

  async _fetch(url, options = {}) {
    const r = await fetch(url, { ...options, ...(options.body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.body) } : {}) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    return body;
  }

  async _loadHostNetwork() {
    const id = this.project.id;
    try {
      const plan = await this._fetch(`/api/projects/${id}/stack-manifest`);
      if (id === this._id && plan.hostNetworkAvailable !== false) this._hostNetwork = this.project.hostNetwork === true;
    } catch { /* not offered */ }
  }

  async _do(action, fn) {
    if (this._busy) return;
    this._busy = action;
    this._note = null;
    try {
      this._note = { action, text: await fn() };
    } catch (err) {
      this._note = { action, text: err.message, error: true };
    } finally {
      this._busy = '';
    }
  }

  // Only this one's agent session restarts. The pick also becomes the default
  // for projects that haven't chosen one.
  _setCli(cli) {
    const id = this.project.id;
    this._cli = cli;
    return this._do('cli', async () => {
      try {
        await this._fetch(`/api/projects/${id}/agent-cli`, { method: 'POST', body: { agentCli: cli } });
      } catch (err) {
        this._cli = null;
        throw err;
      }
      this.dispatchEvent(new CustomEvent('agent-cli-changed', { detail: { id, agentCli: cli }, bubbles: true, composed: true }));
      return '';
    });
  }

  _update() {
    return this._do('update', async () => {
      const { versions: v } = await this._fetch('/api/sandbox/update-agents', { method: 'POST' });
      return v ? `Updated: ${versionList(v, this.config)}.` : 'Updated.';
    });
  }

  _restart() {
    return this._do('restart', async () => {
      await this._fetch(`/api/projects/${this.project.id}/sandbox/restart`, { method: 'POST' });
      return 'Restarted.';
    });
  }

  _setKeepRunning(on) {
    return this._do('keep', async () => {
      const body = await this._fetch(`/api/projects/${this.project.id}/keep-running`, { method: 'PUT', body: { on } });
      this._keepRunning = body.keepRunning;
      return body.keepRunning ? 'Dev keeps running until you stop it.' : 'Dev sleeps again when nobody uses it.';
    });
  }

  _setHostNetwork(enabled) {
    return this._do('network', async () => {
      const body = await this._fetch(`/api/projects/${this.project.id}/host-network`, { method: 'POST', body: { enabled } });
      this._hostNetwork = body.hostNetwork;
      return 'Takes effect on the next run.';
    });
  }

  static styles = [viewStyles, css`
    :host { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; background: var(--bg-0); }
    .body { flex: 1; min-height: 0; overflow-y: auto; padding: 24px; }
    .agent { max-width: 760px; display: flex; flex-direction: column; gap: 20px; }
    fieldset { display: flex; flex-direction: column; gap: 10px; }
    legend { padding-bottom: 8px; }
    label { display: flex; gap: 10px; align-items: center; cursor: pointer; }
    .item { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 24px; padding-top: 20px; border-top: 1px solid var(--line-soft); }
    .item > div { flex: 1 1 340px; }
    @media (max-width: 768px) { .body { padding: 16px; } }
  `];

  _renderNote(action) {
    const n = this._note;
    return n?.action === action && n.text ? html`<div class=${n.error ? 'err' : ''} role="status">${n.text}</div>` : '';
  }

  _renderAgent() {
    const cli = agentId(this._cli ?? this.project.agentCli);
    const here = this.project.parentId ? 'workstream' : 'project';
    return html`<div class="agent">
      <fieldset>
        <legend>Agent for this ${here}</legend>
        ${offered(this.config).map(({ id, label }) => html`
          <label><input type="radio" name="cli" .checked=${cli === id} ?disabled=${!!this._busy} @change=${() => this._setCli(id)}> ${label}</label>`)}
        <span class="muted">Switching restarts this ${here}'s agent. Others keep theirs.</span>
        ${this._renderNote('cli')}
      </fieldset>
      <div class="item">
        <div><h2>Update the agents</h2><span class="muted">Gets the latest version of every agent, for all projects. Restarts running agents.${autoUpdate(this.config?.agentUpdateHours)}</span>${this._renderNote('update')}</div>
        <button class="btn" ?disabled=${!!this._busy} @click=${this._update}>${this._busy === 'update' ? 'Updating…' : 'Update'}</button>
      </div>
      <div class="item">
        <div><h2>Restart the sandbox</h2><span class="muted">Stops the agent and shell, then starts them with the current tools.</span>${this._renderNote('restart')}</div>
        <button class="btn" ?disabled=${!!this._busy} @click=${this._restart}>${this._busy === 'restart' ? 'Restarting…' : 'Restart'}</button>
      </div>
      ${this.config?.stackSleep && this.project.hasCompose ? html`
        <div class="item">
          <div><h2>Keep running</h2><span class="muted">Dev normally goes to sleep when nobody has used it for a while, and starts again on the next visit. Keep it running for apps that work on their own, like a bot or a scheduled job.</span>${this._renderNote('keep')}</div>
          <label><input type="checkbox" .checked=${this._keepRunning ?? this.project.keepRunning === true} ?disabled=${!!this._busy} @change=${e => this._setKeepRunning(e.target.checked)}> Keep running</label>
        </div>` : ''}
      ${this._hostNetwork === null ? '' : html`
        <div class="item">
          <div><h2>Host networking</h2><span class="muted">Lets the compose file use <code>network_mode: host</code>. The app must then listen on HOST_PORT itself.</span>${this._renderNote('network')}</div>
          <label><input type="checkbox" .checked=${this._hostNetwork} ?disabled=${!!this._busy} @change=${e => this._setHostNetwork(e.target.checked)}> Allow</label>
        </div>`}
    </div>`;
  }

  render() {
    if (!this.project) return '';
    const tabs = [['agent', 'Agent'], ['tools', 'Tools'], ...(this.project.hasCompose ? [['volumes', 'Volumes']] : [])];
    const tab = tabs.some(([id]) => id === this._tab) ? this._tab : 'agent';
    return html`
      <div class="page-head">
        <h1>Setup</h1>
        ${tabBar(tabs, tab, t => { this._tab = t; })}
      </div>
      <div class="body">
        ${tab === 'tools' ? html`<loop-sandbox-dialog embedded .projectId=${this.project.id}></loop-sandbox-dialog>`
          : tab === 'volumes' ? html`<loop-volumes-dialog embedded .projectId=${this.project.id}></loop-volumes-dialog>`
          : this._renderAgent()}
      </div>`;
  }
}

customElements.define('loop-setup-page', LoopSetupPage);
