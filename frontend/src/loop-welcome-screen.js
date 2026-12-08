import { LitElement, html, css } from 'lit';
import './loop-top-bar.js';
import { offered } from './agents.js';

// The first thing a new user sees: which coding agent to use. loop-app shows
// it instead of the home and new-project screens while the config's
// `agentChosen` is false. The default agent (Claude Code, where it's offered)
// is already picked, so Continue is enough. Sends `agent-chosen`.
class LoopWelcomeScreen extends LitElement {
  static properties = {
    config: { attribute: false },
    _picked: { state: true },
    _saving: { state: true },
    _error: { state: true },
  };

  static styles = css`
    :host { display: flex; flex-direction: column; flex: 1; min-height: 0; background: var(--bg-0); }
    .content { flex: 1; overflow-y: auto; padding: 48px 24px; }
    form { max-width: 640px; margin: 0 auto; display: flex; flex-direction: column; gap: 24px; }
    h1 { font-size: 22px; font-weight: 600; color: var(--fg-0); margin: 0 0 6px; }
    p { margin: 0; font-size: 14px; line-height: 1.5; color: var(--fg-2); }
    fieldset { border: none; margin: 0; padding: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    legend { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    label {
      display: flex; gap: 12px; align-items: flex-start; padding: 16px; cursor: pointer;
      background: var(--bg-1); border: 1px solid var(--line-soft); border-radius: var(--radius);
    }
    label:hover { border-color: var(--line); background: var(--bg-2); }
    label:has(input:checked) { border-color: var(--accent); background: var(--accent-soft); }
    label:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
    input { margin: 3px 0 0; accent-color: var(--accent); }
    .name { font-size: 14px; font-weight: 600; color: var(--fg-0); }
    .maker { font-weight: 400; color: var(--fg-2); }
    .account { display: block; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--fg-2); }
    .end { display: flex; align-items: center; justify-content: flex-end; gap: 16px; }
    .err { font-size: 13px; color: var(--del); }
    button {
      padding: 8px 20px; border: none; border-radius: var(--radius); cursor: pointer;
      background: var(--accent); color: var(--accent-fg); font: 600 13px var(--font-sans);
    }
    button:disabled { opacity: 0.5; cursor: default; }
    @media (max-width: 600px) {
      .content { padding: 24px 16px; }
      fieldset { grid-template-columns: 1fr; }
    }
  `;

  constructor() {
    super();
    this._picked = null;
    this._saving = false;
    this._error = '';
  }

  willUpdate() {
    this._picked ??= offered(this.config)[0]?.id ?? null;
  }

  async _submit(e) {
    e.preventDefault();
    if (!this._picked || this._saving) return;
    this._saving = true;
    this._error = '';
    try {
      const res = await fetch('/api/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentCli: this._picked }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.dispatchEvent(new CustomEvent('agent-chosen', { bubbles: true, composed: true }));
    } catch {
      this._error = 'Couldn\'t save your choice. Try again.';
    } finally {
      this._saving = false;
    }
  }

  render() {
    return html`
      <loop-top-bar noMenu></loop-top-bar>
      <div class="content">
        <form @submit=${this._submit}>
          <div>
            <h1>Choose your coding agent</h1>
            <p>It writes the code in your projects. You can always change it later, and use different agents in different projects.</p>
          </div>
          <fieldset>
            <legend>Coding agent</legend>
            ${offered(this.config).map(a => html`
              <label>
                <input type="radio" name="agent" value=${a.id} .checked=${this._picked === a.id} @change=${() => { this._picked = a.id; }}>
                <span><span class="name">${a.label} ${a.maker ? html`<span class="maker">by ${a.maker}</span>` : ''}</span><span class="account">${a.account}</span></span>
              </label>`)}
          </fieldset>
          <p>You'll sign in to it in its terminal when you open your first project.</p>
          <div class="end">
            <span class="err" role="alert">${this._error}</span>
            <button ?disabled=${!this._picked || this._saving}>${this._saving ? 'Saving…' : 'Continue'}</button>
          </div>
        </form>
      </div>`;
  }
}

customElements.define('loop-welcome-screen', LoopWelcomeScreen);
