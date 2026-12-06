import { css, html, svg } from 'lit';

// What the project's pages (Logs, Metrics, Release, Setup) share: the choices
// that carry over between Logs and Metrics, time formatting, and styles.

export const RANGES = [['1h', '1 hour'], ['6h', '6 hours'], ['24h', '24 hours'], ['7d', '7 days']];
export const SPAN_MS = { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 86400_000, '7d': 7 * 86400_000 };
export const rangeLabel = r => RANGES.find(([id]) => id === r)?.[1] ?? '';
export const APPS = [['dev', 'Dev'], ['release', 'Release']];

// GET /api/config, once per page: which of these this Loop has.
let config = null;
export function loopConfig() {
  config ??= fetch('/api/config').then(r => (r.ok ? r.json() : {})).catch(() => ({}));
  return config;
}

// The user's choice of app and time, for Logs and Metrics of every project.
const KEY = 'loop.views';
export function savedChoice() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY)) || {};
    return { app: s.app === 'release' ? 'release' : 'dev', range: s.range in SPAN_MS ? s.range : 'live' };
  } catch {
    return { app: 'dev', range: 'live' };
  }
}
export function saveChoice({ app, range }) {
  try { localStorage.setItem(KEY, JSON.stringify({ app, range })); } catch { /* private mode */ }
}

