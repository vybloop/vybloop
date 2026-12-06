import { LitElement, html, css } from 'lit';
import { iconExternal } from './icons.js';
import { classifyHostname, zoneOf } from './domain-hostname.js';
import { hms, tabBar, viewStyles, whenText } from './project-views.js';

// The Release page. A release is the project's compose stack built from a
// commit and run apart from Run/Stop (backend/src/releases.js): deploy, stop
// and start, each deploy's own build log and rolling back to it, custom
// domains (when this Loop has a domains service: backend/src/app-domains.js),
// the release's env, and who may open the release and dev, and when the agent
// may read the release's logs (backend/src/agent-access.js).
class LoopReleasePage extends LitElement {
  static properties = {
    project: { attribute: false },
    // The latest summary pushed over SSE by the project screen, if any.
    summary: { attribute: false },
    logHistory: { type: Boolean },
    _summary: { state: true },
    _error: { state: true },
    _busy: { state: true },
    _tab: { state: true },
    _selected: { state: true }, // a release number, or null: the newest
    _build: { state: true }, // { n, lines } of the selected one
    _env: { state: true },
    _envSaved: { state: true },
    _access: { state: true },
    _accessText: { state: true },
    _accessSaved: { state: true },
    _agent: { state: true },
    _domains: { state: true },
    _domainBusy: { state: true },
    _hostInput: { state: true },
  };

  static styles = [viewStyles, css`
    :host { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; background: var(--bg-0); }
    .status { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; }
    .status > div { flex: 1 1 320px; min-width: 0; }
    .body { flex: 1; min-height: 0; overflow-y: auto; }
    .pad { padding: 20px 24px; max-width: 860px; display: flex; flex-direction: column; gap: 14px; }
    .top-err { padding: 10px 24px; }
    a.url { display: inline-flex; gap: 4px; align-items: center; }
    a.url svg { width: 12px; height: 12px; }
    .deploys { height: 100%; display: grid; grid-template-columns: minmax(300px, 1fr) minmax(0, 2fr); }
    .list { border-right: 1px solid var(--line-soft); padding: 8px 0; overflow-y: auto; min-height: 0; }
    .deploy {
      display: flex; align-items: center; gap: 14px; width: 100%; border: 0; background: transparent; color: var(--fg-1);
      font: inherit; text-align: left; padding: 11px 24px; cursor: pointer;
    }
    .deploy:hover { background: var(--bg-1); }
    .deploy[aria-pressed=true] { background: var(--bg-2); }
    .deploy .n { width: 24px; font-size: 15px; font-weight: 600; color: var(--fg-0); flex: none; }
    .deploy .what { flex: 1; min-width: 0; }
    .deploy .what > span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .deploy .subject { color: var(--fg-0); }
    .deploy .when { font-size: 12px; color: var(--fg-2); }
    .live { color: var(--add); } .failed { color: var(--del); } .busy { color: var(--warn); }
    .detail { min-width: 0; min-height: 0; padding: 20px 24px; display: flex; flex-direction: column; gap: 16px; }
    .detail-head { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 10px 12px; }
    .detail-head > div { flex: 1 1 260px; min-width: 0; }
    .build { flex: 1; min-height: 160px; display: flex; flex-direction: column; border: 1px solid var(--line-soft); border-radius: var(--radius); overflow: hidden; }
    .build h3 { font-size: 13px; font-weight: 600; color: var(--fg-0); padding: 9px 14px; background: var(--bg-1); border-bottom: 1px solid var(--line-soft); }
    .build-lines { flex: 1; min-height: 0; overflow: auto; padding: 10px 14px; font-family: var(--font-mono); font-size: 12px; line-height: 1.65; }
    .build-lines div { display: flex; gap: 14px; }
    .build-lines .t { flex: none; color: var(--fg-2); }
    .build-lines .m { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
    .nothing { padding: 40px 24px; text-align: center; color: var(--fg-2); }
    .env { min-height: 320px; background: var(--bg-1); font-family: var(--font-mono); font-size: 12.5px; line-height: 1.7; }
    .row { display: flex; align-items: center; gap: 10px; }
    .access { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); gap: 32px; max-width: 1000px; }
    fieldset { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
    legend { padding-bottom: 8px; }
    .radio { display: flex; gap: 8px; align-items: center; cursor: pointer; }
    .access textarea { min-height: 88px; background: var(--bg-1); }
    table { width: 100%; border-collapse: collapse; }
    th { text-align: left; font-weight: 500; color: var(--fg-2); padding: 6px 12px 6px 0; }
    td { padding: 9px 12px 9px 0; border-top: 1px solid var(--line-soft); vertical-align: top; }
    td.act { text-align: right; padding-right: 0; }
    .scroll { overflow-x: auto; }
    .problem { color: var(--fg-2); font-size: 12px; margin-top: 3px; }
    .tag.active { color: var(--add); } .tag.pending { color: oklch(0.75 0.12 250); } .tag.failing { color: var(--warn); } .tag.suspended { color: var(--del); }
    .add { display: flex; flex-direction: column; gap: 8px; padding-top: 8px; }
    .add label { font-weight: 600; color: var(--fg-0); }
    .add-row { display: flex; flex-wrap: wrap; gap: 8px; }
    .host-field { flex: 1 1 260px; display: flex; align-items: center; height: 34px; border-radius: var(--radius-sm); border: 1px solid var(--line); background: var(--bg-1); padding-left: 10px; }
    .host-field input { flex: 1; min-width: 0; height: 100%; border: 0; background: transparent; color: var(--fg-0); outline: none; padding: 0 10px 0 1px; font-family: var(--font-mono); font-size: 12.5px; }
    .host-field:focus-within { border-color: var(--accent); }
    .host-field.inuse { border-color: var(--warn); }
    .host-field.invalid, .host-field.deep, .host-field.foreign { border-color: var(--del); }
    .hint-line { line-height: 1.5; min-height: 20px; }
    .hint-line .ok { color: var(--add); } .hint-line .info { color: oklch(0.75 0.12 250); } .hint-line .warn { color: var(--warn); }
    .sr { position: absolute; left: -9999px; }
    @media (max-width: 900px) {
      .deploys { display: block; height: auto; }
      .list { border-right: 0; border-bottom: 1px solid var(--line-soft); max-height: 40vh; }
      .build-lines { max-height: 60vh; }
    }
    @media (max-width: 768px) { .pad, .detail { padding: 16px; } .deploy { padding: 11px 16px; } .host-field { height: 40px; } }
  `];

