import { LitElement, html, css } from 'lit';
import './loop-top-bar.js';
import { iconArrowLeft, iconChevronDown, iconCheck } from './icons.js';

// The new-project screen. Two ways in:
//  - New project: a name and a template, and where its repository lives:
//    a new GitHub repository (owner / name, as GitHub's own form, owners
//    limited to accounts we can create in) or no remote.
//  - Existing repository: from GitHub (an account, then a searchable list of
//    the repositories this Loop can use there) or any git URL.
// Without GitHub, the GitHub choices are off and link to Settings.
const slug = s => s.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');

// "3d ago" for a timestamp.
function ago(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 60) return `${Math.round(s / 86400)}d ago`;
  if (s < 86400 * 730) return `${Math.round(s / (86400 * 30))}mo ago`;
  return `${Math.round(s / (86400 * 365))}y ago`;
}

class LoopNewProjectScreen extends LitElement {
  static properties = {
    _kind: { state: true },          // 'new' | 'existing'
    _name: { state: true },
    _nameEdited: { state: true },
    _template: { state: true },
    _templates: { state: true },
    _templateOpen: { state: true },
    // GitHub as Loop has it: /api/config/github (accounts, links) and the
    // accounts new repositories can be made in (/api/github/status).
    _gh: { state: true },
    _createOwners: { state: true },
    // New project
    _remote: { state: true },        // 'github' | 'none'
    _newOwner: { state: true },
    _repoName: { state: true },
    _repoNameEdited: { state: true },
    _private: { state: true },
    // Existing repository
    _source: { state: true },        // 'github' | 'url'
    _listOwner: { state: true },
    _repos: { state: true },
    _reposLoading: { state: true },
    _reposError: { state: true },
    _filter: { state: true },
    _picked: { state: true },
    _url: { state: true },
    _branch: { state: true },
    _setupCmd: { state: true },
    _showAdvanced: { state: true },
    // Progress
    _submitting: { state: true },
    _creatingRepo: { state: true },
    _cloning: { state: true },
    _error: { state: true },
  };

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      flex: 1;
      overflow: hidden;
      background: var(--bg-0);
    }
    .content {
      flex: 1;
      overflow-y: auto;
      display: flex;
      justify-content: center;
      padding: 48px 20px;
    }
    .form-card {
      width: 100%;
      max-width: 520px;
    }
    .back-link {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      color: var(--fg-2);
      background: none;
      border: none;
      cursor: pointer;
      font-family: var(--font-sans);
      padding: 0;
      margin-bottom: 24px;
      transition: color 0.12s;
    }
    .back-link:hover { color: var(--fg-0); }
    .form-title {
      font-size: 20px;
      font-weight: 600;
      color: var(--fg-0);
      margin-bottom: 6px;
    }
    .form-subtitle {
      font-size: 13px;
      color: var(--fg-2);
      margin-bottom: 28px;
    }
    .field {
      margin-bottom: 18px;
    }
    label {
      display: block;
      font-size: 12px;
      font-weight: 500;
      color: var(--fg-2);
      margin-bottom: 6px;
      letter-spacing: 0.02em;
    }
    .label-hint {
      color: var(--fg-3);
      font-weight: 400;
      margin-left: 4px;
    }
    .field-hint {
      margin-top: 6px;
      font-size: 12px;
      color: var(--fg-3);
      line-height: 1.5;
    }
    .field-hint a {
      color: var(--accent);
      text-decoration: none;
    }
    .field-hint a:hover { text-decoration: underline; }
    input[type="text"], input[type="url"], textarea, select {
      width: 100%;
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      color: var(--fg-0);
      font-family: var(--font-sans);
      font-size: 13px;
      padding: 8px 12px;
      outline: none;
      transition: border-color 0.12s;
    }
    input[type="text"]:focus, input[type="url"]:focus, textarea:focus {
      border-color: var(--accent);
    }
    input::placeholder { color: var(--fg-3); }
    textarea { min-height: 60px; resize: vertical; }

    /* Custom dropdown */
    .dropdown-wrap {
      position: relative;
    }
    .dropdown-trigger {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      color: var(--fg-0);
      font-family: var(--font-sans);
      font-size: 13px;
      padding: 8px 12px;
      cursor: pointer;
      transition: border-color 0.12s;
      text-align: left;
    }
    .dropdown-trigger:focus, .dropdown-trigger.open {
      border-color: var(--accent);
      outline: none;
    }
    .dropdown-trigger:disabled {
      cursor: not-allowed;
      opacity: 0.5;
    }
    .dropdown-chevron {
      color: var(--fg-3);
      flex-shrink: 0;
      transition: transform 0.15s;
    }
    .dropdown-chevron.open {
      transform: rotate(180deg);
    }
    .dropdown-menu {
      position: absolute;
      top: calc(100% + 4px);
      left: 0;
      right: 0;
      background: var(--bg-2);
      border: 1px solid var(--line);
      border-radius: var(--radius);
      box-shadow: 0 8px 24px rgba(0,0,0,0.35);
      z-index: 100;
      overflow: hidden;
      max-height: 280px;
      overflow-y: auto;
    }
    .dropdown-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 12px;
      font-size: 13px;
      color: var(--fg-1);
      cursor: pointer;
      transition: background 0.1s;
      gap: 8px;
    }
    .dropdown-item:hover {
      background: var(--bg-3);
      color: var(--fg-0);
    }
    .dropdown-item.selected {
      color: var(--accent);
    }
    .dropdown-check {
      color: var(--accent);
      flex-shrink: 0;
    }

    .advanced-toggle {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: var(--fg-3);
      background: none;
      border: none;
      cursor: pointer;
      font-family: var(--font-sans);
      padding: 0;
      margin-bottom: 16px;
      transition: color 0.12s;
    }
    .advanced-toggle:hover { color: var(--fg-1); }
    .advanced-toggle svg {
      transition: transform 0.15s;
    }
    .advanced-toggle.open svg {
      transform: rotate(90deg);
    }
    .advanced-fields {
      background: var(--bg-1);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      padding: 16px;
      margin-bottom: 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .advanced-fields .field {
      margin-bottom: 0;
    }

    .form-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-top: 24px;
    }
    .btn-primary {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 9px 20px;
      background: var(--accent);
      color: var(--accent-fg);
      border: none;
      border-radius: var(--radius);
      font-size: 13px;
      font-weight: 600;
      font-family: var(--font-sans);
      cursor: pointer;
      transition: opacity 0.12s;
    }
    .btn-primary:hover:not(:disabled) { opacity: 0.9; }
    .btn-primary:disabled { opacity: 0.4; cursor: not-allowed; }
    .btn-ghost {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 9px 16px;
      background: transparent;
      color: var(--fg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      font-size: 13px;
      font-family: var(--font-sans);
      cursor: pointer;
      transition: border-color 0.12s, color 0.12s;
    }
    .btn-ghost:hover { border-color: var(--line); color: var(--fg-0); }
    .error-msg {
      font-size: 12px;
      color: var(--del);
      margin-top: 4px;
    }
    .divider {
      height: 1px;
      background: var(--line-soft);
      margin: 20px 0;
    }
    /* Segmented choices: New project | Existing repository, and the sources */
    .segmented {
      display: flex;
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      overflow: hidden;
      background: var(--bg-1);
    }
    .segmented.big { margin-bottom: 24px; }
    .segmented.small { display: inline-flex; margin-bottom: 12px; }
    .seg {
      flex: 1;
      padding: 8px 14px;
      font-size: 13px;
      font-family: var(--font-sans);
      border: none;
      background: transparent;
      color: var(--fg-2);
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.1s, color 0.1s;
    }
    .segmented.small .seg { padding: 5px 12px; font-size: 12px; }
    .seg + .seg { border-left: 1px solid var(--line-soft); }
    .seg.active { background: var(--accent); color: var(--accent-fg); }
    .seg:not(.active):not(:disabled):hover { background: var(--bg-3); color: var(--fg-0); }
    .seg:disabled { opacity: 0.45; cursor: not-allowed; }

    /* owner / name (as GitHub's "new repository" form), and the visibility */
    .repo-line {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .repo-line select { width: auto; min-width: 0; flex: 0 1 auto; max-width: 40%; }
    .repo-line input { flex: 1; min-width: 0; }
    .repo-line .slash { color: var(--fg-3); font-size: 16px; }
    .repo-line select.visibility { flex: 0 0 auto; }

    /* An account's repositories: search, then a short list */
    .search-line {
      display: flex;
      gap: 8px;
      margin-bottom: 8px;
    }
    .search-line select { width: auto; flex: 0 1 auto; max-width: 40%; }
    .search-line input { flex: 1; min-width: 0; }
    .repo-list {
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      background: var(--bg-1);
      max-height: 296px;
      overflow-y: auto;
    }
    .repo-row {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      padding: 9px 12px;
      border: none;
      background: transparent;
      color: var(--fg-1);
      font-family: var(--font-sans);
      font-size: 13px;
      text-align: left;
      cursor: pointer;
    }
    .repo-row + .repo-row { border-top: 1px solid var(--line-soft); }
    .repo-row:hover { background: var(--bg-2); color: var(--fg-0); }
    .repo-row.selected { background: var(--accent-soft); color: var(--fg-0); }
    .repo-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .repo-owner { color: var(--fg-3); }
    .repo-meta { flex-shrink: 0; font-size: 11px; color: var(--fg-3); }
    .repo-lock { flex-shrink: 0; font-size: 11px; color: var(--fg-3); }
    .repo-empty {
      padding: 18px 12px;
      font-size: 12px;
      color: var(--fg-3);
      text-align: center;
    }
    .link-btn {
      background: none;
      border: none;
      padding: 0;
      font: inherit;
      color: var(--accent);
      cursor: pointer;
    }
    .link-btn:hover { text-decoration: underline; }
  `;

  constructor() {
    super();
    this._kind = 'new';
    this._name = '';
    this._nameEdited = false;
    this._template = 'blank';
    this._templates = [{ id: 'blank', name: 'Blank workspace' }];
    this._templateOpen = false;
    this._gh = null;
    this._createOwners = [];
    this._remote = 'none';
    this._newOwner = '';
    this._repoName = '';
    this._repoNameEdited = false;
    this._private = true;
    this._source = 'url';
    this._listOwner = '';
    this._repos = [];
    this._reposLoading = false;
    this._reposError = '';
    this._filter = '';
    this._picked = null;
    this._url = '';
    this._branch = '';
    this._setupCmd = '';
    this._showAdvanced = false;
    this._submitting = false;
    this._creatingRepo = false;
    this._cloning = false;
    this._error = '';
  }

  connectedCallback() {
    super.connectedCallback();
    this._loadTemplates();
    this._loadGithub();
  }

  async _loadTemplates() {
    try {
      const res = await fetch('/api/templates');
      if (!res.ok) return;
      const templates = await res.json();
      if (Array.isArray(templates) && templates.length) this._templates = templates;
    } catch {
      // Keep the default blank template if the request fails.
    }
  }

  // What GitHub offers here; the GitHub choices are the defaults when it's
  // connected.
  async _loadGithub() {
    try {
      const [cfg, status] = await Promise.all([
        fetch('/api/config/github').then(r => (r.ok ? r.json() : null)),
        fetch('/api/github/status').then(r => (r.ok ? r.json() : null)),
      ]);
      this._gh = cfg;
      this._createOwners = (status?.owners || []).filter(o => o.login);
      this._newOwner = this._createOwners[0]?.login || '';
      if (this._createOwners.length) this._remote = 'github';
      if (this._connected) {
        this._source = 'github';
        this._listOwner = this._listAccounts[0]?.account || '';
        this._loadRepos();
      }
    } catch {
      // Without an answer, the plain choices (no remote, a git URL) remain.
    }
  }

  get _appMode() { return this._gh?.mode === 'app'; }

  // Accounts whose repositories can be listed: the App's installations; with
  // a token, one list of everything it can see (no account choice).
  get _listAccounts() { return this._appMode ? (this._gh?.installations || []) : []; }

  get _connected() {
    if (!this._gh) return false;
    return this._appMode ? this._listAccounts.length > 0 : !!this._gh.pat?.configured;
  }

  async _loadRepos() {
    this._reposLoading = true;
    this._reposError = '';
    this._picked = null;
    const owner = this._appMode ? this._listOwner : '';
    try {
      const res = await fetch(`/api/github/repos${owner ? `?owner=${encodeURIComponent(owner)}` : ''}`);
      const data = await res.json().catch(() => ({}));
      if (owner !== (this._appMode ? this._listOwner : '')) return; // switched meanwhile
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      this._repos = data.repos || [];
    } catch (err) {
      this._repos = [];
      this._reposError = err.message;
    } finally {
      this._reposLoading = false;
    }
  }

  // Settings, at its GitHub section (the top bar owns the dialog).
  _openGithubSettings() {
    this.renderRoot.querySelector('loop-top-bar')?.openSettings('github');
  }

  _setName(value) {
    this._name = value;
    this._nameEdited = true;
    if (!this._repoNameEdited) this._repoName = slug(value);
  }

  // The project name follows the chosen repository until it's typed in.
  _suggestName(value) {
    if (!this._nameEdited) this._name = value;
  }

  _nameFromUrl(url) {
    const parts = (url || '').replace(/\.git$/, '').replace(/\/$/, '').split(/[/:]/).filter(Boolean);
    return parts[parts.length - 1] || '';
  }

  _pick(repo) {
    this._picked = repo;
    this._suggestName(repo.name);
  }

  get _filteredRepos() {
    const q = this._filter.trim().toLowerCase();
    return q ? this._repos.filter(r => r.fullName.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)) : this._repos;
  }

  // What Create would do, or why it can't yet.
  get _blocker() {
    if (!this._name.trim()) return 'name';
    if (this._kind === 'new' && this._remote === 'github' && (!this._newOwner || !this._repoName.trim())) return 'repo';
    if (this._kind === 'existing' && this._source === 'github' && !this._picked) return 'pick';
    if (this._kind === 'existing' && this._source === 'url' && !this._url.trim()) return 'url';
    return null;
  }

  async _submit() {
    if (this._blocker) return;
    this._error = '';
    if (this._kind === 'new') {
      if (this._remote === 'none') return this._createProject({ repo: '', template: this._template });
      this._creatingRepo = true;
      try {
        const res = await fetch('/api/github/repos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: this._repoName.trim(), private: this._private, owner: this._newOwner }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Couldn\'t create the repository.');
        this._creatingRepo = false;
        return this._createProject({ repo: data.url, template: this._template });
      } catch (err) {
        this._error = err.message;
        this._creatingRepo = false;
        return;
      }
    }
    const repo = this._source === 'github' ? this._picked.cloneUrl : this._url.trim();
    const branch = this._branch.trim() || (this._source === 'github' ? this._picked.defaultBranch : '') || 'main';
    return this._createProject({ repo, branch, setupCmd: this._setupCmd.trim(), template: 'blank' });
  }

  async _createProject({ repo, branch = 'main', setupCmd = '', template = 'blank' }) {
    this._submitting = true;
    try {
      const res = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: this._name.trim(), repo, branch, template, setupCmd }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to create project');
      }
      let project = await res.json();

      // Creation returns immediately while the clone runs in the background.
      // Wait for it to finish so a clone failure is shown here rather than
      // after we've already navigated to a broken project.
      if (project.status === 'cloning') {
        this._cloning = true;
        project = await this._waitForClone(project.id);
        if (project.status === 'error') {
          this._error = project.statusError || 'Failed to clone the repository. Check the server logs.';
          // Remove the half-created project so the user can retry with the
          // same name.
          await this._deleteFailedProject(project.id);
          return;
        }
      }

      this.dispatchEvent(new CustomEvent('project-created', {
        detail: { project },
        bubbles: true,
        composed: true,
      }));
    } catch (err) {
      this._error = err.message;
    } finally {
      this._submitting = false;
      this._cloning = false;
    }
  }

  // Best-effort cleanup of a project whose clone failed, so we never leave a
  // half-created project behind (and the user can retry with the same name).
  async _deleteFailedProject(id) {
    try {
      await fetch(`/api/projects/${id}`, { method: 'DELETE' });
    } catch {
      // Nothing actionable if cleanup fails; the error is already shown.
    }
  }

  // Poll the project until its status leaves 'cloning'. Returns the final
  // project (status 'idle' on success, 'error' on failure). Gives up after
  // ~5 minutes and reports an error rather than waiting forever.
  async _waitForClone(id) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        const res = await fetch(`/api/projects/${id}`);
        if (!res.ok) return { status: 'error', statusError: 'Project disappeared during clone.' };
        const project = await res.json();
        if (project.status !== 'cloning') return project;
      } catch {
        // Transient fetch error — keep polling until the deadline.
      }
    }
    return { status: 'error', statusError: 'Timed out waiting for the repository to clone.' };
  }

  _cancel() {
    this.dispatchEvent(new CustomEvent('navigate-home', { bubbles: true, composed: true }));
  }

  _selectTemplate(id) {
    this._template = id;
    this._templateOpen = false;
  }

  _templateLabel() {
    return this._templates.find(t => t.id === this._template)?.name || 'Blank workspace';
  }

  _seg(options, value, onPick, { size = 'small' } = {}) {
    return html`
      <div class="segmented ${size}" role="radiogroup">
        ${options.map(o => html`
          <button class="seg ${value === o.value ? 'active' : ''}" role="radio" aria-checked=${value === o.value}
            ?disabled=${o.disabled} title=${o.title || ''} @click=${() => onPick(o.value)}>${o.label}</button>
        `)}
      </div>
    `;
  }

  _connectHint(what) {
    return html`
      <div class="field-hint">
        ${what} needs GitHub.
        <button class="link-btn" @click=${this._openGithubSettings}>Connect GitHub in Settings</button>
      </div>
    `;
  }

  _renderTemplate() {
    return html`
      <div class="field">
        <label>Template</label>
        <div class="dropdown-wrap">
          <button class="dropdown-trigger ${this._templateOpen ? 'open' : ''}" @click=${() => { this._templateOpen = !this._templateOpen; }}>
            <span>${this._templateLabel()}</span>
            <span class="dropdown-chevron ${this._templateOpen ? 'open' : ''}">${iconChevronDown}</span>
          </button>
          ${this._templateOpen ? html`
            <div class="dropdown-menu">
              ${this._templates.map(t => html`
                <div class="dropdown-item ${this._template === t.id ? 'selected' : ''}" @click=${() => this._selectTemplate(t.id)}>
                  <span>${t.name}</span>
                  ${this._template === t.id ? html`<span class="dropdown-check">${iconCheck}</span>` : ''}
                </div>
              `)}
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }

  _renderNew() {
    const canCreate = this._createOwners.length > 0;
    return html`
      <div class="field">
        <label>Project name</label>
        <input type="text" placeholder="my-project" .value=${this._name} @input=${e => this._setName(e.target.value)} />
      </div>
      ${this._renderTemplate()}
      <div class="field">
        <label>Repository</label>
        ${this._seg([
          { value: 'github', label: 'New on GitHub', disabled: !canCreate },
          { value: 'none', label: 'No remote' },
        ], this._remote, v => { this._remote = v; })}
        ${this._remote === 'github' ? html`
          <div class="repo-line">
            <select aria-label="Owner" .value=${this._newOwner} @change=${e => { this._newOwner = e.target.value; }}>
              ${this._createOwners.map(o => html`<option value=${o.login} ?selected=${o.login === this._newOwner}>${o.login}</option>`)}
            </select>
            <span class="slash">/</span>
            <input type="text" aria-label="Repository name" placeholder="my-project" .value=${this._repoName}
              @input=${e => { this._repoName = e.target.value; this._repoNameEdited = true; }} />
            <select class="visibility" aria-label="Visibility" @change=${e => { this._private = e.target.value === 'private'; }}>
              <option value="private" ?selected=${this._private}>Private</option>
              <option value="public" ?selected=${!this._private}>Public</option>
            </select>
          </div>
        ` : !canCreate ? (this._connected
          ? html`<div class="field-hint">None of your GitHub accounts here allows creating repositories. <button class="link-btn" @click=${this._openGithubSettings}>GitHub settings</button></div>`
          : this._connectHint('A new GitHub repository'))
          : html`<div class="field-hint">The project stays on this Loop; you can add a remote later.</div>`}
      </div>
    `;
  }

  _renderRepoList() {
    const accounts = this._listAccounts;
    const current = accounts.find(a => a.account === this._listOwner);
    const repos = this._filteredRepos;
    return html`
      <div class="search-line">
        ${accounts.length ? html`
          <select aria-label="Account" @change=${e => { this._listOwner = e.target.value; this._filter = ''; this._loadRepos(); }}>
            ${accounts.map(a => html`<option value=${a.account} ?selected=${a.account === this._listOwner}>${a.account}</option>`)}
          </select>
        ` : ''}
        <input type="text" placeholder="Search repositories…" .value=${this._filter} @input=${e => { this._filter = e.target.value; }} />
      </div>
      <div class="repo-list" role="listbox" aria-label="Repositories">
        ${this._reposLoading ? html`<div class="repo-empty">Loading repositories…</div>`
          : this._reposError ? html`<div class="repo-empty">${this._reposError}</div>`
          : !repos.length ? html`<div class="repo-empty">${this._filter ? 'No repositories match.' : 'No repositories here yet.'}</div>`
          : repos.map(r => html`
            <button class="repo-row ${this._picked?.fullName === r.fullName ? 'selected' : ''}" role="option"
              aria-selected=${this._picked?.fullName === r.fullName} title=${r.description || r.fullName} @click=${() => this._pick(r)}>
              <span class="repo-name">${this._appMode ? r.name : html`<span class="repo-owner">${r.owner}/</span>${r.name}`}</span>
              ${r.private ? html`<span class="repo-lock">Private</span>` : ''}
              <span class="repo-meta">${ago(r.pushedAt)}</span>
            </button>
          `)}
      </div>
      ${current?.manageUrl ? html`
        <div class="field-hint">Missing a repository? <a href=${current.manageUrl} target="_blank" rel="noopener">Adjust GitHub access ↗</a></div>
      ` : ''}
    `;
  }

  _renderExisting() {
    return html`
      <div class="field">
        <label>Repository</label>
        ${this._seg([
          { value: 'github', label: 'GitHub', disabled: !this._connected },
          { value: 'url', label: 'Git URL' },
        ], this._source, v => { this._source = v; if (v === 'github' && !this._repos.length && !this._reposLoading) this._loadRepos(); })}
        ${this._source === 'github' ? this._renderRepoList() : html`
          <input type="url" placeholder="https://github.com/user/my-project.git" .value=${this._url}
            @input=${e => { this._url = e.target.value; this._suggestName(this._nameFromUrl(this._url)); }} />
          ${!this._connected ? this._connectHint('Choosing from your repositories') : ''}
        `}
      </div>
      <div class="field">
        <label>Project name</label>
        <input type="text" placeholder="my-project" .value=${this._name}
          @input=${e => { this._name = e.target.value; this._nameEdited = !!e.target.value; }} />
      </div>
      <button class="advanced-toggle ${this._showAdvanced ? 'open' : ''}" @click=${() => { this._showAdvanced = !this._showAdvanced; }}>
        ${iconChevronDown}
        More options
      </button>
      ${this._showAdvanced ? html`
        <div class="advanced-fields">
          <div class="field">
            <label>Branch</label>
            <input type="text" placeholder=${this._picked?.defaultBranch || 'main'} .value=${this._branch} @input=${e => { this._branch = e.target.value; }} />
          </div>
          <div class="field">
            <label>Setup command <span class="label-hint">(run after clone)</span></label>
            <input type="text" placeholder="npm install" .value=${this._setupCmd} @input=${e => { this._setupCmd = e.target.value; }} />
          </div>
        </div>
      ` : ''}
    `;
  }

  render() {
    const busy = this._submitting || this._creatingRepo;
    const label = this._creatingRepo ? 'Creating repository…'
      : this._cloning ? 'Cloning repository…'
      : this._submitting ? 'Creating project…'
      : this._kind === 'existing' ? 'Import repository' : 'Create project';
    return html`
      <loop-top-bar homeLink></loop-top-bar>
      <div class="content">
        <div class="form-card">
          <button class="back-link" @click=${this._cancel}>
            ${iconArrowLeft}
            Back to projects
          </button>
          <div class="form-title">New project</div>
          <div class="form-subtitle">Start something new, or bring a repository you already have.</div>
          ${this._seg([
            { value: 'new', label: 'New project' },
            { value: 'existing', label: 'Existing repository' },
          ], this._kind, v => { this._kind = v; this._error = ''; }, { size: 'big' })}
          ${this._kind === 'new' ? this._renderNew() : this._renderExisting()}
          ${this._error ? html`<div class="error-msg">${this._error}</div>` : ''}
          <div class="form-actions">
            <button class="btn-primary" ?disabled=${busy || !!this._blocker} @click=${this._submit}>${label}</button>
            <button class="btn-ghost" @click=${this._cancel}>Cancel</button>
          </div>
        </div>
      </div>
    `;
  }
}

customElements.define('loop-new-project-screen', LoopNewProjectScreen);
