import { LitElement, html, css } from 'lit';

// A terminal's sandbox while it isn't there yet: how far its start is, why it
// failed, or that it was stopped (statuses: backend/src/session-start.js). The
// project screen lays it over the terminal until the session is ready, so
// nobody looks at an empty one. `output`: the terminal shows instead, with
// this as a bar under it.
//
// Events: retry, running (open "What's running"), output (show or hide the
// terminal's output).

const STEPS = {
  repo: 'Waiting for the project files',
  agents: 'Installing the coding agents',
  prepare: 'Preparing',
  builder: 'Starting the image builder',
  build: 'Building tools',
  wait: 'Waiting for the previous sandbox to stop',
  room: 'Making room',
  start: 'Starting the sandbox',
};
const NOTES = {
  agents: 'This can take a few minutes.',
  build: 'This can take a few minutes if the tools have changed.',
};
const DETAILS = {
  pull: 'Downloading image',
  capacity: 'The service is too busy right now. Try back in a few minutes.',
};

// The next value of a terminal's start, from a status the server sent: the
// status and, while it's starting, the steps so far.
export function nextStart(prev, status) {
  if (status.state !== 'starting') return status;
  const before = prev?.state === 'starting' ? prev : { steps: [] };
  // Back at a step already done: a start from the beginning. Making room comes
  // before the start it's for.
  if (status.step === 'room') return { ...status, steps: [...before.steps.filter(s => s !== 'start' && s !== 'room'), 'room'] };
  const i = before.steps.indexOf(status.step);
  const steps = i === -1 ? [...before.steps, status.step] : before.steps.slice(0, i + 1);
  return { ...status, steps };
}

class LoopSandboxStart extends LitElement {
  static properties = {
    status: { attribute: false }, // nextStart()'s; null: not connected yet
    kind: { type: String },       // agent | shell
    agent: { type: String },      // the agent's name
    output: { type: Boolean, reflect: true },
  };

  static styles = css`
    :host {
      position: absolute; inset: 0; z-index: 5; display: flex; overflow: auto; background: var(--bg-0);
      font-family: var(--font-sans); line-height: 1.5; color: var(--fg-1);
    }
    :host([output]) { inset: auto 0 0 0; background: var(--bg-1); border-top: 1px solid var(--line); }
    .box { margin: auto; padding: 24px; width: 100%; max-width: 440px; box-sizing: border-box; display: flex; flex-direction: column; gap: 16px; }
    .bar { flex: 1; display: flex; align-items: center; gap: 10px; padding: 8px 14px; font-size: 13px; min-width: 0; }
    .bar span:nth-child(2) { flex: 1; min-width: 0; }
    h2 { margin: 0; font-size: 17px; font-weight: 600; color: var(--fg-0); }
    p { margin: 0; font-size: 14px; overflow-wrap: anywhere; }
    ol { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; font-size: 14px; }
    li { display: flex; gap: 10px; color: var(--fg-2); }
    li.now { color: var(--fg-0); }
    li small { display: block; font-size: 13px; color: var(--fg-2); }
    .mark { flex: none; width: 16px; height: 21px; display: flex; align-items: center; justify-content: center; color: var(--add); }
    .spin { width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--line); border-top-color: var(--accent); animation: spin 0.9s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spin { animation-duration: 4s; } }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; }
    button {
      min-height: 34px; padding: 0 14px; font: 500 13px var(--font-sans); border-radius: var(--radius-sm); cursor: pointer;
      border: 1px solid var(--line); background: transparent; color: var(--fg-1);
    }
    button:hover { background: var(--bg-3); color: var(--fg-0); }
    button.main { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
    button.main:hover { filter: brightness(1.08); }
    button.link { border: none; padding: 0; min-height: 0; align-self: flex-start; color: var(--fg-2); text-decoration: underline; text-underline-offset: 3px; background: none; }
    button.link:hover { color: var(--fg-0); }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  `;

