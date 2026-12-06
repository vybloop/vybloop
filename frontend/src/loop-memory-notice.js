import { LitElement, html, css } from 'lit';

// Something in the project's sandbox ran out of memory
// (backend/src/memory-notices.js): what was stopped and what wasn't, until
// dismissed. The project screen feeds it from its event stream (memory) and
// puts it under the agent's terminal.

export function formatMemory(bytes) {
  if (!bytes) return '';
  const gib = bytes / 2 ** 30;
  return gib >= 1 ? `${Number(gib.toFixed(1))} GiB` : `${Math.round(bytes / 2 ** 20)} MiB`;
}

// { title, text } for a notice.
export function describeMemoryNotice(n) {
  const limit = formatMemory(n.limit);
  const where = n.session === 'shell' ? 'terminal' : 'agent';
  const again = n.count > 1 ? ` This has happened ${n.count} times.` : '';
  if (n.kind === 'program') {
    const size = formatMemory(n.bytes);
    return {
      title: `Stopped ${n.name} to free memory`,
      text: `${size ? `It was using about ${size}, and the` : 'The'} ${where}'s sandbox was close to its ${limit ? `${limit} ` : ''}limit. `
        + `Everything else kept running${n.agentTold ? ', and the agent will be told why' : ''}.${again}`,
    };
  }
  const next = n.session === 'shell' ? ''
    : n.resumed ? ' The agent\'s conversation was picked up again: ask it to continue.'
      : ' The agent started a new conversation.';
  return {
    title: `The ${where}'s sandbox ran out of memory`,
    text: `It reached its ${limit ? `${limit} ` : ''}limit and was restarted. Your project's files are safe; what was running in it was stopped.${next}${again}`,
  };
}

class LoopMemoryNotice extends LitElement {
  static properties = {
    projectId: { type: String },
    notice: { attribute: false },
  };

  static styles = css`
    :host { display: block; flex: none; }
    .card {
      margin: 8px 12px 12px; background: var(--bg-2); border: 1px solid oklch(0.78 0.16 65 / 0.5); border-radius: var(--radius);
      padding: 12px 14px; font-family: var(--font-sans); display: flex; align-items: flex-start; gap: 12px;
    }
    .body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
    .head { display: flex; flex-wrap: wrap; gap: 2px 10px; align-items: baseline; }
    .title { font-size: 14px; font-weight: 600; color: var(--fg-0); overflow-wrap: anywhere; }
    .at { font-size: 12px; color: var(--fg-2); }
    .text { font-size: 13px; color: var(--fg-1); line-height: 1.45; }
    button {
      flex: none; height: 32px; padding: 0 12px; font-size: 13px; font-family: var(--font-sans); border-radius: var(--radius-sm);
      border: 1px solid var(--line); background: transparent; color: var(--fg-1); cursor: pointer;
    }
    button:hover { background: var(--bg-3); color: var(--fg-0); }
  `;

  async _dismiss() {
    this.dispatchEvent(new CustomEvent('dismiss'));
    await fetch(`/api/projects/${encodeURIComponent(this.projectId)}/memory-notice`, { method: 'DELETE' }).catch(() => {});
  }

  render() {
    if (!this.notice) return '';
    const { title, text } = describeMemoryNotice(this.notice);
    const at = new Date(this.notice.at);
    const today = at.toDateString() === new Date().toDateString();
    return html`
      <div class="card" role="status">
        <div class="body">
          <div class="head"><span class="title">${title}</span><span class="at">${at.toLocaleString([], today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' })}</span></div>
          <div class="text">${text}</div>
        </div>
        <button @click=${this._dismiss}>Dismiss</button>
      </div>`;
  }
}

customElements.define('loop-memory-notice', LoopMemoryNotice);
