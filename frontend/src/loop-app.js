import { LitElement, html, css } from 'lit';
import './loop-top-bar.js';
import './loop-home-screen.js';
import './loop-new-project-screen.js';
import './loop-project-screen.js';
import './loop-welcome-screen.js';
import './loop-update-notice.js';
import { tipsAfter } from './loop-tip.js';

class LoopApp extends LitElement {
  static properties = {
    _route: { state: true },
    _projectId: { state: true },
    _projects: { state: true },
    _agentChosen: { state: true }, // null: not known yet
    _tips: { state: true }, // the new-user pointers still to show (loop-tip.js)
  };

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      height: 100vh;
      height: 100dvh; /* see global.css */
      background: var(--bg-0);
      color: var(--fg-0);
      font-family: var(--font-sans);
    }
    .screen {
      display: flex;
      flex-direction: column;
      flex: 1;
      overflow: hidden;
      height: 100%;
    }
  `;

  constructor() {
    super();
    this._route = 'home';
    this._projectId = null;
    this._projects = [];
    this._agentChosen = null;
    this._tips = [];
    this._onPopState = this._onPopState.bind(this);
  }

  connectedCallback() {
    super.connectedCallback();
    this._fetchProjects();
    this._fetchAgentChosen();
    this._applyLocation(window.location, false);
    window.addEventListener('popstate', this._onPopState);

    // The project screen relays status/compose off its own /events stream.
    // Opening a second EventSource on the same endpoint here cost a permanent
    // slot in the browser's six-connections-per-origin budget for no new data,
    // which is what left shared images stuck "loading" until a refresh.
    const patchProject = (e) => {
      const { id, ...patch } = e.detail;
      this._projects = this._projects.map(p => p.id === id ? { ...p, ...patch } : p);
    };
    this.addEventListener('project-runtime', patchProject);
    // Persisted edits made elsewhere (e.g. the home screen moving a project into a folder).
    this.addEventListener('project-updated', patchProject);
    this.addEventListener('agent-chosen', () => { this._agentChosen = true; });
    this.addEventListener('tip-done', e => this._tipDone(e.detail.id));
    this.addEventListener('navigate-new', () => { this._tipDone('new'); this._navigate('new', null); });
    this.addEventListener('navigate-home', () => this._navigate('home', null));
    this.addEventListener('navigate-project', (e) => this._navigate('project', e.detail.id));
    this.addEventListener('project-created', (e) => {
      this._projects = [...this._projects, e.detail.project];
      this._navigate('project', e.detail.project.id);
    });
    this.addEventListener('project-deleted', (e) => {
      // Deleting a project deletes its workstreams too.
      this._projects = this._projects.filter(p => p.id !== e.detail.id && p.parentId !== e.detail.id);
      if (e.detail.stay) return;
      this._navigate('home', null);
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('popstate', this._onPopState);
  }

  _applyLocation(location, push) {
    const path = location.pathname;
    let route, projectId = null;
    if (path === '/new') {
      route = 'new';
    } else if (path.startsWith('/project/')) {
      route = 'project';
      // /project/<projectId> is the default workstream;
      // /project/<projectId>/<workstream> maps to the composite id used everywhere.
      const [base, workstream] = path.slice('/project/'.length).split('/').filter(Boolean);
      projectId = workstream ? `${base}--${workstream}` : base || null;
    } else {
      route = 'home';
    }
    if (push) {
      window.history.pushState({ route, projectId }, '', this._routeToPath(route, projectId));
    }
    this._route = route;
    this._projectId = projectId;
    if (route === 'project' && projectId) {
      this._fetchProject(projectId);
    }
  }

  _routeToPath(route, projectId) {
    if (route === 'new') return '/new';
    if (route === 'project') {
      // Composite workstream ids ("<project>--<workstream>") render as two path
      // segments. Plain project ids never contain '--' (slugify collapses runs
      // of '-'), so splitting on the first occurrence is unambiguous.
      const sep = projectId.indexOf('--');
      if (sep === -1) return `/project/${projectId}`;
      return `/project/${projectId.slice(0, sep)}/${projectId.slice(sep + 2)}`;
    }
    return '/';
  }

  _navigate(route, projectId) {
    window.history.pushState({ route, projectId }, '', this._routeToPath(route, projectId));
    this._route = route;
    this._projectId = projectId;
    if (route === 'project' && projectId) {
      this._fetchProject(projectId);
    }
  }

  async _fetchProject(projectId) {
    try {
      const res = await fetch(`/api/projects/${projectId}`);
      if (res.ok) {
        const project = await res.json();
        // Append when unknown — e.g. a deep link, or a workstream created in
        // another tab — so the project screen isn't stuck on "Loading…".
        this._projects = this._projects.some(p => p.id === projectId)
          ? this._projects.map(p => p.id === projectId ? project : p)
          : [...this._projects, project];
      }
    } catch (e) {
      console.warn('Could not fetch project', e);
    }
  }

  _onPopState(e) {
    this._applyLocation(window.location, false);
  }

  // A new user picks an agent first (loop-welcome-screen.js). If the config
  // can't be read, don't stand in the way.
  async _fetchAgentChosen() {
    let chosen = true;
    let config = null;
    try {
      const res = await fetch('/api/config');
      if (res.ok) config = await res.json();
      chosen = config?.agentChosen !== false;
    } catch {}
    this._config = config;
    this._tips = config?.tips ?? [];
    this._agentChosen = chosen;
  }

  _tipDone(id) {
    const tips = tipsAfter(this._tips, id);
    if (tips.length === this._tips.length) return;
    this._tips = tips;
    fetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tips }),
    }).catch(() => {}); // it shows again at the next page load
  }

  async _fetchProjects() {
    try {
      const res = await fetch('/api/projects');
      if (res.ok) {
        this._projects = await res.json();
      }
    } catch (e) {
      console.warn('Could not fetch projects from API, using empty list', e);
    }
  }

  get _currentProject() {
    return this._projects.find(p => p.id === this._projectId) || null;
  }

  render() {
    return html`
      <div class="screen">
        ${this._route !== 'project' && !this._agentChosen ? (this._agentChosen === null ? '' : html`
          <loop-welcome-screen .config=${this._config}></loop-welcome-screen>
        `) : this._route === 'home' ? html`
          <loop-home-screen .projects=${this._projects} .tips=${this._tips}></loop-home-screen>
        ` : this._route === 'new' ? html`
          <loop-new-project-screen></loop-new-project-screen>
        ` : this._route === 'project' ? html`
          <loop-project-screen .project=${this._currentProject} .tips=${this._tips}></loop-project-screen>
        ` : ''}
      </div>
      <loop-update-notice></loop-update-notice>
    `;
  }
}

customElements.define('loop-app', LoopApp);