  _send(name) { this.dispatchEvent(new CustomEvent(name)); }

  _label(step) {
    if (step === 'open') return this.kind === 'shell' ? 'Opening the shell' : `Starting ${this.agent}`;
    return STEPS[step] ?? STEPS.prepare;
  }

  get _title() {
    const s = this.status;
    if (s?.state === 'failed') {
      if (s.reason === 'quota') return 'Your Loop is at its limit';
      if (s.reason === 'capacity') return 'The service is too busy right now';
      return this.kind === 'shell' ? "The shell didn't start" : "The agent didn't start";
    }
    if (s?.state === 'stopped') return this.kind === 'shell' ? 'The shell is stopped' : 'The agent is stopped';
    return this.kind === 'shell' ? 'Getting the shell ready' : 'Getting your agent ready';
  }

  _renderSteps() {
    const { steps, step, detail } = this.status;
    // What's still to come, as far as that's known.
    const ahead = ['start', 'open'].filter(s => !steps.includes(s) && step !== 'open');
    const note = DETAILS[detail] ?? NOTES[step] ?? '';
    return html`<ol>
      ${steps.map(s => html`<li class=${s === step ? 'now' : ''} aria-current=${s === step ? 'step' : 'false'}>
        <span class="mark">${s === step ? html`<span class="spin"></span>` : html`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-label="Done"><path d="m5 13 4 4L19 7"/></svg>`}</span>
        <span>${this._label(s)}${s === step && note ? html`<small>${note}</small>` : ''}</span></li>`)}
      ${ahead.map(s => html`<li><span class="mark"></span><span>${this._label(s)}</span></li>`)}
    </ol>`;
  }

  render() {
    const s = this.status;
    const busy = !s || s.state === 'starting';
    if (this.output) {
      return html`<div class="bar" role="status">${busy ? html`<span class="spin"></span>` : html`<span></span>`}
        <span>${s?.state === 'starting' ? this._label(s.step) : this._title}</span>
        <button @click=${() => this._send('output')}>Hide output</button></div>`;
    }
    if (busy) {
      return html`<div class="box" role="status">
        <h2>${this._title}</h2>
        ${s ? this._renderSteps() : html`<ol><li class="now"><span class="mark"><span class="spin"></span></span><span>Connecting</span></li></ol>`}
        ${s?.step === 'build' ? html`<button class="link" @click=${() => this._send('output')}>Show output</button>` : ''}
      </div>`;
    }
    if (s.state === 'stopped') {
      return html`<div class="box" role="status">
        <h2>${this._title}</h2>
        <p>${s.forRoom ? 'It was idle, and something else needed the room. ' : s.idle ? 'Nothing happened in it for a long time, so Loop stopped it to free its memory. ' : ''}${this.kind === 'shell' ? 'Your files are saved.' : 'Your files and conversation are saved.'}</p>
        <div class="actions"><button class="main" @click=${() => this._send('retry')}>${this.kind === 'shell' ? 'Start the shell' : 'Start the agent'}</button></div>
      </div>`;
    }
    const quota = s.reason === 'quota';
    return html`<div class="box" role="alert">
      <h2>${this._title}</h2>
      <p>${quota ? `There's no room left to start ${this.kind === 'shell' ? 'this shell' : 'this agent'}. Stop something you don't need, then try again.`
        : s.reason === 'capacity' ? 'Wait a few minutes and try again.' : s.message}</p>
      <div class="actions">
        ${quota ? html`<button class="main" @click=${() => this._send('running')}>See what's running</button>` : ''}
        <button class=${quota ? '' : 'main'} @click=${() => this._send('retry')}>Try again</button>
      </div>
      ${quota || s.reason === 'capacity' ? '' : html`<button class="link" @click=${() => this._send('output')}>Show output</button>`}
    </div>`;
  }
}

customElements.define('loop-sandbox-start', LoopSandboxStart);
