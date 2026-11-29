import { LitElement, html, css } from 'lit';
import { iconClose, iconRefresh } from './icons.js';

// "Stack manifest" dialog, opened from the top-bar menu on a project with a
// compose file. Shows how the k8s runtime runs the stack — the images it builds
// and the Pod it creates — or why it can't (GET /api/projects/:id/stack-manifest),
// and holds the per-project opt-in for `network_mode: host`. Works under the
// podman runtime too, as a "will this run on k3s?" check.
class LoopStackDialog extends LitElement {
  static properties = {
    project: { attribute: false },
    _plan: { state: true },
    _loading: { state: true },
    _error: { state: true },
    _hostNetwork: { state: true },
    _saving: { state: true },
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
      width: 720px;
      max-width: calc(100vw - 32px);
      max-height: calc(100vh - 64px);
      display: flex;
      flex-direction: column;
      box-shadow: 0 8px 32px oklch(0 0 0 / 0.4);
    }
    .head {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 16px 16px 4px 20px;
    }
    .title { flex: 1; font-size: 14px; font-weight: 600; color: var(--fg-0); }
    .hint {
      padding: 0 20px 12px;
      font-size: 12px;
      color: var(--fg-3);
      line-height: 1.5;
      border-bottom: 1px solid var(--line-soft);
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
    .icon-btn:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
    .icon-btn:disabled { opacity: 0.4; cursor: default; }
    .body { overflow-y: auto; padding: 12px 20px 18px; font-size: 13px; color: var(--fg-1); }
    .status { display: flex; align-items: baseline; gap: 8px; margin-bottom: 10px; }
    .ok { color: var(--add); font-weight: 600; }
    .bad { color: var(--del); font-weight: 600; }
    .reason { color: var(--fg-1); word-break: break-word; }
    .warn { color: var(--warn, var(--fg-2)); font-size: 12px; margin: 4px 0; }
    .section {
      margin: 14px 0 6px;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--fg-2);
    }
    .builds { margin: 0; padding-left: 18px; font-size: 12px; color: var(--fg-2); }
    pre {
      margin: 0;
      padding: 10px 12px;
      background: var(--bg-0);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      font-size: 11.5px;
      line-height: 1.45;
      overflow: auto;
      max-height: 46vh;
      color: var(--fg-1);
    }
    label.opt { display: flex; gap: 8px; align-items: flex-start; margin-top: 14px; font-size: 12.5px; cursor: pointer; }
    label.opt span { color: var(--fg-3); }
    .loading, .error { padding: 24px 0; text-align: center; color: var(--fg-3); }
    .error { color: var(--del); }
  `;

  constructor() {
    super();
    this._plan = null;
    this._loading = false;
    this._error = null;
    this._saving = false;
  }

  connectedCallback() {
    super.connectedCallback();
    this._hostNetwork = this.project?.hostNetwork === true;
    this._onKeyDown = (e) => { if (e.key === 'Escape') this._close(); };
    document.addEventListener('keydown', this._onKeyDown);
    this._load();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('keydown', this._onKeyDown);
  }

  _close() {
    this.dispatchEvent(new CustomEvent('close'));
  }

  async _load() {
    this._loading = true;
    this._error = null;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/stack-manifest`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      this._plan = body;
    } catch (err) {
      this._error = err.message;
    } finally {
      this._loading = false;
    }
  }

  async _setHostNetwork(enabled) {
    this._saving = true;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/host-network`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      this._hostNetwork = body.hostNetwork;
      await this._load();
    } catch (err) {
      this._error = err.message;
    } finally {
      this._saving = false;
    }
  }

  _renderPlan() {
    const p = this._plan;
    if (!p) return '';
    return html`
      <div class="status">
        ${p.ok
          ? html`<span class="ok">Runs on k8s</span><span class="reason">${p.pod.spec.containers.length} service(s) in one pod</span>`
          : html`<span class="bad">Can't run on k8s</span><span class="reason">${p.error}</span>`}
      </div>
      ${(p.warnings || []).map(w => html`<div class="warn">Note: ${w}</div>`)}
      ${p.ok && p.builds.length ? html`
        <div class="section">Images built</div>
        <ul class="builds">
          ${p.builds.map(b => html`<li>${b.service}: ${b.context || '.'}/${b.dockerfile}</li>`)}
        </ul>
      ` : ''}
      ${p.ok ? html`
        <div class="section">Pod</div>
        <pre>${JSON.stringify(p.pod, null, 2)}</pre>
      ` : ''}
      <label class="opt">
        <input
          type="checkbox"
          .checked=${this._hostNetwork}
          ?disabled=${this._saving}
          @change=${(e) => this._setHostNetwork(e.target.checked)}
        />
        <div>Allow host networking (<code>network_mode: host</code>) for this project
          <br /><span>The stack then shares the host's network instead of its own, and must listen on HOST_PORT itself. Takes effect on the next Run.</span></div>
      </label>
    `;
  }

  render() {
    return html`
      <div class="overlay" @click=${(e) => e.target === e.currentTarget && this._close()}>
        <div class="box" role="dialog" aria-label="Stack manifest">
          <div class="head">
            <span class="title">Stack manifest — ${this.project?.name}</span>
            <button class="icon-btn" title="Reload" ?disabled=${this._loading} @click=${() => this._load()}>${iconRefresh}</button>
            <button class="icon-btn" title="Close" @click=${() => this._close()}>${iconClose}</button>
          </div>
          <div class="hint">How Loop's k8s runtime runs this project's compose file: the images it builds and the pod it creates, or the reason it can't.</div>
          <div class="body">
            ${this._loading && !this._plan ? html`<div class="loading">Reading the compose file…</div>` : ''}
            ${this._error ? html`<div class="error">${this._error}</div>` : ''}
            ${this._renderPlan()}
          </div>
        </div>
      </div>
    `;
  }
}

customElements.define('loop-stack-dialog', LoopStackDialog);
