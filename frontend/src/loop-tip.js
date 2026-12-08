import { LitElement, html, css } from 'lit';

// The pointers that take a new user to a first running app, in order. The
// config's `tips` lists those still to come (loop-app.js keeps it); using a
// control, or a later one, is done with its tip for good.
export const TIPS = {
  new: ['Start here', 'Create your first project. Describe an idea and an agent builds it with you.'],
  run: ['Ready to run', 'You can run your project here to try it out.'],
  open: ['Your app is running', 'Click Dev to open your project.'],
};
// Added to `open` where apps have their own URLs (LOOP_APP_URL_TEMPLATE) and
// so an access list; a host port is open to whoever reaches the host.
const PRIVATE = " It's private until you're ready to share with the world.";
const IDS = Object.keys(TIPS);

// What's left once `id` is done.
export const tipsAfter = (tips, id) => tips.filter(t => IDS.indexOf(t) > IDS.indexOf(id));

// Tell loop-app that `id` is done (the last one: all of them).
export const tipDone = (el, id) => el.dispatchEvent(new CustomEvent('tip-done', { detail: { id }, bubbles: true, composed: true }));

// The ring around the control a tip points at.
export const tipStyles = css`
  .tip-anchor { position: relative; display: flex; }
  .tip-ring { outline: 2px solid var(--accent); outline-offset: 3px; animation: tip-ring 1.8s ease-out 4; }
  @keyframes tip-ring {
    0% { box-shadow: 0 0 0 0 oklch(0.84 0.18 130 / 0.7); }
    70%, 100% { box-shadow: 0 0 0 12px oklch(0.84 0.18 130 / 0); }
  }
  @media (prefers-reduced-motion: reduce) { .tip-ring { animation: none; } }
`;

// One tip, under the control beside it in a .tip-anchor. It never takes the
// focus: the user may be typing to the agent. --tip-arrow: how far the
// arrow is from the right edge. `start`: lined up on the left, no arrow.
class LoopTip extends LitElement {
  static properties = {
    tip: { type: String },
    start: { type: Boolean, reflect: true },
    private: { type: Boolean }, // the app has an access list
  };

  static styles = css`
    :host {
      position: absolute; top: calc(100% + 16px); right: 0; z-index: 50; box-sizing: border-box; width: 296px; padding: 16px;
      display: flex; flex-direction: column; gap: 6px; white-space: normal; cursor: default;
      background: var(--bg-3); border: 1px solid var(--accent); border-radius: var(--radius); box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
      font: 13px/1.5 var(--font-sans); color: var(--fg-1);
    }
    :host([start]) { right: auto; left: 0; max-width: calc(100vw - 24px); }
    .arrow {
      position: absolute; top: -7px; right: var(--tip-arrow, 12px); width: 12px; height: 12px; box-sizing: border-box; transform: rotate(45deg);
      background: var(--bg-3); border: solid var(--accent); border-width: 1px 0 0 1px;
    }
    :host([start]) .arrow { display: none; }
    strong { font-size: 15px; line-height: 1.4; font-weight: 600; color: var(--fg-0); }
    .end { display: flex; align-items: center; justify-content: space-between; margin-top: 4px; font-size: 12px; color: var(--fg-2); }
    button { border: 0; background: none; padding: 6px 0; font: 500 13px var(--font-sans); color: var(--fg-1); cursor: pointer; }
    button:hover { color: var(--fg-0); }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
  `;

  render() {
    const [title, text] = TIPS[this.tip];
    const n = IDS.indexOf(this.tip) + 1;
    return html`
      <div class="arrow"></div>
      <div role="status"><strong>${title}</strong><div>${text}${this.tip === 'open' && this.private ? PRIVATE : ''}</div></div>
      <div class="end">
        <span>${n} of ${IDS.length}</span>
        <button @click=${() => tipDone(this, IDS.at(-1))}>${n === IDS.length ? 'Done' : 'Skip tips'}</button>
      </div>`;
  }
}

customElements.define('loop-tip', LoopTip);
