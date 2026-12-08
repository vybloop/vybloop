import { LitElement, html, css } from 'lit';

// What an open page does about Loop being upgraded under it:
//   - it tells Loop when someone is using it, at most once a minute, so whoever
//     runs Loop can pick a quiet moment (backend/src/activity.js). An open page
//     nobody touches says nothing;
//   - once Loop serves a newer page than this one, it offers to reload.

const USE_MS = 60_000;
const CHECK_MS = 60_000;
// This page's script, as GET /api/version names it.
const MINE = new URL(import.meta.url).pathname;

class LoopUpdateNotice extends LitElement {
  static properties = {
    _page: { state: true },      // what Loop serves now, if it isn't this page
    _dismissed: { state: true }, // the one the user doesn't want to hear about
  };

  static styles = css`
    .card {
      position: fixed; right: 16px; bottom: 16px; z-index: 900; max-width: calc(100vw - 32px); box-sizing: border-box;
      display: flex; align-items: center; gap: 10px; padding: 10px 10px 10px 16px;
      background: var(--bg-2); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: 0 8px 24px oklch(0 0 0 / 0.45);
      font-family: var(--font-sans); font-size: 13px; color: var(--fg-0);
    }
    button {
      height: 32px; padding: 0 12px; font: inherit; border-radius: var(--radius-sm); cursor: pointer;
      border: 1px solid var(--line); background: transparent; color: var(--fg-1);
    }
    button:hover { background: var(--bg-3); color: var(--fg-0); }
  `;

  connectedCallback() {
    super.connectedCallback();
    this._used = 0;
    this._onUse = () => {
      if (Date.now() - this._used < USE_MS) return;
      this._used = Date.now();
      fetch('/api/active', { method: 'POST' }).catch(() => {});
    };
    for (const e of ['pointerdown', 'keydown', 'wheel']) window.addEventListener(e, this._onUse, { capture: true, passive: true });
    this._check = this._check.bind(this);
    document.addEventListener('visibilitychange', this._check);
    this._timer = setInterval(this._check, CHECK_MS);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    for (const e of ['pointerdown', 'keydown', 'wheel']) window.removeEventListener(e, this._onUse, { capture: true });
    document.removeEventListener('visibilitychange', this._check);
    clearInterval(this._timer);
  }

  async _check() {
    // Only a built page has a name of its own.
    if (document.visibilityState !== 'visible' || !MINE.startsWith('/assets/')) return;
    try {
      const res = await fetch('/api/version');
      const { page } = res.ok ? await res.json() : {};
      if (page) this._page = page === MINE ? null : page;
    } catch { /* restarting, or a Loop without it */ }
  }

  render() {
    if (!this._page || this._page === this._dismissed) return '';
    return html`
      <div class="card" role="status">
        <span>Loop was updated.</span>
        <button @click=${() => window.location.reload()}>Reload</button>
        <button @click=${() => { this._dismissed = this._page; }}>Dismiss</button>
      </div>`;
  }
}

customElements.define('loop-update-notice', LoopUpdateNotice);