  constructor() {
    super();
    this._reset();
    this._tab = 'deploys';
  }

  _reset() {
    this._summary = null;
    this._error = null;
    this._busy = false;
    this._selected = null;
    this._build = null;
    this._env = null;
    this._envSaved = false;
    this._access = null;
    this._accessText = {};
    this._accessSaved = {};
    this._agent = null;
    this._domains = null;
    this._domainBusy = false;
    this._hostInput = '';
  }

  connectedCallback() {
    super.connectedCallback();
    // While a deploy runs, follow it (the SSE summary covers status, not logs).
    this._poll = setInterval(() => {
      if (this._summary?.deploying != null) { this._load(); this._loadBuild(true); }
    }, 2000);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this._poll);
  }

  updated(changed) {
    if (changed.has('project') && this.project && this.project.id !== this._loadedId) {
      this._loadedId = this.project.id;
      this._reset();
      if (this.summary) this._summary = this.summary;
      this._load();
      this._loadEnv();
      this._loadAccess();
      this._loadAgent();
      this._loadDomains();
    }
    if (changed.has('_summary')) {
      // A deploy that just ended wrote its last lines after the last poll.
      const ended = changed.get('_summary')?.deploying != null && this._summary?.deploying == null;
      this._loadBuild(ended);
    } else if (changed.has('_selected')) {
      this._loadBuild();
    }
    if (changed.has('_build') && this._follow) {
      const el = this.renderRoot.querySelector('.build-lines');
      if (el) el.scrollTop = el.scrollHeight;
    }
  }

  willUpdate(changed) {
    if (changed.has('summary') && this.summary) this._summary = this.summary;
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

  get _sel() {
    const list = this._summary?.releases ?? [];
    return list.find(r => r.n === this._selected) ?? list[0] ?? null;
  }

  async _loadBuild(again = false) {
    const r = this._sel;
    if (!r || (!again && this._build?.n === r.n)) return;
    if (this._build?.n !== r.n) this._build = { n: r.n, lines: undefined };
    const id = this.project.id;
    try {
      const { lines } = await this._api(`/release/${r.n}/build`);
      if (this._sel?.n !== r.n || this.project.id !== id) return;
      // Follow a running build unless the user scrolled up in it.
      const el = this.renderRoot.querySelector('.build-lines');
      this._follow = r.status === 'deploying' && (!el || el.scrollHeight - el.scrollTop - el.clientHeight < 40);
      this._build = { n: r.n, lines };
    } catch (err) {
      if (this._sel?.n === r.n) this._build = { n: r.n, error: err.message };
    }
  }

  async _loadAgent() {
    try { this._agent = await this._api('/agent-access'); } catch { /* the choice just isn't shown */ }
  }

  async _setAgent(releaseLogs) {
    try {
      this._agent = { ...this._agent, ...await this._api('/agent-access', { method: 'PUT', body: { releaseLogs } }) };
      this._error = null;
    } catch (err) {
      this._error = err.message;
      this._agent = { ...this._agent };
    }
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
      this._selected = null;
      this._tab = 'deploys';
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

  _appUrl(port) {
    return port.url || `http://${window.location.hostname}:${port.hostPort}`;
  }

  _renderStatus() {
    const s = this._summary;
    const deploying = s.deploying != null;
    const live = s.releases.find(r => r.n === s.live);
    const port = s.ports?.find(p => p.url || p.hostPort);
    const title = deploying ? `Deploying release ${s.deploying}…`
      : live ? (s.state === 'running' ? `Release ${live.n} is live` : `Release ${live.n} is ${s.state}`)
      : 'Nothing is live';
    const since = live && s.state === 'running' && live.liveAt ? whenText(live.liveAt) : '';
    const c = s.candidate;
    // What Deploy would put up, when that isn't what's up already.
    const fresh = c?.commit && !(live && live.commit === c.commit);
    return html`
      <div class="status">
        <div>
          <h1>${title}</h1>
          <div class="muted">
            ${live && port && s.state === 'running' ? html`At <a class="url" href=${this._appUrl(port)} target="_blank" rel="noopener noreferrer">${this._appUrl(port).replace(/^https?:\/\//, '').replace(/\/$/, '')} ${iconExternal}</a>${since ? ` since ${since}` : ''}`
              : !c?.commit ? 'Commit your work, then deploy it.' : ''}
          </div>
        </div>
        <span class="muted">${!c?.commit ? '' : fresh ? html`Latest commit: ${c.subject} <span class="mono">${c.commit.slice(0, 7)}</span>${c.dirty ? html`<br>Uncommitted changes won't be deployed.` : ''}` : c.dirty ? 'Commit your changes to deploy them' : 'Nothing new to deploy'}</span>
        ${s.live != null && !deploying ? html`<button class="btn" ?disabled=${this._busy} @click=${() => this._stop()}>Stop</button>` : ''}
        ${s.live == null && !deploying && s.lastDeployed != null ? html`
          <button class="btn" ?disabled=${this._busy} @click=${() => this._deploy(s.lastDeployed)}>Start release ${s.lastDeployed}</button>` : ''}
        <button class="btn ${fresh ? 'primary' : ''}" ?disabled=${this._busy || deploying || !c?.commit} @click=${() => this._deploy()}>${fresh || !c?.commit ? 'Deploy' : 'Deploy again'}</button>
      </div>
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
      <div class="pad err">${d.error}</div>`;
    const id = this.project.id;
    const mine = d.domains.filter(x => x.release === id)
      .sort((a, b) => a.name.localeCompare(b.name));
    const c = classifyHostname(this._hostInput, d.domains, id);
    const canAdd = ['covered', 'unverified', 'inuse'].includes(c.kind);
    const used = d.domains.filter(x => !x.under).length;
    return html`
      <div class="pad">
        ${d.limit != null || d.manageUrl ? html`<div class="muted">${d.limit != null ? `${used} of ${d.limit} domains used. ` : ''}${d.manageUrl ? html`<a class="url" href=${d.manageUrl} target="_blank" rel="noopener noreferrer">Manage domains ${iconExternal}</a>` : ''}</div>` : ''}
        ${mine.length ? html`
          <div class="scroll"><table>
            <thead><tr><th>Hostname</th><th>Routed via</th><th>Status</th><th><span class="sr">Actions</span></th></tr></thead>
            <tbody>
              ${mine.map(x => html`
                <tr>
                  <td>${x.status === 'active' || x.status === 'failing'
                    ? html`<a class="url sha" href=${`https://${x.name}`} target="_blank" rel="noopener noreferrer">${x.name} ${iconExternal}</a>`
                    : html`<span class="sha">${x.name}</span>`}</td>
                  <td class="sha muted">${x.under ?? x.name}</td>
                  <td>${this._renderDomainStatus(x)}</td>
                  <td class="act"><button class="link" ?disabled=${this._domainBusy} @click=${() => this._attach(x.name, null)}>Remove</button></td>
                </tr>`)}
            </tbody>
          </table></div>` : html`<div class="muted">This release isn't on a custom domain.</div>`}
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

  _state(r) {
    const s = this._summary;
    if (r.n === s.live) return ['Live', 'live'];
    if (r.status === 'failed') return ['Failed', 'failed'];
    if (r.status === 'deploying') return ['Deploying', 'busy'];
    return ['', ''];
  }

  _renderDeploys() {
    const s = this._summary;
    const r = this._sel;
    if (!r) return html`<div class="nothing">No deploys yet. A release runs your app from a commit, apart from dev, with its own data.</div>`;
    const b = this._build?.n === r.n ? this._build : null;
    const canDeploy = r.status === 'deployed' && r.n !== s.live;
    return html`
      <div class="deploys">
        <div class="list" aria-label="Deploys">
          ${s.releases.map(x => {
            const [label, cls] = this._state(x);
            return html`<button class="deploy" aria-pressed=${x.n === r.n} @click=${() => { this._selected = x.n; }}>
              <span class="n">${x.n}</span>
              <span class="what"><span class="subject">${x.subject || x.commit.slice(0, 7)}</span><span class="when"><span class="mono">${x.commit.slice(0, 7)}</span> · ${whenText(x.createdAt)}${x.from != null ? ` · from ${x.from}` : ''}</span></span>
              <span class=${cls}>${label}</span>
            </button>`;
          })}
        </div>
        <div class="detail">
          <div class="detail-head">
            <div>
              <h2>${r.n}. ${r.subject || r.commit.slice(0, 7)}</h2>
              <div class=${r.status === 'failed' ? 'err' : 'muted'}>${r.status === 'failed' ? r.error || 'It failed.' : r.liveAt ? `Went live ${whenText(r.liveAt)}` : `Started ${whenText(r.createdAt)}`}</div>
            </div>
            ${r.n === s.live ? html`<button class="btn" @click=${() => this.dispatchEvent(new CustomEvent('open-logs'))}>Logs</button>` : ''}
            ${canDeploy ? html`<button class="btn primary" ?disabled=${this._busy || s.deploying != null} @click=${() => this._deploy(r.n)}>${s.live != null && r.n < s.live ? `Roll back to ${r.n}` : `Deploy ${r.n}`}</button>` : ''}
          </div>
          <div class="build">
            <h3>Build log</h3>
            <div class="build-lines">
              ${b?.error ? html`<span class="err">${b.error}</span>`
                : !b || b.lines === undefined ? html`<span class="muted">Loading…</span>`
                : !b.lines?.length ? html`<span class="muted">This deploy's log wasn't kept.</span>`
                : b.lines.map(l => html`<div><span class="t">${hms(new Date(l.time))}</span><span class="m">${l.msg}</span></div>`)}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  _renderEnv() {
    return html`
      <div class="pad">
        <label for="env" class="muted">The release's <code>.env</code>. Dev has its own. Changes apply on the next deploy.</label>
        ${this._env == null ? html`<div class="muted">Loading…</div>` : html`
          <textarea id="env" class="env" spellcheck="false" .value=${this._env}
            @input=${(e) => { this._env = e.target.value; this._envSaved = false; }}></textarea>
          <div class="row">
            <button class="btn primary" ?disabled=${this._busy} @click=${() => this._saveEnv()}>Save</button>
            ${this._envSaved ? html`<span class="muted" role="status">Saved</span>` : ''}
          </div>`}
      </div>
    `;
  }

  _renderAccessBlock(kind, title) {
    const a = this._access[kind];
    const pick = (pub) => html`
      <label class="radio">
        <input type="radio" name="access-${kind}" .checked=${a.public === pub} @change=${() => this._saveAccess(kind, { public: pub })} />
        ${pub ? 'Anyone with the link' : 'Only people you list'}
      </label>`;
    return html`
      <fieldset>
        <legend>${title}</legend>
        ${pick(false)}${pick(true)}
        ${a.public ? '' : html`
          <textarea spellcheck="false" aria-label="Email addresses, one per line" placeholder="Email addresses, one per line"
            .value=${this._accessText[kind] ?? ''}
            @input=${(e) => { this._accessText = { ...this._accessText, [kind]: e.target.value }; this._accessSaved = { ...this._accessSaved, [kind]: false }; }}></textarea>
          <div class="row">
            <button class="btn" @click=${() => this._saveAccess(kind, {})}>Save</button>
            ${this._accessSaved[kind] ? html`<span class="muted" role="status">Saved</span>` : ''}
          </div>`}
      </fieldset>
    `;
  }

  _renderAccess() {
    if (!this._access) return html`<div class="pad muted">Loading…</div>`;
    return html`
      <div class="pad" style="max-width:none;gap:24px">
        <div class="access">
          ${this._renderAccessBlock('release', 'Who can open the release')}
          ${this._renderAccessBlock('dev', 'Who can open dev')}
          ${this._agent && this.logHistory ? html`
            <fieldset>
              <legend>When the agent wants the release's logs</legend>
              ${[['ask', 'Ask me each time'], ['always', 'Always allow']].map(([v, label]) => html`
                <label class="radio"><input type="radio" name="agent" .checked=${(this._agent.releaseLogs === 'always') === (v === 'always')} @change=${() => this._setAgent(v)} /> ${label}</label>`)}
            </fieldset>` : ''}
        </div>
        <div class="muted">The proxy that serves your apps asks visitors to sign in. An app opened directly on a host port isn't protected by this.</div>
      </div>
    `;
  }

  render() {
    const s = this._summary;
    const tabs = [['deploys', 'Deploys'], ...(this._domains?.enabled ? [['domains', 'Domains']] : []), ['env', 'Environment'], ['access', 'Access']];
    const tab = tabs.some(([id]) => id === this._tab) ? this._tab : 'deploys';
    return html`
      <div class="page-head">
        ${s ? this._renderStatus() : html`<h1>Release</h1>`}
        ${tabBar(tabs, tab, t => { this._tab = t; })}
      </div>
      ${this._error ? html`<div class="err top-err" role="alert">${this._error}</div>` : ''}
      <div class="body">
        ${!s ? (this._error ? '' : html`<div class="nothing">Loading…</div>`)
          : tab === 'domains' ? this._renderDomains()
          : tab === 'env' ? this._renderEnv()
          : tab === 'access' ? this._renderAccess()
          : this._renderDeploys()}
      </div>
    `;
  }
}

customElements.define('loop-release-page', LoopReleasePage);