const p2 = n => String(n).padStart(2, '0');
export const hms = d => `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
export const hm = d => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
const day = d => d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

// A line's time: the clock today, with the date before that.
export function lineTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toDateString() === new Date().toDateString() ? hms(d) : `${day(d)} ${hms(d)}`;
}
// A chart's tick.
export function tickTime(ms, range) {
  const d = new Date(ms);
  if (range === '7d') return `${day(d)} ${hm(d)}`;
  // Yesterday's, on a chart of the last day.
  return d.toDateString() === new Date().toDateString() ? hm(d) : `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${hm(d)}`;
}
export function whenText(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toDateString() === new Date().toDateString() ? `${hm(d)} today` : `${day(d)}, ${hm(d)}`;
}

// What an entry the agent showed is called (backend/src/shared-files.js).
export function shownTitle(e) {
  if (!e.view) return e.name;
  const app = e.view.kind === 'release' ? 'release' : 'dev';
  const what = e.kind === 'logs' ? e.view.q && `“${e.view.q}”` : e.view.name;
  return `${e.kind === 'logs' ? 'Logs' : 'Metrics'}: ${app}${what ? `, ${what}` : ''}`;
}

// Releases that went live in [from, to] (ms), with their place in it (0-1).
export function releaseMarks(summary, from, to) {
  return (summary?.releases ?? []).filter(r => r.status === 'deployed')
    .map(r => ({ n: r.n, at: Date.parse(r.liveAt ?? r.createdAt), subject: r.subject }))
    .filter(r => r.at >= from && r.at <= to)
    .map(r => ({ ...r, x: (r.at - from) / (to - from) }));
}

// The marks over a chart. The newest is spelled out; the rest are numbers,
// and one too close to its neighbour has none (the line and title stay).
export function renderMarks(marks) {
  let last = Infinity;
  return marks.map((m, i) => {
    const label = i === 0 ? `Release ${m.n}` : String(m.n);
    const room = last - m.x > (i === 1 ? 0.12 : 0.05);
    if (room) last = m.x;
    const side = m.x < 0.5 ? `left:calc(${(m.x * 100).toFixed(2)}% + 3px)` : `right:calc(${((1 - m.x) * 100).toFixed(2)}% + 3px)`;
    return html`<div class="mark" style="left:${(m.x * 100).toFixed(2)}%" title=${`Release ${m.n} went live: ${m.subject || ''}`}></div>
      ${room ? html`<div class="mark-label" style=${side}>${label}</div>` : ''}`;
  });
}

export function segmented(label, options, value, pick) {
  return html`<div class="segmented" role="group" aria-label=${label}>
    ${options.map(([id, text, title]) => html`<button class=${id === value ? 'active' : ''} aria-pressed=${id === value}
      title=${title ?? ''} @click=${() => pick(id)}>${text}</button>`)}
  </div>`;
}

const icon = d => svg`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${d}></path></svg>`;
export const PAGES = {
  work: ['Work', icon('M4 5h16v14H4zM8 10l3 2.5L8 15M13 15h3')],
  logs: ['Logs', icon('M4 6h16M4 10.5h11M4 15h16M4 19.5h8')],
  metrics: ['Metrics', icon('M4 4v16h16M8 15l3.5-5 3 3L20 7')],
  release: ['Release', icon('M12 20V6M6 11.5 12 5l6 6.5M5 20h14')],
  setup: ['Setup', icon('M4 7h9M17 7h3M4 17h3M11 17h9M15 4.8v4.4M9 14.8v4.4')],
};

export const viewStyles = css`
  :host { font-family: var(--font-sans); font-size: 13px; line-height: 1.45; color: var(--fg-1); }
  *, *::before, *::after { box-sizing: border-box; }
  h1, h2, h3, p, fieldset, legend { margin: 0; padding: 0; border: 0; }
  h1 { font-size: 17px; font-weight: 600; color: var(--fg-0); }
  h2, legend { font-size: 14px; font-weight: 600; color: var(--fg-0); }
  .muted { color: var(--fg-2); }
  .err { color: var(--del); overflow-wrap: anywhere; }
  .mono, code { font-family: var(--font-mono); font-size: 12px; }
  .grow { flex: 1; }
  a { color: var(--accent); }
  .btn {
    height: 32px; padding: 0 12px; border-radius: var(--radius-sm); border: 1px solid var(--line);
    background: transparent; color: var(--fg-1); font: inherit; cursor: pointer; white-space: nowrap;
    display: inline-flex; align-items: center; gap: 6px; text-decoration: none;
  }
  .btn:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
  .btn.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; font-weight: 600; }
  .btn.primary:hover:not(:disabled) { background: var(--accent); color: var(--accent-fg); filter: brightness(1.08); }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .link {
    border: 0; background: transparent; color: var(--fg-1); font: inherit; cursor: pointer; padding: 2px 0;
    text-decoration: underline; text-underline-offset: 3px;
  }
  .link:hover { color: var(--fg-0); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .segmented { display: flex; border: 1px solid var(--line); border-radius: var(--radius-sm); overflow: hidden; flex: none; }
  .segmented button {
    height: 30px; border: 0; background: transparent; color: var(--fg-2); font: inherit; padding: 0 10px; cursor: pointer;
  }
  .segmented button:hover { color: var(--fg-0); }
  .segmented button.active { background: var(--line); color: var(--fg-0); }
  input[type=search], input[type=text], textarea {
    border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--bg-0); color: var(--fg-0);
    font: inherit; padding: 0 10px; min-width: 0;
  }
  input[type=search], input[type=text] { height: 32px; }
  textarea { padding: 8px 12px; resize: vertical; width: 100%; }
  input[type=radio], input[type=checkbox] { accent-color: var(--accent); color-scheme: dark; }
  /* Their labels go above the plot, which leaves 16px for them. */
  .mark { position: absolute; top: -14px; bottom: 0; width: 0; border-left: 1px dashed var(--fg-2); }
  .mark-label {
    position: absolute; top: -17px; font-size: 11.5px; line-height: 1.3; color: var(--fg-1);
    padding: 0 3px; white-space: nowrap; pointer-events: none;
  }
  .notice {
    display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: center; padding: 8px 12px; color: var(--fg-1);
    background: var(--bg-2); border-radius: var(--radius-sm);
  }
  .page-head { padding: 16px 24px 0; background: var(--bg-1); border-bottom: 1px solid var(--line-soft); flex: none; }
  .tabs { display: flex; gap: 4px; margin: 12px 0 0 -10px; overflow-x: auto; scrollbar-width: none; }
  .tabs button {
    height: 38px; flex: none; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--fg-2);
    font: inherit; font-weight: 500; padding: 2px 10px 0; cursor: pointer;
  }
  .tabs button:hover { color: var(--fg-0); }
  .tabs button[aria-selected=true] { color: var(--fg-0); border-bottom-color: var(--accent); }
  @media (max-width: 768px) {
    .page-head { padding: 12px 16px 0; }
    .btn, input[type=search], input[type=text] { height: 40px; }
    .segmented button { height: 38px; }
    input, textarea, select { font-size: 16px !important; }
  }
`;

export function tabBar(tabs, value, pick) {
  return html`<div class="tabs" role="tablist">${tabs.map(([id, label]) => html`
    <button role="tab" aria-selected=${id === value} @click=${() => pick(id)}>${label}</button>`)}</div>`;
}
