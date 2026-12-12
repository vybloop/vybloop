import { LitElement, html, css, unsafeCSS, nothing } from 'lit';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import { keyed } from 'lit/directives/keyed.js';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import './loop-top-bar.js';
import './loop-status-bar.js';
import './loop-logs-view.js';
import './loop-metrics-view.js';
import './loop-release-page.js';
import './loop-setup-page.js';
import { tipDone, tipStyles } from './loop-tip.js';
import './loop-agent-access.js';
import './loop-memory-notice.js';
import './loop-running-dialog.js';
import { nextStart } from './loop-sandbox-start.js';
import { AGENTS, agentId } from './agents.js';
import { APPS, PAGES, loopConfig, saveChoice, savedChoice, shownTitle } from './project-views.js';
import {
  iconPlay, iconStop, iconRefresh,
  iconExternal, iconTerminal, iconSparkle, iconCopy, iconCheck,
  iconBranch, iconChevron, iconPencil, iconPaperclip, iconSend, iconMore, iconPlus, iconTrash, iconClose,
  iconUndo, iconHistory, iconWarning
} from './icons.js';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import xtermCss from '@xterm/xterm/css/xterm.css?inline';
import * as monaco from 'monaco-editor';
import monacoCSS from 'monaco-editor/min/vs/editor/editor.main.css?inline';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';

// Use the real editor worker for diff computation.
// Language-service workers (TS, JSON, CSS) are no-ops since we don't need intellisense.
window.MonacoEnvironment = {
  getWorker(_id, label) {
    if (label === 'editorWorkerService') return new EditorWorker();
    const blob = new Blob(['self.onmessage=function(){}'], { type: 'application/javascript' });
    return new Worker(URL.createObjectURL(blob));
  },
};

const LANG_MAP = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', mts: 'typescript',
  jsx: 'javascript', tsx: 'typescript',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
  java: 'java', cpp: 'cpp', cc: 'cpp', c: 'c', cs: 'csharp',
  php: 'php', swift: 'swift', kt: 'kotlin',
  html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less',
  json: 'json', jsonc: 'json',
  yaml: 'yaml', yml: 'yaml',
  md: 'markdown', mdx: 'markdown',
  sh: 'shell', bash: 'shell', zsh: 'shell',
  sql: 'sql', xml: 'xml', svg: 'xml',
  toml: 'ini', ini: 'ini', env: 'ini',
};

function detectLanguage(filename) {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  return LANG_MAP[ext] ?? 'plaintext';
}

// Tab-title spinner while the agent is working.
// The Description of the uncommitted work (docs/summary-view.md) when there is none.
const EMPTY_SUMMARY = Object.freeze({ text: '', edited: false, at: null });

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPINNER_INTERVAL_MS = 250;

const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown']);

// Mermaid diagrams in markdown previews, written the GitHub way as ```mermaid
// fenced blocks. The library is large, so it is only fetched the first time a
// preview contains one. Rendered SVGs are cached by diagram source, so
// re-rendering a file (a disk change, switching tabs) only redraws diagrams
// whose text actually changed.
let mermaidLoader = null;
function loadMermaid(fontFamily) {
  mermaidLoader ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',      // mermaid sanitizes labels and disables click handlers
      suppressErrorRendering: true, // don't leave a "syntax error" bomb in document.body
      theme: 'dark',
      fontFamily: fontFamily || undefined,
    });
    return mermaid;
  });
  return mermaidLoader;
}
const MERMAID_CACHE_MAX = 200;
const mermaidResults = new Map();  // source -> { svg } | { error }
const mermaidInFlight = new Set(); // sources currently rendering
let mermaidSeq = 0;

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);

const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'flac', 'm4a', 'aac', 'weba']);

const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv']);

// Files the agent shows that are previewed as text, up to this size.
const TEXT_EXTENSIONS = new Set(['txt', 'log', 'csv', 'tsv', 'json', 'md', 'yaml', 'yml', 'toml', 'xml', 'sql', 'diff', 'patch', 'js', 'ts', 'py', 'sh', 'css', 'html']);
const MAX_TEXT_PREVIEW = 256 * 1024;

const _isMac = /Macintosh|MacIntel/.test(navigator.userAgent);
const _modKey = _isMac ? '⌘' : 'Ctrl-';

class LoopProjectScreen extends LitElement {
  static properties = {
    project: { type: Object },
    tips: { attribute: false }, // the new-user pointers still to show (loop-tip.js)
    // Release summary (GET /api/projects/:id/release, then SSE 'release'), for
    // projects with a compose file; workstreams don't deploy.
    _release: { state: true },
    _files: { state: true },
    _running: { state: true },
    // Dev is asleep (its pod went while nobody used it; a visit or Wake starts it).
    _asleep: { state: true },
    _waking: { state: true },
    _agentBusy: { state: true },
    _stopping: { state: true },
    _sidebarMode: { state: true },
    _summary: { state: true },
    _history: { state: true },
    _discarding: { state: true },
    _restoring: { state: true },
    _activeTab: { state: true },
    _committing: { state: true },
    _committed: { state: true },
    _loading: { state: true },
    _narrow: { state: true },
    _inputOpen: { state: true },
    _mobileInput: { state: true },
    _remoteStatus: { state: true },
    _syncing: { state: true },
    _gitError: { state: true },
    _identityNeeded: { state: true },
    _identityName: { state: true },
    _identityEmail: { state: true },
    _savingIdentity: { state: true },
    _changesOpen: { state: true },
    _filesOpen: { state: true },
    _fileTree: { state: true },
    _filesLoading: { state: true },
    _expandedDirs: { state: true },
    _openFiles: { state: true },
    _markdownEditing: { state: true },
    _openDiffs: { state: true },
    _openImages: { state: true },
    _dialog: { state: true },
    _ports: { state: true },
    // Which page: 'work' | 'logs' | 'metrics' | 'release' | 'setup' (?view=).
    _mode: { state: true },
    _config: { state: true },
    // What Logs and Metrics show, shared by both: { app, range, q, metric }.
    // While the agent's filters are on, _mine holds the user's.
    _view: { state: true },
    _mine: { state: true },
    // Beside the agent on Work: { open, tab, tabs }; a tab is 'logs',
    // 'metrics' or 'shown:<file>' (something the agent showed).
    _pane: { state: true },
    _paneMenu: { state: true }, // '' | 'add' | 'shown'
    _offer: { state: true }, // shown by the agent, waiting for the user
    _shownText: { state: true },
    _agentDocked: { state: true }, // the agent beside Logs and Metrics
    _sidebarOpen: { state: true },
    _rightWidth: { state: true },
    _agentPending: { state: true },
    _agentRead: { state: true },
    _memoryNotice: { state: true },
    _starts: { state: true },
    _toolsLog: { state: true },
    _startOutput: { state: true },
    _runningFor: { state: true },
    _dragOverFiles: { state: true },
    _dropTargetDir: { state: true },
    _draggingPath: { state: true },
    _uploading: { state: true },
    // { done, total, loaded, totalBytes, name } while an upload runs; `total`
    // is null while a dropped folder is still being walked.
    _uploadProgress: { state: true },
    _uploadError: { state: true },
    // Files given to the agent (or the shell), outside the repo: { kind, into,
    // phase: 'collecting' | 'uploading' | 'error', name, done, total, loaded,
    // totalBytes, error, shown }. `shown` once it has taken a moment, so a
    // small file never flashes a card.
    _attach: { state: true },
    // 'agent' | 'shell' while files are dragged over that terminal.
    _attachDrag: { state: true },
    _selectedFiles: { state: true },
    _lastSelectedFile: { state: true },
    _contextMenu: { state: true },
    _changesContextMenu: { state: true },
    _dialogInput: { state: true },
    _searchOpen: { state: true },
    _searchQuery: { state: true },
    _searchCaseSensitive: { state: true },
    _searchResults: { state: true },
    _searchLoading: { state: true },
    _searchExpandedFiles: { state: true },
    _stale: { state: true },
    _buildError: { state: true },
    _claudeLink: { state: true },
    _osc52Copy: { state: true },
    _panelMenu: { state: true },
    _workstreams: { state: true },
    _wsMenuOpen: { state: true },
    _creatingWorkstream: { state: true },
    _deletingWorkstream: { state: true },
    _sharedFiles: { state: true },
    _lightbox: { state: true },
    _sidebarWidth: { state: true },
  };

  static styles = [tipStyles, css`
    :host {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
      overflow: hidden;
      background: var(--bg-0);
    }
    .layout {
      display: flex;
      flex: 1;
      min-height: 0;
      overflow: hidden;
      position: relative;
    }

    /* Sidebar */
    .sidebar {
      width: 320px;
      flex-shrink: 0;
      background: var(--bg-0);
      border-right: 1px solid var(--line-soft);
      display: flex;
      flex-direction: column;
      min-height: 0;
      overflow: hidden scroll;
    }
    .sidebar.as-tab {
      width: 100%;
      border-right: none;
      flex: 1;
    }
    /* Drag handle between the sidebar and the main column. Sits on top of the
       sidebar's right border so it needs no width of its own in the layout. */
    .sidebar-resizer {
      flex: 0 0 0;
      width: 0;
      position: relative;
      z-index: 20;
    }
    .sidebar-resizer::before {
      content: '';
      position: absolute;
      top: 0;
      bottom: 0;
      left: -3px;
      width: 7px;
      cursor: col-resize;
      background: transparent;
      transition: background 0.12s;
    }
    .sidebar-resizer:hover::before,
    .sidebar-resizer.dragging::before {
      background: var(--accent);
    }
    /* Pinned to the bottom of the sidebar's scroll area: margin-top pushes it
       down when the content is short, sticky keeps it in view when it's long. */
    .sidebar > loop-status-bar {
      position: sticky;
      bottom: 0;
      margin-top: auto;
      flex-shrink: 0;
      z-index: 5;
    }
    .sidebar-top {
      padding: 12px;
      border-bottom: 1px solid var(--line-soft);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .icon-btn-sm {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      border-radius: var(--radius-sm);
      border: none;
      background: transparent;
      color: var(--fg-3);
      cursor: pointer;
      transition: background 0.1s, color 0.1s;
    }
    .icon-btn-sm:hover { background: var(--bg-3); color: var(--fg-1); }

    /* Collapsible sections */
    .collapsible-section {
      flex-shrink: 0;
      border-top: 1px solid var(--line-soft);
    }
    .collapsible-section:first-of-type {
      border-top: none;
    }
    .section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 12px;
      cursor: pointer;
      user-select: none;
      background: var(--bg-0);
    }
    .section-header:hover { background: var(--bg-2); }
    .section-header-left {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .section-chevron {
      color: var(--fg-3);
      transition: transform 0.15s;
      flex-shrink: 0;
    }
    .section-chevron.open {
      transform: rotate(90deg);
    }
    .section-title {
      display: flex;
      align-items: center;
      gap: 7px;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--fg-3);
    }

    /* Changes section */
    .changes-section {
      flex-shrink: 0;
      min-height: 0;
      overflow-y: auto;
      padding: 0;
    }
    .changes-section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 12px 6px;
      background: var(--bg-0);
    }
    .count-badge {
      background: var(--bg-3);
      color: var(--fg-2);
      font-size: 10px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 100px;
      border: 1px solid var(--line-soft);
    }
    .section-actions {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .link-btn {
      font-size: 11px;
      color: var(--accent);
      background: none;
      border: none;
      cursor: pointer;
      font-family: var(--font-sans);
      padding: 2px 4px;
      border-radius: 4px;
      transition: background 0.1s;
    }
    .link-btn:hover { background: var(--accent-soft); }
    .subhead {
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--fg-3);
      padding: 6px 12px 3px;
    }
    .file-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 5px 12px;
      cursor: pointer;
      transition: background 0.1s;
      min-height: 30px;
    }
    .file-row:hover { background: var(--bg-2); }
    .file-row.no-diff { cursor: default; }
    .file-row.selected { background: var(--accent-soft); }
    .file-row.selected .file-path { color: var(--accent); }
    .file-checkbox {
      width: 14px;
      height: 14px;
      border-radius: 3px;
      border: 1.5px solid var(--line);
      background: transparent;
      cursor: pointer;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.1s, border-color 0.1s;
    }
    .file-checkbox.checked {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-fg);
    }
    .status-badge {
      width: 16px;
      height: 16px;
      border-radius: 3px;
      font-size: 9px;
      font-weight: 700;
      font-family: var(--font-mono);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .status-M { background: oklch(0.78 0.14 80 / 0.18); color: var(--mod); }
    .status-A { background: oklch(0.78 0.16 145 / 0.18); color: var(--add); }
    .status-D { background: oklch(0.72 0.18 25 / 0.18); color: var(--del); }
    .status-R { background: oklch(0.78 0.16 65 / 0.18); color: var(--warn); }
    .file-path {
      flex: 1;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--fg-1);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .file-path .dir { color: var(--fg-3); }
    .diff-stat {
      font-size: 10px;
      font-family: var(--font-mono);
      display: flex;
      gap: 3px;
      flex-shrink: 0;
    }
    .diff-add { color: var(--add); }
    .diff-del { color: var(--del); }
    .clean-state {
      padding: 20px 12px;
      text-align: center;
      color: var(--fg-3);
      font-size: 12px;
    }

    /* Summary | Files & Git (docs/summary-view.md) */
    .view-switch-wrap {
      padding: 10px 12px;
      border-bottom: 1px solid var(--line-soft);
      flex-shrink: 0;
    }
    .view-switch-wrap + .collapsible-section { border-top: none; }
    .view-switch {
      display: flex;
      gap: 2px;
      padding: 3px;
      background: var(--bg-1);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
    }
    .view-switch button {
      flex: 1;
      height: 28px;
      border: none;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--fg-2);
      font: inherit;
      font-size: 12px;
      cursor: pointer;
    }
    .view-switch button:hover { color: var(--fg-1); }
    .view-switch button.on { background: var(--bg-3); color: var(--fg-0); font-weight: 500; }

    /* The Summary view */
    .summary {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 14px 12px;
      flex-shrink: 0;
      font-size: 13px;
    }
    .summary-status { display: flex; align-items: center; gap: 8px; }
    .summary-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--add); flex-shrink: 0; }
    .summary-dot.unsaved { background: var(--mod); }
    .summary-dot.conflict { background: var(--del); }
    .summary-state { font-weight: 600; font-size: 14px; }
    .summary-head { display: flex; flex-direction: column; gap: 2px; }
    .summary-when { padding-left: 16px; color: var(--fg-2); font-size: 12px; }
    .summary-files {
      padding: 0;
      border: none;
      background: none;
      color: var(--fg-1);
      font: inherit;
      text-decoration: underline;
      text-decoration-color: var(--line);
      text-underline-offset: 2px;
      cursor: pointer;
    }
    .summary-files:hover { color: var(--accent); text-decoration-color: currentColor; }
    .summary-card {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 12px;
      background: var(--bg-1);
      border: 1px solid var(--line);
      border-radius: 10px;
    }
    .summary-label { font-weight: 500; }
    .summary-text {
      min-height: 150px;
      resize: vertical;
      padding: 10px;
      background: var(--bg-0);
      color: var(--fg-0);
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      font: inherit;
      font-size: 13px;
      line-height: 1.5;
      outline: none;
    }
    .summary-text:focus { border-color: var(--accent); }
    .summary-text::placeholder { color: var(--fg-3); }
    .summary-actions, .summary-empty-actions { display: flex; gap: 8px; }
    .summary-empty-actions { flex-direction: column; align-self: stretch; margin-top: 8px; }
    .summary-save, .summary-undo {
      flex: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 40px;
      padding: 0 12px;
      border-radius: var(--radius);
      font: inherit;
      font-size: 13px;
      cursor: pointer;
    }
    .summary-save { background: var(--accent); color: var(--accent-fg); border: none; font-weight: 600; }
    .summary-undo { background: transparent; color: var(--fg-1); border: 1px solid var(--line); }
    .summary-save:hover:not(:disabled) { opacity: 0.88; }
    .summary-undo:hover:not(:disabled) { background: var(--bg-2); }
    .summary-save:disabled, .summary-undo:disabled { opacity: 0.45; cursor: not-allowed; }
    .summary-empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
      padding: 20px 14px;
      text-align: center;
      border: 1px dashed var(--line);
      border-radius: 10px;
    }
    .summary-empty.conflict {
      border-color: oklch(0.72 0.18 25 / 0.45);
      background: oklch(0.72 0.18 25 / 0.06);
    }
    .summary-empty-icon {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 34px;
      height: 34px;
      border-radius: 50%;
    }
    .summary-empty-icon.ok { color: var(--add); background: oklch(0.78 0.16 145 / 0.14); }
    .summary-empty-icon.bad { color: var(--del); background: oklch(0.72 0.18 25 / 0.16); }
    .summary-empty-title { font-weight: 500; }
    .summary-empty-sub { color: var(--fg-2); font-size: 12.5px; max-width: 280px; }

    .versions { display: flex; flex-direction: column; gap: 2px; margin-top: 8px; }
    .versions-head { display: flex; align-items: center; min-height: 30px; margin-bottom: 4px; font-weight: 600; }
    .summary-sync { margin-left: auto; gap: 6px; font-size: 12px; }
    .summary-sync svg { width: 13px; height: 13px; }
    .version { display: flex; align-items: center; gap: 10px; padding: 7px 8px; border-radius: var(--radius); }
    .version.latest { background: var(--bg-1); }
    .version-main { flex: 1; min-width: 0; }
    .version-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .version-when { color: var(--fg-2); font-size: 12px; }
    .version-tag {
      font-size: 11px;
      color: var(--accent);
      border: 1px solid oklch(0.84 0.18 130 / 0.4);
      border-radius: 99px;
      padding: 0 8px;
    }
    .version-restore {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 32px;
      height: 32px;
      flex-shrink: 0;
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--fg-1);
      cursor: pointer;
    }
    .version-restore:hover:not(:disabled) { background: var(--bg-2); }
    .version-restore:disabled { opacity: 0.35; cursor: not-allowed; }
    .versions-none { color: var(--fg-2); padding: 4px 8px; }
    .versions-more { align-self: flex-start; margin-top: 4px; font-size: 12px; }

    /* File tree */
    .file-tree {
      padding: 4px 0 8px;
    }
    .tree-node {
      display: flex;
      align-items: center;
      gap: 5px;
      padding: 3px 12px;
      cursor: default;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--fg-1);
      overflow: hidden;
    }
    .tree-node:hover { background: var(--bg-2); }
    .tree-node-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .tree-dir-toggle {
      background: none;
      border: none;
      padding: 0;
      cursor: pointer;
      display: flex;
      align-items: center;
      width: 100%;
      gap: 5px;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--fg-1);
      text-align: left;
    }
    .tree-dir-chevron {
      color: var(--fg-3);
      flex-shrink: 0;
      transition: transform 0.12s;
    }
    .tree-dir-chevron.open {
      transform: rotate(90deg);
    }
    .tree-icon {
      flex-shrink: 0;
      color: var(--fg-3);
    }
    .tree-dir-icon { color: var(--accent); }
    .tree-empty {
      padding: 12px;
      text-align: center;
      color: var(--fg-3);
      font-size: 12px;
    }
    .file-tree.drag-over {
      background: oklch(0.84 0.18 130 / 0.05);
      outline: 2px dashed var(--accent);
      outline-offset: -4px;
      border-radius: 4px;
      min-height: 40px;
    }
    .tree-node.drop-target {
      background: var(--accent-soft);
      outline: 1px solid oklch(0.84 0.18 130 / 0.4);
      outline-offset: -1px;
      border-radius: 3px;
    }
    .upload-hint {
      padding: 6px 12px 8px;
      font-size: 11px;
      color: var(--accent);
      font-family: var(--font-sans);
      font-style: italic;
      pointer-events: none;
    }

    /* Search panel */
    .search-box-wrap {
      padding: 8px 12px;
      position: relative;
    }
    .search-input-row {
      display: flex;
      align-items: center;
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      overflow: hidden;
    }
    .search-input-row:focus-within {
      border-color: var(--accent);
    }
    .search-input {
      flex: 1;
      background: transparent;
      border: none;
      outline: none;
      padding: 5px 8px;
      font-size: 12px;
      font-family: var(--font-mono);
      color: var(--fg-1);
      min-width: 0;
    }
    .search-input::placeholder { color: var(--fg-3); }
    .search-case-btn {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      border: none;
      background: transparent;
      color: var(--fg-3);
      cursor: pointer;
      font-size: 11px;
      font-family: var(--font-mono);
      font-weight: 700;
      border-left: 1px solid var(--line-soft);
      transition: background 0.1s, color 0.1s;
      user-select: none;
      letter-spacing: -0.04em;
    }
    .search-case-btn:hover { background: var(--bg-3); color: var(--fg-1); }
    .search-case-btn.active { color: var(--accent); background: var(--accent-soft); }
    .search-results {
      padding: 0 0 8px;
    }
    .search-status {
      padding: 6px 12px;
      font-size: 11px;
      color: var(--fg-3);
      font-family: var(--font-sans);
    }
    .search-file-row {
      display: flex;
      align-items: center;
      gap: 5px;
      padding: 3px 12px;
      cursor: pointer;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--fg-1);
      user-select: none;
    }
    .search-file-row:hover { background: var(--bg-2); }
    .search-file-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .search-match-count {
      font-size: 10px;
      color: var(--fg-3);
      flex-shrink: 0;
    }
    .search-match-row {
      display: flex;
      align-items: baseline;
      gap: 6px;
      padding: 2px 12px 2px 32px;
      cursor: pointer;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--fg-2);
      overflow: hidden;
    }
    .search-match-row:hover { background: var(--bg-2); }
    .search-match-line-num {
      flex-shrink: 0;
      color: var(--fg-3);
      font-size: 10px;
      min-width: 24px;
      text-align: right;
    }
    .search-match-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .search-match-hl {
      background: oklch(0.84 0.18 80 / 0.35);
      color: var(--fg-1);
      border-radius: 2px;
    }

    /* Commit box */
    .commit-box {
      border-top: 1px solid var(--line-soft);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      flex-shrink: 0;
    }
    .commit-textarea {
      width: 93%;
      min-height: 62px;
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      color: var(--fg-0);
      font-family: var(--font-sans);
      font-size: 12px;
      padding: 8px 10px;
      resize: none;
      outline: none;
      transition: border-color 0.12s;
      line-height: 1.5;
    }
    .commit-textarea:focus { border-color: var(--accent); }
    .commit-textarea:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .commit-textarea::placeholder { color: var(--fg-3); }
    .commit-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .branch-indicator {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      font-family: var(--font-mono);
      color: var(--fg-3);
    }
    .commit-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 14px;
      background: var(--accent);
      color: var(--accent-fg);
      border: none;
      border-radius: var(--radius-sm);
      font-size: 12px;
      font-weight: 600;
      font-family: var(--font-sans);
      cursor: pointer;
      transition: opacity 0.12s;
      white-space: nowrap;
    }
    .commit-btn:hover:not(:disabled) { opacity: 0.85; }
    .commit-btn:disabled { opacity: 0.35; cursor: not-allowed; }
    .identity-card {
      background: var(--bg-2);
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .identity-card-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--fg-1);
    }
    .identity-card-sub {
      font-size: 11px;
      color: var(--fg-3);
      margin-top: -4px;
    }
    .identity-inputs {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .identity-input {
      background: var(--bg-0);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      color: var(--fg-0);
      font-family: var(--font-sans);
      font-size: 12px;
      padding: 5px 8px;
      outline: none;
      transition: border-color 0.12s;
    }
    .identity-input:focus { border-color: var(--accent); }
    .identity-input::placeholder { color: var(--fg-3); }
    .identity-save-btn {
      align-self: flex-end;
      padding: 5px 14px;
      background: var(--accent);
      color: var(--accent-fg);
      border: none;
      border-radius: var(--radius-sm);
      font-size: 12px;
      font-weight: 600;
      font-family: var(--font-sans);
      cursor: pointer;
      transition: opacity 0.12s;
    }
    .identity-save-btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .identity-save-btn:not(:disabled):hover { opacity: 0.85; }
    .sync-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 5px 10px;
      background: transparent;
      color: var(--fg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      font-size: 11px;
      font-family: var(--font-sans);
      cursor: pointer;
      transition: opacity 0.12s, background 0.12s;
      white-space: nowrap;
    }
    .sync-btn:hover:not(:disabled) { background: var(--bg-2); }
    .sync-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .remote-counts {
      display: flex;
      align-items: center;
      gap: 3px;
      font-size: 10px;
      font-family: var(--font-mono);
    }
    .remote-ahead { color: var(--add); }
    .remote-behind { color: var(--accent); }

    /* Main area */
    .main-area {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      background: var(--bg-0);
    }
    .tab-bar {
      display: flex;
      align-items: center;
      border-bottom: 1px solid var(--line-soft);
      padding: 0 16px;
      background: var(--bg-1);
      flex-shrink: 0;
      justify-content: space-between;
      gap: 8px;
    }
    .tabs {
      display: flex;
      align-items: center;
      min-width: 0;
      flex: 1;
    }
    .tab-logo {
      display: none;
      align-items: center;
      padding: 0 10px 0 4px;
      cursor: pointer;
      flex-shrink: 0;
    }
    .tab {
      padding: 5px 8px;
      font-size: 13px;
      font-weight: 500;
      color: var(--fg-3);
      cursor: pointer;
      border-bottom: 2px solid transparent;
      transition: color 0.12s;
      margin-bottom: -1px;
      white-space: nowrap;
    }
    .tab:hover { color: var(--fg-1); }
    .tab.active {
      color: var(--accent);
      border-bottom-color: var(--accent);
    }
    /* Pages: the rail, the agent column, and what's beside it. The agent
       column is never removed or moved in the DOM (its terminals would have to
       start over): the page's order and width are CSS. */
    .rail {
      width: 72px; flex: none; padding: 10px 6px; display: flex; flex-direction: column; gap: 4px;
      background: var(--bg-1); border-right: 1px solid var(--line-soft); overflow-y: auto;
    }
    .rail button {
      display: flex; flex-direction: column; align-items: center; gap: 5px; padding: 10px 0 8px; border: 0; border-radius: var(--radius);
      background: transparent; color: var(--fg-2); font: 500 11.5px var(--font-sans); cursor: pointer; position: relative;
    }
    .rail button:hover { color: var(--fg-0); background: var(--bg-2); }
    .rail button[aria-current] { color: var(--accent); background: var(--accent-soft); }
    .rail .asks { position: absolute; top: 7px; right: 14px; width: 8px; height: 8px; border-radius: 50%; background: var(--warn); }
    .layout > .main-area { order: 1; }
    .layout > .right-resizer { order: 2; }
    .layout > .side { order: 3; }
    .layout.page > .sidebar, .layout.page > .sidebar-resizer { display: none; }
    .layout.page > .main-area { order: 3; border-left: 1px solid var(--line); }
    .layout.page > .side { order: 1; }
    .layout > .fixed { flex: 0 0 auto; }
    .side { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--bg-1); position: relative; }
    .side.pane { border-left: 1px solid var(--line); }
    .side > loop-logs-view, .side > loop-metrics-view, .side > loop-release-page, .side > loop-setup-page { flex: 1; }
    .icon-btn-bar {
      width: 30px; height: 30px; flex: none; display: inline-flex; align-items: center; justify-content: center;
      border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--fg-2); cursor: pointer;
    }
    .icon-btn-bar:hover, .text-btn:hover { background: var(--bg-3); color: var(--fg-0); }
    .text-btn {
      height: 28px; flex: none; display: inline-flex; align-items: center; gap: 6px; border: 0; border-radius: var(--radius-sm); padding: 0 8px;
      background: transparent; color: var(--fg-1); font: 12.5px var(--font-sans); cursor: pointer; text-decoration: none; white-space: nowrap;
    }
    .text-btn.framed { border: 1px solid var(--line); }
    .text-btn.primary { background: var(--accent); color: var(--accent-fg); font-weight: 600; }
    .pane-bar { display: flex; align-items: center; gap: 2px; padding: 0 8px 0 10px; border-bottom: 1px solid var(--line-soft); flex: none; min-height: 33px; }
    .pane-bar .tabs { flex: 0 1 auto; }
    .pane-bar .spacer { flex: 1; }
    .new-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: var(--warn); margin-left: 6px; vertical-align: 1px; }
    .menu-anchor { position: relative; flex: none; }
    .pane-menu {
      position: absolute; top: calc(100% + 4px); right: 0; z-index: 40; width: 300px; max-width: 80vw; max-height: 60vh; overflow-y: auto;
      padding: 6px; background: var(--bg-2); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: 0 8px 24px oklch(0 0 0 / 0.45);
      display: flex; flex-direction: column;
    }
    .pane-menu.small { width: 140px; right: auto; left: 0; }
    .menu-row { display: flex; align-items: center; border-radius: var(--radius-sm); }
    .menu-row:hover { background: var(--bg-3); }
    .menu-pick { flex: 1; min-width: 0; border: 0; background: transparent; color: var(--fg-0); font: 13px var(--font-sans); text-align: left; padding: 8px 10px; cursor: pointer; }
    .menu-pick span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .menu-pick .sub { font-size: 12px; color: var(--fg-2); }
    .menu-clear { margin-top: 4px; border: 0; border-top: 1px solid var(--line); background: transparent; color: var(--fg-2); font: 13px var(--font-sans); text-align: left; padding: 10px 10px 6px; cursor: pointer; }
    .menu-clear:hover { color: var(--fg-0); }
    .offer {
      display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 8px 14px; flex: none;
      background: var(--bg-2); border-bottom: 1px solid var(--line-soft); font-size: 13px; color: var(--fg-1);
    }
    .offer > span { flex: 1 1 180px; min-width: 0; overflow-wrap: anywhere; }
    .offer b { font-weight: 500; color: var(--fg-0); }
    .shown { flex: 1; min-height: 0; overflow: auto; padding: 14px 20px 20px; display: flex; flex-direction: column; gap: 12px; background: var(--bg-0); font-size: 13px; }
    .shown-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; color: var(--fg-0); }
    .shown-head .size { color: var(--fg-2); }
    .shown img { max-width: 100%; align-self: flex-start; cursor: zoom-in; background: var(--bg-2); }
    .shown video { max-width: 100%; max-height: 100%; min-height: 0; align-self: flex-start; background: black; }
    .shown audio { width: min(480px, 100%); }
    .shown pre { margin: 0; font: 12px/1.6 var(--font-mono); color: var(--fg-1); white-space: pre-wrap; overflow-wrap: anywhere; }

    /* Dev and the release, in the top bar (on a phone, the project tab) */
    .envs { display: flex; gap: 8px; }
    .sidebar-top .envs { flex-wrap: wrap; }
    .env { display: flex; align-items: stretch; height: 34px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-2); overflow: hidden; font-size: 13px; }
    .env button, .env a {
      display: flex; align-items: center; border: 0; border-left: 1px solid var(--line); background: transparent; color: var(--fg-1);
      font: 13px var(--font-sans); padding: 0 10px; cursor: pointer; text-decoration: none; white-space: nowrap;
    }
    .env > :first-child { border-left: 0; gap: 7px; padding-left: 12px; }
    .env button:hover:not(:disabled) { background: var(--bg-3); color: var(--fg-0); }
    .env b { font-weight: 600; color: var(--fg-0); }
    .env .go, .env .go:hover:not(:disabled) { background: var(--accent); color: var(--accent-fg); }
    .env .go:hover { filter: brightness(1.08); }
    .env .icon { justify-content: center; width: 36px; padding: 0; }
    .env .icon svg { width: 15px; height: 15px; }
    .env .icon:disabled { opacity: 0.5; cursor: default; }
    .env a svg { width: 12px; height: 12px; }
    .env .stale { color: var(--warn); }
    .env a, .env a:hover { background: var(--accent); color: var(--accent-fg); }
    .env a:hover { filter: brightness(1.08); }
    .env a b { color: inherit; }
    .env-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--fg-3); flex: none; }
    .env-dot.on { background: var(--add); }
    .env-dot.busy { background: var(--warn); animation: pulseDot 2s ease-in-out infinite; color: var(--warn); }
    .env-dot.bad { background: var(--del); }
    .env a .env-dot { background: currentColor; }
    /* The name gives way first, so the controls stay on one line */
    .crumbs { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; }
    .crumbs > * { flex: none; }
    .crumbs > .crumb-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--fg-0); font-size: 17px; font-weight: 600; line-height: 1.4; letter-spacing: -0.01em; }
    .repo-slot { display: contents; }
    @media (max-width: 1320px) { .repo-slot { display: none; } }
    @media (min-width: 769px) and (max-width: 960px) {
      .env .fine { display: none; }
      .crumbs .ws-chip-name { max-width: 90px; }
    }

    .audio-preview {
      display: flex;
      flex: 1;
      min-height: 0;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 12px;
      padding: 16px;
    }

    .audio-preview-name {
      font-size: 13px;
      opacity: 0.8;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .audio-preview audio {
      width: min(480px, 100%);
    }

    .video-preview {
      display: flex;
      flex: 1;
      min-height: 0;
      align-items: center;
      justify-content: center;
      padding: 16px;
      overflow: hidden;
    }

    .video-preview video {
      max-width: 100%;
      max-height: 100%;
      background: black;
    }

    .lightbox {
      position: fixed;
      inset: 0;
      background: oklch(0 0 0 / 0.8);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 12px;
      padding: 32px;
      z-index: 200;
      cursor: zoom-out;
    }
    .lightbox img {
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      border-radius: var(--radius-sm);
      cursor: default;
    }
    .lightbox-caption {
      font-size: 13px;
      color: var(--fg-1);
      max-width: 640px;
      text-align: center;
      white-space: pre-wrap;
    }

    /* Terminal placeholder */
    .terminal-body {
      flex: 1;
      overflow-y: auto;
      padding: 16px 20px;
      font-family: var(--font-mono);
      font-size: 13px;
      line-height: 1.6;
    }
    .start-warning {
      position: absolute; left: 12px; right: 12px; bottom: 12px; z-index: 4; display: flex; align-items: flex-start; gap: 12px; padding: 12px 14px;
      background: var(--bg-2); border: 1px solid oklch(0.78 0.16 65 / 0.5); border-radius: var(--radius); font: 13px/1.45 var(--font-sans); color: var(--fg-1);
    }
    .start-warning span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .start-warning button { flex: none; height: 32px; padding: 0 12px; font: 13px var(--font-sans); border-radius: var(--radius-sm); border: 1px solid var(--line); background: transparent; color: var(--fg-1); cursor: pointer; }
    .agent-tag {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px solid oklch(0.84 0.18 130 / 0.3);
      border-radius: 100px;
      padding: 3px 10px;
      font-size: 11px;
      font-weight: 600;
      font-family: var(--font-sans);
      margin-bottom: 20px;
    }
    .transcript-line {
      margin-bottom: 12px;
    }
    .user-bubble {
      display: inline-block;
      background: var(--accent-soft);
      border: 1px solid oklch(0.84 0.18 130 / 0.25);
      color: var(--accent);
      border-radius: var(--radius);
      border-bottom-left-radius: 3px;
      padding: 8px 12px;
      font-family: var(--font-sans);
      font-size: 13px;
      max-width: 480px;
    }
    .agent-think {
      color: var(--fg-3);
      font-style: italic;
      font-family: var(--font-sans);
      font-size: 12px;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 2px 0;
    }
    .agent-text {
      color: var(--fg-1);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1.65;
    }
    .tool-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      font-family: var(--font-mono);
      padding: 2px 8px;
      border-radius: 4px;
      margin: 2px 0;
    }
    .tool-read {
      background: oklch(0.78 0.14 80 / 0.12);
      color: var(--mod);
      border: 1px solid oklch(0.78 0.14 80 / 0.25);
    }
    .tool-write {
      background: oklch(0.78 0.16 145 / 0.12);
      color: var(--add);
      border: 1px solid oklch(0.78 0.16 145 / 0.25);
    }
    .tool-run {
      background: oklch(0.78 0.16 65 / 0.12);
      color: var(--warn);
      border: 1px solid oklch(0.78 0.16 65 / 0.25);
    }
    .done-line {
      display: flex;
      align-items: center;
      gap: 7px;
      color: var(--add);
      font-family: var(--font-sans);
      font-size: 12px;
      font-weight: 500;
      margin-top: 4px;
    }
    .cursor-blink {
      display: inline-block;
      width: 8px;
      height: 14px;
      background: var(--accent);
      opacity: 0.7;
      animation: blink 1s step-end infinite;
      vertical-align: middle;
      border-radius: 1px;
      margin-left: 2px;
    }

    #xterm-container,
    #xterm-shell-container {
      flex: 1;
      min-width: 0; /* shrinks with the column, not with what it holds */
      min-height: 0;
      /* Touch drags are turned into wheel scrolling by _attachTouchScroll; the
         browser must not start its own pan (or pull-to-refresh) first, since a
         touchmove can't be cancelled once native scrolling has begun. */
      touch-action: none;
    }
    #xterm-container .xterm,
    #xterm-container .xterm-viewport,
    #xterm-container .xterm-screen,
    #xterm-shell-container .xterm,
    #xterm-shell-container .xterm-viewport,
    #xterm-shell-container .xterm-screen {
      height: 100% !important;
    }

    .claude-link-toast {
      position: absolute;
      bottom: 16px;
      right: 16px;
      z-index: 10;
      display: flex;
      align-items: center;
      gap: 10px;
      max-width: min(440px, calc(100% - 32px));
      padding: 10px 12px;
      background: var(--bg-1);
      border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
      border-radius: 10px;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.4);
      animation: claude-link-in 140ms ease-out;
    }
    @keyframes claude-link-in {
      from { opacity: 0; transform: translateY(6px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .claude-link-icon {
      display: flex;
      flex-shrink: 0;
      color: var(--accent, #d97757);
    }
    .claude-link-icon svg { width: 16px; height: 16px; }
    .claude-link-body {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .claude-link-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--text-0);
    }
    .claude-link-url {
      font-size: 12px;
      color: var(--text-1);
      text-decoration: none;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .claude-link-url:hover { text-decoration: underline; }
    .claude-link-open {
      flex-shrink: 0;
      padding: 5px 12px;
      font-size: 12px;
      font-weight: 600;
      color: #fff;
      background: var(--accent, #d97757);
      border: none;
      border-radius: 6px;
      cursor: pointer;
    }
    .claude-link-open:hover { filter: brightness(1.08); }
    .claude-link-dismiss {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 4px;
      color: var(--text-2, var(--text-1));
      background: transparent;
      border: none;
      border-radius: 4px;
      cursor: pointer;
    }
    .claude-link-dismiss:hover {
      color: var(--text-0);
      background: var(--bg-2, rgba(255, 255, 255, 0.06));
    }

    #monaco-container {
      flex: 1;
      min-height: 0;
      overflow: hidden;
    }
    #diff-container {
      flex: 1;
      min-height: 0;
      overflow: hidden;
    }
    .diff-tab-badge {
      font-size: 9px;
      font-weight: 600;
      font-family: var(--font-mono);
      color: var(--mod);
      background: oklch(0.78 0.14 80 / 0.15);
      border-radius: 3px;
      padding: 0 3px;
      flex-shrink: 0;
    }
    .file-tab-name {
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tab-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      border-radius: 3px;
      margin-left: 4px;
      color: var(--fg-3);
      transition: background 0.1s, color 0.1s;
    }
    .tab-close:hover {
      background: var(--bg-3);
      color: var(--fg-1);
    }
    .tree-node.selected {
      background: var(--accent-soft);
    }
    .tree-node.selected .tree-node-name {
      color: var(--accent);
    }
    .tree-node.dragging {
      opacity: 0.4;
    }

    /* File tabs */
    .tabs {
      overflow-x: auto;
      scrollbar-width: none;
      overflow-y: hidden;
    }
    .tabs::-webkit-scrollbar { display: none; }
    .file-tab {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
      max-width: 160px;
    }
    .file-tab-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
      min-width: 0;
    }
    .file-tab-dirty {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--fg-2);
      flex-shrink: 0;
    }
    .tab.active .file-tab-dirty { background: var(--accent); }
    .tab-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      border-radius: 3px;
      color: var(--fg-3);
      flex-shrink: 0;
      transition: background 0.1s, color 0.1s;
    }
    .tab-close:hover { background: var(--bg-3); color: var(--fg-1); }

    /* Dialog */
    .dialog-overlay {
      position: absolute;
      inset: 0;
      background: oklch(0 0 0 / 0.55);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 100;
    }
    .dialog-box {
      background: var(--bg-1);
      border: 1px solid var(--line);
      border-radius: var(--radius);
      padding: 20px;
      width: 320px;
      max-width: calc(100vw - 32px);
      display: flex;
      flex-direction: column;
      gap: 12px;
      box-shadow: 0 8px 32px oklch(0 0 0 / 0.4);
    }
    .dialog-title {
      font-size: 14px;
      font-weight: 600;
      color: var(--fg-0);
    }
    .dialog-body {
      font-size: 13px;
      color: var(--fg-2);
      line-height: 1.5;
    }
    .dialog-body strong { color: var(--fg-1); }
    .dialog-error {
      font-size: 12px;
      color: var(--del);
      line-height: 1.4;
    }
    .dialog-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .dialog-btn {
      padding: 6px 14px;
      border-radius: var(--radius-sm);
      font-size: 12px;
      font-weight: 600;
      font-family: var(--font-sans);
      cursor: pointer;
      border: 1px solid var(--line-soft);
      background: var(--bg-2);
      color: var(--fg-1);
      transition: background 0.1s;
    }
    .dialog-btn:hover { background: var(--bg-3); }
    .dialog-btn-primary {
      background: var(--accent);
      color: var(--accent-fg);
      border-color: transparent;
    }
    .dialog-btn-primary:hover { opacity: 0.85; background: var(--accent); }
    .dialog-btn-danger {
      background: oklch(0.72 0.18 25 / 0.15);
      color: var(--del);
      border-color: oklch(0.72 0.18 25 / 0.3);
    }
    .dialog-btn-danger:hover { background: oklch(0.72 0.18 25 / 0.25); }
    .dialog-warning {
      display: flex;
      gap: 8px;
      margin-top: 12px;
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      background: oklch(0.72 0.18 25 / 0.1);
      border: 1px solid oklch(0.72 0.18 25 / 0.25);
      color: var(--del);
      font-size: 12px;
      line-height: 1.5;
    }

    /* Narrow / mobile layout */
    @media (max-width: 768px) {
      .tab-bar {
        padding: 0 4px 0 0;
      }
      .tab-logo {
        display: flex;
      }
      .tab {
        padding: 10px 10px;
        font-size: 12px;
      }
      .sidebar.as-tab .sidebar-top {
        padding: 10px;
      }
      .sidebar.as-tab .commit-box {
        padding: 10px;
      }
      .layout { flex-direction: column; }
      .rail {
        order: 9; width: auto; flex-direction: row; gap: 0; padding: 4px 4px calc(4px + env(safe-area-inset-bottom));
        border-right: 0; border-top: 1px solid var(--line-soft);
      }
      .rail button { flex: 1; min-width: 0; gap: 3px; padding: 7px 0 5px; }
      .rail button[aria-current] { background: transparent; }
      .rail .asks { right: calc(50% - 16px); top: 4px; }
      .layout.page > .main-area { border-left: 0; }
      .side.pane { border-left: 0; }
      .text-btn, .env { height: 40px; }
      .icon-btn-bar { width: 40px; height: 40px; }
      .offer { order: -1; }
    }
    .md-toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 8px 4px 16px;
      border-bottom: 1px solid var(--line-soft);
      background: var(--bg-1);
      flex-shrink: 0;
    }
    .md-toolbar-path {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--fg-3);
      font-family: var(--font-mono);
      font-size: 11px;
    }
    .md-toolbar-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: var(--bg-3);
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      color: var(--fg-1);
      font-size: 11px;
      font-family: var(--font-sans);
      padding: 3px 10px;
      cursor: pointer;
    }
    .md-toolbar-btn:hover { background: var(--bg-hover, var(--bg-2)); }
    .md-toolbar-btn svg { width: 12px; height: 12px; }
    .md-preview {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      background: var(--bg-0);
    }
    .md-body {
      max-width: 860px;
      margin: 0 auto;
      padding: 24px 32px 48px;
      color: var(--fg-1);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.65;
      overflow-wrap: break-word;
    }
    .md-body > :first-child { margin-top: 0; }
    .md-body h1, .md-body h2, .md-body h3, .md-body h4, .md-body h5, .md-body h6 {
      color: var(--fg-0);
      line-height: 1.3;
      margin: 1.6em 0 0.6em;
      font-weight: 600;
    }
    .md-body h1 { font-size: 1.9em; padding-bottom: 0.3em; border-bottom: 1px solid var(--line-soft); }
    .md-body h2 { font-size: 1.45em; padding-bottom: 0.3em; border-bottom: 1px solid var(--line-soft); }
    .md-body h3 { font-size: 1.2em; }
    .md-body h4 { font-size: 1em; }
    .md-body h5, .md-body h6 { font-size: 0.9em; color: var(--fg-2); }
    .md-body p, .md-body ul, .md-body ol, .md-body blockquote, .md-body pre, .md-body table { margin: 0 0 1em; }
    .md-body ul, .md-body ol { padding-left: 2em; }
    .md-body li + li { margin-top: 0.25em; }
    .md-body a { color: var(--accent); text-decoration: none; }
    .md-body a:hover { text-decoration: underline; }
    .md-body code {
      font-family: var(--font-mono);
      font-size: 0.88em;
      background: var(--bg-2);
      border-radius: 4px;
      padding: 0.15em 0.4em;
    }
    .md-body pre {
      background: var(--bg-1);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      padding: 12px 14px;
      overflow-x: auto;
      line-height: 1.5;
    }
    .md-body pre code { background: none; padding: 0; font-size: 12.5px; }
    .md-body blockquote {
      padding: 0 1em;
      color: var(--fg-2);
      border-left: 3px solid var(--line);
    }
    .md-body table { border-collapse: collapse; display: block; overflow-x: auto; }
    .md-body th, .md-body td { border: 1px solid var(--line); padding: 5px 12px; }
    .md-body th { background: var(--bg-1); font-weight: 600; }
    .md-body hr { border: none; border-top: 1px solid var(--line); margin: 1.5em 0; }
    .md-body img { max-width: 100%; }
    .md-body input[type="checkbox"] { margin: 0 0.4em 0 -1.3em; vertical-align: middle; }
    .md-body li:has(> input[type="checkbox"]) { list-style: none; }
    .md-body .mermaid-diagram { margin: 0 0 1em; text-align: center; overflow-x: auto; }
    .md-body .mermaid-diagram svg { max-width: 100%; height: auto; }
    .md-body .mermaid-error {
      margin: 0 0 0.4em;
      color: var(--warn);
      font-size: 0.9em;
    }

    /* Mobile input FAB + bar */
    :host {
      position: relative;
    }
    .input-fab {
      position: absolute;
      bottom: 76px;
      right: 16px;
      width: 48px;
      height: 48px;
      border-radius: 50%;
      background: var(--accent);
      color: var(--accent-fg);
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 2px 12px oklch(0 0 0 / 0.35);
      z-index: 10;
      transition: opacity 0.15s, transform 0.15s;
    }
    .input-fab:active { transform: scale(0.93); }
    .input-fab-stop {
      bottom: 136px;
      background: oklch(0.72 0.18 25 / 0.15);
      color: var(--del);
      border: 1px solid oklch(0.72 0.18 25 / 0.3);
      box-shadow: 0 2px 12px oklch(0 0 0 / 0.2);
    }
    .mobile-input-backdrop {
      position: absolute;
      inset: 0;
      z-index: 9;
    }
    .mobile-input-bar {
      position: absolute;
      bottom: 0;
      left: 0;
      right: 0;
      background: var(--bg-1);
      border-top: 1px solid var(--line-soft);
      padding: 10px 12px;
      display: flex;
      align-items: flex-end;
      gap: 8px;
      z-index: 10;
    }
    .mobile-input-textarea {
      flex: 1;
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      color: var(--fg-0);
      font-family: var(--font-sans);
      font-size: 15px;
      padding: 8px 12px;
      resize: none;
      outline: none;
      min-height: 42px;
      max-height: 120px;
      line-height: 1.5;
      transition: border-color 0.12s;
    }
    .mobile-input-textarea:focus { border-color: var(--accent); }
    .mobile-input-textarea::placeholder { color: var(--fg-3); }
    .mobile-input-send {
      width: 42px;
      height: 42px;
      border-radius: 50%;
      background: var(--accent);
      color: var(--accent-fg);
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      transition: opacity 0.12s, transform 0.12s;
    }
    .mobile-input-send:disabled { opacity: 0.35; cursor: not-allowed; }
    .mobile-input-attach {
      width: 42px;
      height: 42px;
      border-radius: 50%;
      background: transparent;
      color: var(--fg-2);
      border: 1px solid var(--line-soft);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .mobile-input-attach:disabled { opacity: 0.35; cursor: not-allowed; }

    /* Files given to the agent: the drop target and the upload's card. */
    .attach-drop {
      position: absolute;
      inset: 8px;
      z-index: 12;
      display: flex;
      align-items: center;
      justify-content: center;
      border: 2px dashed var(--accent);
      border-radius: 10px;
      background: color-mix(in oklch, var(--bg-0, #000) 70%, transparent);
      pointer-events: none;
    }
    .attach-drop-label {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 14px 18px;
      background: var(--bg-1);
      border: 1px solid var(--line-soft);
      border-radius: 10px;
      color: var(--fg-0);
      font-size: 14px;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.4);
    }
    .attach-drop-label svg { color: var(--accent); flex-shrink: 0; }
    .attach-drop-note { color: var(--fg-2); font-size: 12px; margin-top: 2px; }
    .attach-card {
      position: absolute;
      top: 16px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 11;
      display: flex;
      align-items: center;
      gap: 12px;
      width: min(420px, calc(100% - 32px));
      box-sizing: border-box;
      padding: 12px 14px;
      background: var(--bg-1);
      border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
      border-radius: 10px;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.4);
      animation: claude-link-in 140ms ease-out;
    }
    .attach-card.error { border-color: oklch(0.72 0.18 25 / 0.5); }
    .attach-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
    .attach-title { color: var(--fg-0); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .attach-card.error .attach-title { color: var(--del); }
    .attach-detail { color: var(--fg-2); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .attach-card.error .attach-detail { white-space: normal; }
    .attach-bar { height: 4px; border-radius: 2px; background: var(--bg-3, rgba(255, 255, 255, 0.1)); overflow: hidden; }
    .attach-bar > div { height: 100%; width: 0; background: var(--accent); transition: width 0.15s; }
    .attach-bar.busy > div { width: 30%; animation: attach-busy 1.2s ease-in-out infinite; }
    @keyframes attach-busy { from { transform: translateX(-100%); } to { transform: translateX(340%); } }
    .attach-btn {
      flex-shrink: 0;
      padding: 5px 10px;
      background: transparent;
      color: var(--fg-1);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      font-size: 12px;
      cursor: pointer;
    }
    .attach-btn:hover { background: var(--bg-2); color: var(--fg-0); }
    .mobile-input-send:not(:disabled):active { transform: scale(0.93); }

    /* Context menu */
    .ctx-menu {
      position: fixed;
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      padding: 4px;
      min-width: 164px;
      z-index: 200;
      box-shadow: 0 4px 16px rgba(0,0,0,0.3);
    }
    .ctx-menu-item {
      width: 100%;
      text-align: left;
      padding: 6px 10px;
      border: none;
      background: transparent;
      color: var(--fg-1);
      font-size: 13px;
      font-family: var(--font-sans);
      border-radius: var(--radius-sm);
      cursor: pointer;
      transition: background 0.1s;
      display: flex;
      align-items: center;
      gap: 16px;
    }
    .ctx-menu-key {
      margin-left: auto;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--fg-3);
    }
    .ctx-menu-item:hover { background: var(--bg-3); }
    .ctx-menu-item.danger { color: var(--del); }
    .ctx-menu-sep {
      height: 1px;
      background: var(--line-soft);
      margin: 3px 2px;
    }

    /* Repo link (breadcrumb) */
    .repo-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin-left: 6px;
      font-size: 11px;
      font-family: var(--font-mono);
      color: var(--fg-2);
      background: var(--bg-3);
      border: 1px solid var(--line-soft);
      border-radius: 100px;
      padding: 1px 8px;
      text-decoration: none;
      transition: color 0.12s, border-color 0.12s;
    }
    .repo-chip:hover { color: var(--fg-0); border-color: var(--accent); }
    .repo-chip svg { width: 10px; height: 10px; }
    .repo-chip-name { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    /* Workstream switcher (breadcrumb) */
    .ws-chip-wrap { position: relative; display: inline-flex; margin-left: 6px; }
    .ws-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      font-family: var(--font-mono);
      color: var(--fg-2);
      background: var(--bg-3);
      border: 1px solid var(--line-soft);
      border-radius: 100px;
      padding: 1px 7px 1px 8px;
      cursor: pointer;
      transition: color 0.12s, border-color 0.12s;
    }
    .ws-chip:hover, .ws-chip.open { color: var(--fg-0); border-color: var(--accent); }
    .ws-chip svg { width: 10px; height: 10px; }
    .ws-chip-name { max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ws-menu {
      position: absolute;
      top: calc(100% + 6px);
      left: 0;
      min-width: 200px;
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius);
      padding: 4px;
      z-index: 200;
      box-shadow: 0 4px 16px rgba(0,0,0,0.3);
    }
    .ws-menu-label {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--fg-3);
      padding: 4px 8px 5px;
    }
    .ws-menu-item {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 6px;
      text-align: left;
      padding: 5px 8px;
      border: none;
      background: transparent;
      color: var(--fg-1);
      font-size: 12px;
      font-family: var(--font-mono);
      border-radius: var(--radius-sm);
      cursor: pointer;
      transition: background 0.1s;
    }
    .ws-menu-item:hover { background: var(--bg-3); }
    .ws-menu-item.active { color: var(--fg-0); }
    .ws-menu-check {
      width: 12px;
      display: inline-flex;
      align-items: center;
      color: var(--accent);
      flex-shrink: 0;
    }
    .ws-menu-check svg { width: 12px; height: 12px; }
    .ws-menu-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ws-menu-hint { margin-left: auto; font-size: 10px; color: var(--fg-3); font-family: var(--font-sans); }
    /* Row wrapper: the switch button and its delete button are siblings, so the
       delete button isn't nested inside a button. */
    .ws-menu-row { display: flex; align-items: center; }
    .ws-menu-row .ws-menu-item { flex: 1; min-width: 0; }
    .ws-menu-del {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      padding: 5px 8px;
      background: none;
      border: none;
      cursor: pointer;
      color: var(--fg-3);
      opacity: 0;
    }
    .ws-menu-row:hover .ws-menu-del, .ws-menu-del:focus-visible { opacity: 1; }
    .ws-menu-del:hover { color: var(--del); }
    .ws-menu-del svg { width: 12px; height: 12px; }
    .dialog-warning-list { margin: 6px 0 0; padding-left: 18px; }
    .dialog-warning-list li { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    /* Dialog text input */
    .dialog-input {
      width: calc(100% - 22px);
      background: var(--bg-2);
      border: 1px solid var(--line-soft);
      border-radius: var(--radius-sm);
      color: var(--fg-0);
      font-family: var(--font-sans);
      font-size: 13px;
      padding: 7px 10px;
      outline: none;
      transition: border-color 0.12s;
    }
    .dialog-input:focus { border-color: var(--accent); }
  `, unsafeCSS(xtermCss), unsafeCSS(monacoCSS)];

  constructor() {
    super();
    this.project = null;
    this._files = [];
    this._running = false;
    this._asleep = false;
    this._waking = false;
    // 'summary' (the default) or 'git': docs/summary-view.md.
    this._sidebarMode = this._loadPref('sidebarMode', 'summary');
    this._summary = EMPTY_SUMMARY;
    this._history = null;
    this._historyAll = false;
    this._discarding = false;
    this._restoring = false;
    this._activeTab = 'agent';
    this._committing = false;
    this._committed = false;
    this._loading = true;
    this._term = null;
    this._termFit = null;
    this._termWs = null;
    // Shell terminal — same sandbox as the agent, created lazily the first time
    // the shell tab is opened.
    this._shellTerm = null;
    this._shellFit = null;
    this._shellWs = null;
    // Each terminal's sandbox (loop-sandbox-start.js nextStart); null: not
    // heard from yet. Its terminal is covered until it's ready.
    this._starts = { agent: null, shell: null };
    this._startOutput = '';   // the terminal whose output shows anyway
    this._startDrops = { agent: 0, shell: 0 };
    this._dismissedWarnings = new Set();
    this._toolsLog = false;   // a build of the project's tools is kept
    this._runningFor = null;  // 'What\'s running' is open: { kind, resource }
    this._mq = window.matchMedia('(max-width: 768px)');
    this._narrow = this._mq.matches;
    this._inputOpen = false;
    this._mobileInput = '';
    this._remoteStatus = null;
    this._syncing = false;
    this._gitError = null;
    this._identityNeeded = false;
    this._identityName = '';
    this._identityEmail = '';
    this._savingIdentity = false;
    this._changesOpen = true;
    this._filesOpen = true;
    this._fileTree = null;
    this._filesLoading = false;
    this._expandedDirs = new Set();
    this._openFiles = [];   // [{ path, dirty }]
    this._openDiffs = [];   // [{ tabId, path, staged }]
    this._openImages = [];  // string[] paths
    this._markdownEditing = new Set();  // markdown paths switched to source mode
    this._markdownCache = new Map();    // path -> { versionId, html }
    this._markdownScroll = new Map();   // path -> preview scrollTop
    this._mdShown = null;               // { path, versionId } currently in .md-preview
    this._ports = [];
    this._dialog = null;    // null | { type, ...data }
    this._mode = this._modeFromUrl();
    this._config = {};
    this._view = { ...savedChoice(), q: '', metric: '' };
    this._mine = null;
    this._pane = { open: false, tab: 'logs', tabs: ['logs'] };
    this._paneMenu = '';
    this._offer = null;
    this._shownText = new Map();
    this._agentDocked = this._loadPref('agentDocked', true);
    this._sidebarOpen = this._loadPref('sidebarOpen', true);
    this._rightWidth = this._loadPref('rightWidth', {}); // { pane, dock } px
    this._dragOverFiles = false;
    this._dropTargetDir = null;
    this._draggingPath = null;
    this._uploading = false;
    this._uploadProgress = null;
    this._uploadError = null;
    this._attach = null;
    this._attachAbort = null;   // AbortController of the upload under way
    this._attachDrag = null;
    this._selectedFiles = new Set();
    this._lastSelectedFile = null;
    this._contextMenu = null;  // null | { x, y, path, isDir }
    this._changesContextMenu = null;  // null | { x, y, file }
    this._dialogInput = '';
    this._searchOpen = true;
    this._searchQuery = '';
    this._searchCaseSensitive = false;
    this._searchResults = null;  // null | { results, total }
    this._searchLoading = false;
    this._searchExpandedFiles = new Set();
    this._stale = false;
    this._buildError = '';
    this._panelMenu = null;   // null | { x, y } — the changes panel "..." menu
    this._workstreams = [];   // [{ id, workstream, branch, status }] — default first
    this._agentDoneUnseen = false; // agent finished while the tab was hidden
    this._agentBusy = null;        // agent is mid-turn (spinner in the title); null: not known yet
    this._spinnerFrame = 0;
    this._spinnerTimer = null;
    this._wsMenuOpen = false;
    this._creatingWorkstream = false;
    this._deletingWorkstream = false;
    this._sharedFiles = [];    // [{ file, name, kind, caption, size, createdAt, view? }] — what the agent showed, newest first
    this._lightbox = null;     // null | shared image entry shown full-screen
    this._sidebarWidth = this._loadSidebarWidth();
    this._connectedProjectId = null;
    this._fileModels = new Map();       // path -> monaco.ITextModel
    this._fileViewStates = new Map();   // path -> IEditorViewState
    this._fileMtimes = new Map();       // path -> server mtime
    this._fileCleanVersions = new Map(); // path -> alternativeVersionId at last save/load
    this._fileChangeListeners = new Map(); // path -> IDisposable
    this._diffModels = new Map();       // tabId -> { original, modified } ITextModel pair
    this._diffViewStates = new Map();   // tabId -> IDiffEditorViewState
    this._diffMtimes = new Map();       // tabId -> server mtime
    this._diffCleanVersions = new Map(); // tabId -> alternativeVersionId at last save/load
    this._diffChangeListeners = new Map(); // tabId -> IDisposable
    this._monacoEditor = null;
    this._monacoDiffEditor = null;
    this._pollInterval = null;
    this._styleObserver = null;
    this._mqHandler = (e) => {
      this._narrow = e.matches;
      if (!e.matches && this._activeTab === 'changes') this._activeTab = 'agent';
    };
  }

  connectedCallback() {
    super.connectedCallback();
    loopConfig().then(c => { this._config = c; });
    this._onPopState = () => { this._mode = this._modeFromUrl(); };
    window.addEventListener('popstate', this._onPopState);
    this._onMenuOutside = (e) => {
      if (this._paneMenu && !e.composedPath().some(n => n.classList?.contains('menu-anchor'))) this._paneMenu = '';
    };
    document.addEventListener('click', this._onMenuOutside);
    this._mq.addEventListener('change', this._mqHandler);
    this._visibilityHandler = () => {
      if (document.visibilityState === 'visible') {
        this._agentDoneUnseen = false;
        this._updateTitle();
      }
    };
    document.addEventListener('visibilitychange', this._visibilityHandler);
    this._searchKeyHandler = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        this._focusSearch();
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
        if (this._isFilePath(this._activeTab)) {
          e.preventDefault();
          this._saveFile(this._activeTab);
        }
      }
      if (e.key === 'F2' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        // Rename the selected tree item — but leave F2 alone while the user is
        // typing somewhere (Monaco binds it to "rename symbol").
        if (this._dialog || this._selectedFiles.size !== 1) return;
        if (this._isTypingTarget()) return;
        const path = [...this._selectedFiles][0];
        e.preventDefault();
        this._openRenameDialog(path, this._isDirPath(path));
      }
    };
    window.addEventListener('keydown', this._searchKeyHandler);
  }

  firstUpdated() {
    this._initTerminal();
  }

  updated(changed) {
    if (changed.has('project') && this.project) {
      // Switching to a different project or workstream: everything below is
      // keyed on the project id, so drop the old connections and state first.
      const switched = this._connectedProjectId !== null && this._connectedProjectId !== this.project.id;
      if (switched) this._resetForProjectSwitch();
      // `project` is re-set (as a fresh object) whenever the app re-fetches it
      // or a runtime event updates its row, but only a *different id* needs the
      // connections rebuilt. Reconnecting the SSE on every such update churned
      // through the browser's 6-connections-per-origin budget and left image
      // requests queued behind half-torn-down streams.
      const reconnect = this._connectedProjectId !== this.project.id;
      this._connectedProjectId = this.project.id;

      this._running = this.project.status === 'running';
      this._asleep = this.project.status === 'asleep';
      this._stopping = this.project.status === 'stopping';
      if (reconnect) {
        this._loadChanges();
        this._loadHistory();
        this._loadFileTree();
        this._loadWorkstreams();
        this._loadSharedFiles();
        this._connectSse();
      }
      if (reconnect || this._releaseFor !== this.project.hasCompose) {
        this._releaseFor = this.project.hasCompose;
        this._loadRelease();
      }
      // If project arrived after firstUpdated (e.g. page refresh), #xterm-container
      // wasn't in the DOM yet when firstUpdated ran, so initialize now.
      if (!this._term) this._initTerminal();
      else if (switched || (!this._termWs && !this._startHeld('agent'))) this._connectWs();
      if (switched) {
        this._agentDoneUnseen = false;
        this._setAgentBusy(null); // the new project's SSE snapshot re-sends it
      }
      this._updateTitle();
    }
    if (changed.has('project') && this.project?.status === 'running') {
      this._fetchPorts();
    }
    if (changed.has('_running') && !this._running) {
      this._ports = [];
    }
    if (changed.has('_activeTab')) {
      const prevTab = changed.get('_activeTab');
      // Save view state for the tab we're leaving
      if (this._isFilePath(prevTab) && this._monacoEditor
          && this._monacoEditor.getModel() === this._fileModels.get(prevTab)) {
        this._fileViewStates.set(prevTab, this._monacoEditor.saveViewState());
      } else if (this._isDiffTab(prevTab) && this._monacoDiffEditor) {
        this._diffViewStates.set(prevTab, this._monacoDiffEditor.saveViewState());
      }

      if (this._activeTab === 'agent') {
        requestAnimationFrame(() => this._termFit?.fit());
      }
      if (this._activeTab === 'shell') {
        // Created on first activation; reconnected if the socket dropped while
        // the tab was hidden.
        if (!this._shellTerm) this._initTerminal('shell');
        else if (!this._shellWs && !this._startHeld('shell')) this._connectWs('shell');
        requestAnimationFrame(() => this._shellFit?.fit());
      }
      if (this._activeTab === 'changes') {
        this._inputOpen = false;
      }
      if (this._isFilePath(this._activeTab)) {
        if (!this._isMarkdownPreview(this._activeTab)) this._showFileInEditor(this._activeTab);
        this._startPolling(true);
      } else if (this._isDiffTab(this._activeTab)) {
        this._stopPolling();
        this._ensureMonacoDiff();
        if (this._monacoDiffEditor) {
          const models = this._diffModels.get(this._activeTab);
          if (models) {
            this._monacoDiffEditor.setModel(models);
            const savedState = this._diffViewStates.get(this._activeTab);
            if (savedState) requestAnimationFrame(() => this._monacoDiffEditor?.restoreViewState(savedState));
          }
        }
      } else {
        this._stopPolling();
      }
    }
    if (changed.has('_markdownEditing') && !changed.has('_activeTab')
        && this._isFilePath(this._activeTab) && !this._isMarkdownPreview(this._activeTab)) {
      this._showFileInEditor(this._activeTab);
    }
    this._syncMarkdownScroll();
    if (changed.has('_inputOpen') && this._inputOpen) {
      requestAnimationFrame(() => {
        this.shadowRoot.querySelector('.mobile-input-textarea')?.focus();
      });
    }
  }

  // Drop everything tied to the previous project id when navigating between
  // projects/workstreams without unmounting: the agent PTY, the log stream, the
  // open editors, and the cached git/file state all belong to the old repo.
  _resetForProjectSwitch() {
    if (this._termWs) {
      this._termWs.onclose = null;   // don't let the reconnect timer fire
      this._termWs.close();
      this._termWs = null;
    }
    this._term?.reset();
    this._disposeShellTerminal();
    this._starts = { agent: null, shell: null };
    this._startOutput = '';
    this._startDrops = { agent: 0, shell: 0 };
    this._toolsLog = false;
    this._runningFor = null;
    this._files = [];
    this._fileTree = null;
    this._remoteStatus = null;
    this._ports = [];
    this._release = null;
    this._mode = this._modeFromUrl();
    this._view = { ...(this._mine ?? this._view), q: '', metric: '' };
    this._mine = null;
    this._pane = { open: false, tab: 'logs', tabs: ['logs'] };
    this._paneMenu = '';
    this._offer = null;
    this._shownText = new Map();
    this._agentPending = [];
    this._agentRead = null;
    this._memoryNotice = null;
    this._stale = false;
    this._buildError = '';
    this._summary = EMPTY_SUMMARY;
    this._history = null;     // { versions: [{ sha, subject, time }], total }
    this._historyAll = false;
    this._gitError = null;
    this._committed = false;
    this._claudeLink = null;
    this._dismissOsc52();
    this._sharedFiles = [];
    this._lightbox = null;
    this._cancelAttach();
    this._attachDrag = null;
    this._selectedFiles = new Set();
    this._expandedDirs = new Set();
    this._searchResults = null;
    this._activeTab = 'agent';

    // Close every file/diff/image tab and dispose its monaco state.
    this._openFiles = [];
    this._openDiffs = [];
    this._openImages = [];
    this._markdownEditing = new Set();
    this._markdownCache.clear();
    this._markdownScroll.clear();
    this._mdShown = null;
    this._fileChangeListeners.forEach(d => d.dispose());
    this._fileChangeListeners.clear();
    this._fileModels.forEach(m => m.dispose());
    this._fileModels.clear();
    this._fileViewStates.clear();
    this._fileMtimes.clear();
    this._fileCleanVersions.clear();
    this._diffChangeListeners.forEach(d => d.dispose());
    this._diffChangeListeners.clear();
    this._diffModels.forEach(({ original, modified }) => { original?.dispose(); modified?.dispose(); });
    this._diffModels.clear();
    this._diffViewStates.clear();
    this._diffMtimes.clear();
    this._diffCleanVersions.clear();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._mq?.removeEventListener('change', this._mqHandler);
    window.removeEventListener('popstate', this._onPopState);
    document.removeEventListener('click', this._onMenuOutside);
    if (this._visibilityHandler) document.removeEventListener('visibilitychange', this._visibilityHandler);
    this._agentDoneUnseen = false;
    this._setAgentBusy(null);
    document.title = 'Loop';
    if (this._searchKeyHandler) window.removeEventListener('keydown', this._searchKeyHandler);
    this._sse?.close();
    this._sse = null;
    // updated() only rebuilds connections when the id changes, so forget the
    // one we were on — a re-attach with the same project must reconnect.
    this._connectedProjectId = null;
    this._termDataDisposable?.dispose();
    this._termResizeDisposable?.dispose();
    this._termWs?.close();
    clearTimeout(this._linkScanTimer);
    this._term?.dispose();
    this._term = null;
    this._termFit = null;
    this._termWs = null;
    this._disposeShellTerminal();
    clearInterval(this._pollInterval);
    this._pollInterval = null;
    this._fileChangeListeners.forEach(d => d.dispose());
    this._fileChangeListeners.clear();
    this._fileModels.forEach(m => m.dispose());
    this._fileModels.clear();
    this._fileViewStates.clear();
    this._diffModels.forEach(({ original, modified }) => { original?.dispose(); modified?.dispose(); });
    this._diffModels.clear();
    this._diffViewStates.clear();
    this._diffChangeListeners.forEach(d => d.dispose());
    this._diffChangeListeners.clear();
    this._diffMtimes.clear();
    this._diffCleanVersions.clear();
    this._monacoEditor?.dispose();
    this._monacoEditor = null;
    this._monacoDiffEditor?.dispose();
    this._monacoDiffEditor = null;
    this._styleObserver?.disconnect();
    this._styleObserver = null;
  }

  // `kind` is 'agent' | 'shell' — both run in the same per-project sandbox
  // container and share all the terminal machinery; only the agent terminal
  // scans its output for claude.com links.
  _initTerminal(kind = 'agent') {
    const isAgent = kind === 'agent';
    const el = this.shadowRoot.querySelector(isAgent ? '#xterm-container' : '#xterm-shell-container');
    if (!el) return;
    const term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontFamily: '"Cascadia Code", ui-monospace, monospace',
      fontSize: 13,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    // Size the terminal and follow its container before anything optional:
    // if the WebGL renderer can't start (no WebGL2: hardware acceleration
    // off, a blocklisted GPU, a remote desktop), xterm keeps its DOM
    // renderer, and the terminal must still fill its pane.
    fit.fit();
    new ResizeObserver(() => fit?.fit()).observe(el);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch (err) {
      console.warn('terminal: WebGL renderer unavailable, using the DOM renderer:', err?.message ?? err);
    }

    term.attachCustomKeyEventHandler((e) => {
      // ctrl+c with selection: copy to clipboard instead of sending ^C
      if (e.type === 'keydown' && e.ctrlKey && e.key === 'c' && term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection()).catch(() => {});
        return false;
      }
      // ctrl+v: let the browser paste. Returning false only stops xterm
      // sending ^V; the keydown's default still fires a paste event, which
      // xterm handles itself. (Reading the clipboard here as well pasted
      // twice once the browser allowed clipboard reads.)
      if (e.type === 'keydown' && e.ctrlKey && e.key === 'v') return false;
      return true;
    });

    // OSC 52 (`ESC ] 52 ; <targets> ; <base64> BEL`) is how TUI apps like
    // Claude Code put a mouse selection on the clipboard. xterm.js ignores it
    // by default, so the app reports "Sent N chars via OSC 52" and nothing lands.
    term.parser.registerOscHandler(52, (payload) => {
      this._handleOsc52(kind, payload);
      return true;
    });

    if (isAgent) { this._term = term; this._termFit = fit; }
    else { this._shellTerm = term; this._shellFit = fit; }

    this._attachTouchScroll(el, () => (isAgent ? this._term : this._shellTerm));

    // A pasted file (a screenshot, a copied image or file) is uploaded and its
    // path typed instead (_attachFiles). Not when the clipboard also holds
    // other text: a spreadsheet's cells come with a picture of them, and
    // should paste as text (a file copied in Finder comes with just its name).
    // In the capture phase, so xterm never pastes it as well. The container
    // outlives its terminal, hence the guard.
    if (!el._attachPaste) {
      el._attachPaste = true;
      el.addEventListener('paste', (e) => {
        const data = e.clipboardData;
        const files = Array.from(data?.files ?? []);
        if (!files.length) return;
        const text = data.getData('text/plain').trim();
        if (text && !text.split(/[\r\n]+/).every(line => files.some(f => f.name === line.trim()))) return;
        e.preventDefault();
        e.stopPropagation();
        this._attachFiles(files.map(file => ({ file, dir: '' })), kind);
      }, true);
    }

    this._connectWs(kind);
  }

  // Touch-drag scrolling for a terminal container. xterm.js only scrolls on
  // touch when the app hasn't enabled mouse tracking *and* the buffer has
  // scrollback — so in Claude Code (mouse mode) or vim/less (alt buffer) a swipe
  // does nothing. Instead, turn the drag into synthetic wheel events on the
  // terminal element: xterm then does exactly what it does for a mouse wheel in
  // every mode (scroll the viewport, send wheel reports, or send arrow keys).
  // Listeners sit on the container in the capture phase so xterm's own touch
  // handlers never see a drag and can't double-scroll. Taps are left alone so
  // they still focus the terminal. The container outlives a disposed terminal
  // (it is re-initialised in place), hence the once-per-element guard and the
  // `getTerm` lookup.
  _attachTouchScroll(el, getTerm) {
    if (el._touchScroll) return;
    el._touchScroll = true;

    let lastY = 0, lastX = 0, startY = 0, startX = 0;
    let dragging = false, tracking = false;
    let samples = [];        // recent { t, y } for release velocity
    let momentum = 0;        // rAF id of the fling animation

    const wheel = (deltaY, x, y) => {
      const target = getTerm()?.element;
      if (!target || !deltaY) return;
      target.dispatchEvent(new WheelEvent('wheel', {
        deltaY, deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        clientX: x, clientY: y, bubbles: true, cancelable: true,
      }));
    };
    const stopMomentum = () => { cancelAnimationFrame(momentum); momentum = 0; };

    el.addEventListener('touchstart', (e) => {
      stopMomentum();
      if (e.touches.length !== 1) { tracking = false; return; }
      const t = e.touches[0];
      startX = lastX = t.clientX;
      startY = lastY = t.clientY;
      samples = [{ t: e.timeStamp, y: t.clientY }];
      dragging = false;
      tracking = true;
    }, { capture: true, passive: true });

    el.addEventListener('touchmove', (e) => {
      if (!tracking || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!dragging) {
        const dy = Math.abs(t.clientY - startY), dx = Math.abs(t.clientX - startX);
        if (dy < 8 || dy < dx) return;   // not (yet) a vertical scroll
        dragging = true;
      }
      e.preventDefault();
      e.stopPropagation();
      // Finger moving up reveals later lines, i.e. a positive wheel delta.
      wheel(lastY - t.clientY, t.clientX, t.clientY);
      lastX = t.clientX;
      lastY = t.clientY;
      samples.push({ t: e.timeStamp, y: t.clientY });
      while (samples.length > 2 && e.timeStamp - samples[0].t > 100) samples.shift();
    }, { capture: true, passive: false });

    const end = () => {
      if (!tracking) return;
      tracking = false;
      if (!dragging) return;
      // Fling: keep scrolling with the release velocity, decaying each frame.
      const first = samples[0], last = samples[samples.length - 1];
      const dt = last.t - first.t;
      let v = dt > 0 ? (first.y - last.y) / dt : 0;   // px/ms, positive = down
      if (Math.abs(v) < 0.3) return;
      let prev = performance.now();
      const step = (now) => {
        const elapsed = Math.min(now - prev, 50);
        prev = now;
        wheel(v * elapsed, lastX, lastY);
        v *= Math.pow(0.95, elapsed / 16);
        momentum = Math.abs(v) > 0.05 ? requestAnimationFrame(step) : 0;
      };
      momentum = requestAnimationFrame(step);
    };
    el.addEventListener('touchend', end, { capture: true });
    el.addEventListener('touchcancel', end, { capture: true });
  }

  // Whether a terminal waits for the user: its sandbox was stopped or didn't
  // start, and connecting would start it again.
  _startHeld(kind) {
    return ['failed', 'stopped'].includes(this._starts[kind]?.state);
  }

  // How far a terminal's sandbox is, from the server (session-start.js).
  _onStart(kind, status, ws) {
    const prev = this._starts[kind];
    const next = nextStart(prev, status);
    this._starts = { ...this._starts, [kind]: next };
    if (next.state === 'ready') {
      this._startDrops[kind] = 0;
      if (this._startOutput === kind) this._startOutput = '';
      this._nudge(kind, ws, 1000);
    } else if (next.step === 'open' && prev?.step !== 'open') {
      // Its first drawing may have come before anyone was attached.
      this._nudge(kind, ws, 3000, true);
    }
  }

  // HACK: send Ctrl-L and a resize to trigger a redraw. The Ctrl-L causes Claude
  // Code to repaint the screen, and the resize nudges the PTY into the correct
  // dimensions after layout settles. A proper fix would require full TTY output
  // record/replay so reconnecting clients see current state.
  // No Ctrl-L for the shell: there it would just wipe the visible scrollback.
  _nudge(kind, ws, ms, again = false) {
    setTimeout(() => {
      const isAgent = kind === 'agent';
      if (ws.readyState !== WebSocket.OPEN || (isAgent ? this._termWs : this._shellWs) !== ws) return;
      if (again && this._starts[kind]?.step !== 'open') return;
      const term = isAgent ? this._term : this._shellTerm;
      (isAgent ? this._termFit : this._shellFit)?.fit();
      if (isAgent) ws.send(JSON.stringify({ type: 'input', data: '\x0c' }));
      ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      if (again) this._nudge(kind, ws, ms, true);
    }, ms);
  }

  _retryStart(kind) {
    this._starts = { ...this._starts, [kind]: null };
    this._startOutput = '';
    this._startDrops[kind] = 0;
    if (!(kind === 'agent' ? this._termWs : this._shellWs)) this._connectWs(kind);
  }

  // Closing "What's running" after stopping something: there may be room now
  // for whatever had none.
  _closeRunning({ stopped }) {
    this._runningFor = null;
    if (!stopped) return;
    for (const kind of ['agent', 'shell']) {
      if (this._starts[kind]?.state === 'failed' && this._starts[kind].reason === 'quota') this._retryStart(kind);
    }
  }

  _renderStart(kind) {
    const status = this._starts[kind];
    if (status?.state === 'ready') {
      if (!status.warning || this._dismissedWarnings.has(status.warning)) return '';
      return html`<div class="start-warning" role="status"><span>${status.warning}</span>
        ${status.toolsFailed ? html`<button @click=${() => this._openLogs('tools')}>See log</button>` : ''}
        <button @click=${() => { this._dismissedWarnings.add(status.warning); this.requestUpdate(); }}>Dismiss</button></div>`;
    }
    return html`<loop-sandbox-start .status=${status} kind=${kind} agent=${AGENTS.find(a => a.id === agentId(this.project?.agentCli)).label}
      ?output=${this._startOutput === kind}
      @retry=${() => this._retryStart(kind)}
      @running=${() => { this._runningFor = { kind, resource: status?.resource ?? '' }; }}
      @output=${() => { this._startOutput = this._startOutput === kind ? '' : kind; }}></loop-sandbox-start>`;
  }

  _connectWs(kind = 'agent') {
    if (!this.project) return;
    const isAgent = kind === 'agent';
    const term = isAgent ? this._term : this._shellTerm;
    const fit = isAgent ? this._termFit : this._shellFit;
    if (!term) return;

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/projects/${this.project.id}/ws/${kind}`);
    ws.binaryType = 'arraybuffer';
    if (isAgent) this._termWs = ws; else this._shellWs = ws;

    ws.onopen = () => {
      fit?.fit();
      const { cols, rows } = term;
      ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    };

    ws.onmessage = ({ data }) => {
      // Text frames are Loop's, binary ones the terminal's.
      if (!(data instanceof ArrayBuffer)) {
        const { type, ...status } = JSON.parse(data);
        if (type === 'sandbox' && (isAgent ? this._termWs : this._shellWs) === ws) this._onStart(kind, status, ws);
        return;
      }
      term.write(new Uint8Array(data));
      if (isAgent) this._scheduleLinkScan();
    };

    ws.onclose = () => {
      if ((isAgent ? this._termWs : this._shellWs) !== ws) return;
      if (isAgent) this._termWs = null; else this._shellWs = null;
      if (this._startHeld(kind)) return;
      // It opened but ended before it drew anything, again and again.
      if (this._starts[kind]?.step === 'open' && ++this._startDrops[kind] >= 3) {
        this._starts = { ...this._starts, [kind]: { state: 'failed', reason: 'error', message: 'The sandbox is having trouble starting. Check back in a few minutes.' } };
        return;
      }
      term.write('\r\n\x1b[31m[Disconnected — reconnecting…]\x1b[0m\r\n');
      setTimeout(() => {
        if ((isAgent ? this._term : this._shellTerm) === term && !(isAgent ? this._termWs : this._shellWs) && !this._startHeld(kind)) this._connectWs(kind);
      }, 3000);
    };

    const dataDisposable = isAgent ? this._termDataDisposable : this._shellDataDisposable;
    const resizeDisposable = isAgent ? this._termResizeDisposable : this._shellResizeDisposable;
    dataDisposable?.dispose();
    resizeDisposable?.dispose();

    // Nothing typed reaches a sandbox that isn't ready: it would go to the
    // script starting it.
    const onData = term.onData(data => {
      if (ws.readyState === WebSocket.OPEN && this._starts[kind]?.state === 'ready') {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    const onResize = term.onResize(({ cols, rows }) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols, rows }));
      }
    });

    if (isAgent) {
      this._termDataDisposable = onData;
      this._termResizeDisposable = onResize;
    } else {
      this._shellDataDisposable = onData;
      this._shellResizeDisposable = onResize;
    }
  }

  // Tear down the shell terminal entirely — it is recreated on demand the next
  // time the tab is opened (and must not outlive a project switch).
  _disposeShellTerminal() {
    if (this._shellWs) {
      this._shellWs.onclose = null;   // don't let the reconnect timer fire
      this._shellWs.close();
      this._shellWs = null;
    }
    this._shellDataDisposable?.dispose();
    this._shellDataDisposable = null;
    this._shellResizeDisposable?.dispose();
    this._shellResizeDisposable = null;
    this._shellTerm?.dispose();
    this._shellTerm = null;
    this._shellFit = null;
  }

  // Watch the terminal screen buffer for claude.com links and surface a
  // click helper so the user doesn't have to select/copy/paste them.
  // The debounce is capped: Claude Code animates a spinner while it waits for
  // authentication, repainting faster than the 300ms idle window, so a plain
  // debounce is reset forever and never fires — exactly when a login link is on
  // screen. Guarantee a scan at least once per second however busy the stream.
  _scheduleLinkScan() {
    const now = Date.now();
    if (!this._linkScanDeadline) this._linkScanDeadline = now + 1000;
    clearTimeout(this._linkScanTimer);
    if (now >= this._linkScanDeadline) {
      this._linkScanDeadline = null;
      this._scanForLinks();
      return;
    }
    this._linkScanTimer = setTimeout(() => {
      this._linkScanDeadline = null;
      this._scanForLinks();
    }, Math.min(300, this._linkScanDeadline - now));
  }

  _scanForLinks() {
    if (!this._term) return;
    const buf = this._term.buffer.active;
    const cols = this._term.cols;
    // Characters that can legitimately appear inside a URL. Used to decide
    // whether a row that runs to the terminal edge is a wrapped URL.
    const urlChar = /[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/;
    // Vertical box-drawing glyphs. Claude Code prints login URLs inside a
    // bordered box, so a wrapped URL is bracketed by these rather than running
    // to the terminal edge.
    const border = '│┃║|';

    // Split a row into its content plus whether that content runs all the way
    // to the row's right edge — the border for a boxed row, the terminal edge
    // otherwise. `full` is what marks a row as a candidate wrapped URL.
    const unbox = (raw) => {
      const start = raw.length - raw.trimStart().length;
      const end = raw.trimEnd().length;   // exclusive
      if (end - start >= 2 && border.includes(raw[start]) && border.includes(raw[end - 1])) {
        const inner = raw.slice(start + 1, end - 1);
        // Allow the single space of padding boxes leave before the border.
        return { text: inner.trim(), full: inner.trimEnd().length >= inner.length - 1 };
      }
      return { text: raw.slice(0, end).trim(), full: raw.length >= cols && raw[cols - 1] !== ' ' };
    };

    // Rebuild logical lines. xterm's `isWrapped` flag is unreliable for the way
    // Claude Code emits these links, so we also stitch a row onto the next one
    // whenever it's filled all the way to the last column and ends with a valid
    // URL character — a strong signal the URL continues on the following row.
    const lines = [];
    let current = '';
    let continuing = false;
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      // `false` keeps trailing whitespace so we can locate the row's edges.
      const raw = line.translateToString(false);
      const { text, full: filledToEdge } = unbox(raw);
      if (continuing) {
        current += text;
      } else {
        if (current) lines.push(current);
        current = text;
      }
      const endsWithUrlChar = text.length > 0 && urlChar.test(text[text.length - 1]);
      const nextWrapped = buf.getLine(i + 1)?.isWrapped;
      continuing = !!nextWrapped || (filledToEdge && endsWithUrlChar);
    }
    if (current) lines.push(current);

    // Box-drawing glyphs are excluded so an unstitched border can't be absorbed
    // into the URL, which would silently produce a broken link.
    const matches = lines.join('\n').match(/https:\/\/claude\.com[^\s'"`<>─-╿]*/g);
    if (!matches || !matches.length) {
      this._claudeLink = null;
      return;
    }
    // Most recent match, minus trailing punctuation that isn't part of the URL.
    const link = matches[matches.length - 1].replace(/[.,;:!?)\]}>]+$/, '');
    if (link === this._dismissedLink) return;
    if (link !== this._claudeLink) this._claudeLink = link;
  }

  _openClaudeLink() {
    if (this._claudeLink) window.open(this._claudeLink, '_blank', 'noopener,noreferrer');
    this._claudeLink = null;
  }

  _dismissClaudeLink() {
    this._dismissedLink = this._claudeLink;
    this._claudeLink = null;
  }

  _handleOsc52(kind, payload) {
    const sep = payload.indexOf(';');
    const b64 = sep === -1 ? payload : payload.slice(sep + 1);
    if (!b64 || b64 === '?') return;   // clipboard read request — never answer it
    let text;
    try {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      text = new TextDecoder().decode(bytes);
    } catch {
      return;
    }
    if (!text) return;
    clearTimeout(this._osc52Timer);
    this._osc52Copy = { kind, text, copied: false };
    // The selection came from a mouse gesture, so the browser often still allows
    // a direct write. If not (insecure http origin, expired activation) the toast
    // keeps a Copy button, whose click is a fresh gesture.
    this._writeClipboard(text, false).then(ok => {
      if (ok && this._osc52Copy?.text === text) this._markOsc52Copied();
    });
  }

  async _writeClipboard(text, fromGesture) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fall through */ }
    if (!fromGesture) return false;
    // execCommand fallback for non-secure origins, where navigator.clipboard is absent.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
    (this._osc52Copy?.kind === 'shell' ? this._shellTerm : this._term)?.focus();
    return ok;
  }

  async _copyOsc52() {
    if (!this._osc52Copy) return;
    if (await this._writeClipboard(this._osc52Copy.text, true)) this._markOsc52Copied();
  }

  _markOsc52Copied() {
    this._osc52Copy = { ...this._osc52Copy, copied: true };
    clearTimeout(this._osc52Timer);
    this._osc52Timer = setTimeout(() => { this._osc52Copy = null; }, 2500);
  }

  _dismissOsc52() {
    clearTimeout(this._osc52Timer);
    this._osc52Copy = null;
  }

  _renderOsc52Toast(kind) {
    const c = this._osc52Copy;
    if (!c || c.kind !== kind) return '';
    const preview = c.text.length > 200 ? `${c.text.slice(0, 200)}…` : c.text;
    return html`
      <div class="claude-link-toast">
        <span class="claude-link-icon">${c.copied ? iconCheck : iconCopy}</span>
        <div class="claude-link-body">
          <div class="claude-link-label">
            ${c.copied ? `Copied ${c.text.length} chars` : `Copy ${c.text.length} chars to clipboard?`}
          </div>
          <span class="claude-link-url" title=${preview}>${preview}</span>
        </div>
        ${c.copied ? '' : html`<button class="claude-link-open" @click=${() => this._copyOsc52()}>Copy</button>`}
        <button class="claude-link-dismiss" @click=${() => this._dismissOsc52()} title="Dismiss">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 6 6 18M6 6l12 12"/>
          </svg>
        </button>
      </div>
    `;
  }

  async _loadChanges() {
    if (!this.project) return;
    this._loading = true;
    try {
      const [changesRes, remoteRes] = await Promise.all([
        fetch(`/api/projects/${this.project.id}/changes`),
        fetch(`/api/projects/${this.project.id}/remote-status`),
      ]);
      if (changesRes.ok) this._files = await changesRes.json();
      if (remoteRes.ok) this._remoteStatus = await remoteRes.json();
    } catch (e) {
      console.error('Failed to load changes', e);
    } finally {
      this._loading = false;
    }
  }

  async _loadFileTree() {
    if (!this.project) return;
    this._filesLoading = true;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/files`);
      if (res.ok) this._fileTree = await res.json();
    } catch (e) {
      console.error('Failed to load file tree', e);
    } finally {
      this._filesLoading = false;
    }
  }

  // `items` are `{ file, dir }` (dir relative to the drop target, '' for the
  // target itself) and `{ dir }` for an empty directory to create.
  async _uploadFiles(items, dirPath) {
    if (!items.length || !this.project) return;
    this._uploading = true;
    this._uploadError = null;
    const join = (a, b) => [a, b].filter(Boolean).join('/');
    const progress = {
      done: 0,
      total: items.length,
      loaded: 0,
      totalBytes: items.reduce((n, { file }) => n + (file?.size ?? 0), 0),
      name: '',
    };
    this._uploadProgress = { ...progress };
    try {
      for (const { file, dir: relDir } of items) {
        const dir = join(dirPath, relDir);
        progress.name = join(relDir, file?.name);
        this._uploadProgress = { ...progress };
        if (!file) {
          const res = await fetch(`/api/projects/${this.project.id}/fs/mkdir`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: dir }),
          });
          if (!res.ok) throw new Error(`${dir}: could not create folder (${res.status})`);
          progress.done++;
          continue;
        }
        // Send the file as the raw request body: base64 in a JSON body inflates
        // large files by a third and has to be built as one giant string first.
        const url = `/api/projects/${this.project.id}/upload-raw`
          + `?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}`;
        const base = progress.loaded;
        let res;
        try {
          res = await this._postWithProgress(url, file, sent => {
            this._uploadProgress = { ...progress, loaded: base + sent };
          });
        } catch (e) {
          throw new Error(`${join(relDir, file.name)}: ${e.message}`);
        }
        if (!res.ok) {
          let detail = null;
          try { detail = JSON.parse(res.body); } catch {}
          throw new Error(`${join(relDir, file.name)}: ${detail?.error || `upload failed (${res.status})`}`);
        }
        progress.loaded = base + file.size;
        progress.done++;
      }
      await this._loadFileTree();
      this._loadChanges();
    } catch (e) {
      console.error('Upload failed', e);
      this._uploadError = e.message;
    } finally {
      this._uploading = false;
      this._uploadProgress = null;
    }
  }

  // fetch() can't report upload progress, so this one goes through XHR.
  // Resolves with { ok, status, body } once the response arrives.
  _postWithProgress(url, body, onProgress, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new Error('upload aborted')); return; }
      const xhr = new XMLHttpRequest();
      signal?.addEventListener('abort', () => xhr.abort(), { once: true });
      xhr.open('POST', url);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = e => onProgress(e.loaded);
      xhr.onload = () => resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        status: xhr.status,
        body: xhr.responseText,
      });
      xhr.onerror = () => reject(new Error('network error'));
      xhr.onabort = () => reject(new Error('upload aborted'));
      xhr.send(body);
    });
  }

  // Items for the sidebar status bar: git errors, upload errors and upload progress.
  _statusItems() {
    const items = [];
    if (this._gitError) {
      items.push({ id: 'git-error', label: this._gitError.label, detail: this._gitError.message, error: true, dismissible: true });
    }
    if (this._uploadError) {
      items.push({ id: 'upload-error', label: 'Upload failed', detail: this._uploadError, error: true, dismissible: true });
    }
    const p = this._uploadProgress;
    if (!p) return items;
    if (p.total === null) return [...items, { id: 'upload', label: 'Preparing upload…', progress: null }];
    const fmt = n => n < 1024 * 1024 ? `${Math.round(n / 1024)} KB`
      : n < 1024 ** 3 ? `${(n / 1024 / 1024).toFixed(1)} MB`
      : `${(n / 1024 ** 3).toFixed(2)} GB`;
    return [...items, {
      id: 'upload',
      label: `Uploading ${Math.min(p.done + 1, p.total)}/${p.total}`,
      detail: p.totalBytes ? `${fmt(p.loaded)} / ${fmt(p.totalBytes)} · ${p.name}` : p.name,
      progress: p.totalBytes ? p.loaded / p.totalBytes : p.done / p.total,
    }];
  }

  _onTreeDragOver(e, dirPath) {
    const isInternal = e.dataTransfer.types.includes('text/x-loop-filepath');
    const isExternalFile = e.dataTransfer.types.includes('Files');
    if (!isInternal && !isExternalFile) return;
    if (isInternal && this._draggingPath) {
      const itemsToMove = this._selectedFiles.has(this._draggingPath)
        ? [...this._selectedFiles]
        : [this._draggingPath];
      if (itemsToMove.some(p => dirPath === p || (dirPath && dirPath.startsWith(p + '/')))) return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = isInternal ? 'move' : 'copy';
    this._dragOverFiles = isExternalFile;
    this._dropTargetDir = dirPath;
  }

  _onTreeDragLeave(e) {
    if (!e.currentTarget.contains(e.relatedTarget)) {
      this._dragOverFiles = false;
      this._dropTargetDir = null;
    }
  }

  _onTreeDrop(e, dirPath) {
    e.preventDefault();
    e.stopPropagation();
    const dir = dirPath ?? this._dropTargetDir;
    this._dragOverFiles = false;
    this._dropTargetDir = null;
    this._draggingPath = null;
    const internalPath = e.dataTransfer.getData('text/x-loop-filepath');
    if (internalPath) {
      const pathsToMove = this._selectedFiles.has(internalPath) && this._selectedFiles.size > 1
        ? this._filterTopLevelPaths([...this._selectedFiles])
        : [internalPath];
      this._moveItems(pathsToMove, dir ?? '');
      return;
    }
    // A dropped folder shows up in `dataTransfer.files` as an unreadable
    // pseudo-file, so walk the entries instead. They must be taken now: the
    // DataTransfer is emptied once this handler returns.
    const entries = Array.from(e.dataTransfer.items ?? [])
      .filter(item => item.kind === 'file')
      .map(item => item.webkitGetAsEntry?.())
      .filter(Boolean);
    if (entries.length) {
      this._uploadProgress = { done: 0, total: null };
      this._collectDroppedEntries(entries)
        .then(items => this._uploadFiles(items, dir))
        .catch(err => { this._uploadError = err.message; })
        .finally(() => { if (!this._uploading) this._uploadProgress = null; });
      return;
    }
    const files = Array.from(e.dataTransfer.files);
    if (files.length) this._uploadFiles(files.map(file => ({ file, dir: '' })), dir);
  }

  // Flatten dropped FileSystemEntries into `_uploadFiles` items, keeping each
  // file's folder relative to the drop target. Empty folders become `{ dir }`.
  async _collectDroppedEntries(entries, relDir = '') {
    const items = [];
    for (const entry of entries) {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        items.push({ file, dir: relDir });
      } else if (entry.isDirectory) {
        const sub = relDir ? `${relDir}/${entry.name}` : entry.name;
        const reader = entry.createReader();
        const children = [];
        // readEntries returns results in batches (100 in Chrome) until empty.
        for (;;) {
          const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (!batch.length) break;
          children.push(...batch);
        }
        if (children.length) items.push(...await this._collectDroppedEntries(children, sub));
        else items.push({ dir: sub });
      }
    }
    return items;
  }

  // Giving the agent files without adding them to the project
  // (backend/src/uploads.js): drop them on its terminal, paste one (a
  // screenshot), or attach them on a phone. They're uploaded as one batch to
  // a directory every sandbox of the project sees, then their paths are typed
  // at the terminal's cursor, or into the message being written on a phone
  // (`into: 'input'`), for the user to finish and send. The shell's terminal
  // takes them too, as bare paths. One at a time; the card over the terminal
  // shows progress and cancels.

  // Begins an attach. Its AbortController cancels it and tells it apart from
  // a later one; the card shows only once it has taken a moment.
  _startAttach(kind, into) {
    const abort = new AbortController();
    this._attachAbort = abort;
    this._attach = { kind, into, phase: 'collecting', shown: false };
    setTimeout(() => {
      if (this._attachAbort === abort && this._attach) this._attach = { ...this._attach, shown: true };
    }, 300);
    return abort;
  }

  _cancelAttach() {
    const abort = this._attachAbort;
    this._attachAbort = null;
    this._attach = null;
    abort?.abort();
  }

  // Why files can't be given now, or null.
  _attachRefusal(kind, into) {
    if (into === 'terminal' && this._starts[kind]?.state !== 'ready') {
      return `Wait for the ${kind === 'shell' ? 'shell' : 'agent'} to start, then try again.`;
    }
    return null;
  }

  _attachFailed(kind, into, error) {
    this._attachAbort = null;
    this._attach = { kind, into, phase: 'error', error, shown: true };
  }

  // `items` as for _uploadFiles: `{ file, dir }`, dir relative to what was
  // dropped. Empty folders are left out.
  async _attachFiles(items, kind, into = 'terminal', abort = null) {
    if (!this.project) return;
    if (!abort) {
      if (this._attachAbort) return;
      const refusal = this._attachRefusal(kind, into);
      if (refusal) { this._attachFailed(kind, into, refusal); return; }
      abort = this._startAttach(kind, into);
    }
    const files = items.filter(i => i.file);
    if (!files.length) { this._attachFailed(kind, into, 'There were no files in that.'); return; }
    const projectId = this.project.id;
    const state = {
      ...this._attach, phase: 'uploading', name: '', done: 0, total: files.length,
      loaded: 0, totalBytes: files.reduce((n, { file }) => n + file.size, 0),
    };
    const update = changes => {
      Object.assign(state, changes);
      if (this._attachAbort === abort) this._attach = { ...state, shown: this._attach?.shown };
    };
    update({});
    let batch = null;
    const answers = [];
    try {
      for (const { file, dir } of files) {
        const rel = dir ? `${dir}/${file.name}` : file.name;
        update({ name: rel });
        const url = `/api/projects/${projectId}/attachments?path=${encodeURIComponent(rel)}`
          + (batch ? `&batch=${batch}` : '');
        const base = state.loaded;
        const res = await this._postWithProgress(url, file, sent => update({ loaded: base + sent }), abort.signal);
        let answer = null;
        try { answer = JSON.parse(res.body); } catch {}
        if (!res.ok || !answer?.path) {
          throw new Error(answer?.error || (res.status === 413 ? 'That file is too large.' : 'The upload failed.'));
        }
        batch = answer.batch;
        answers.push(answer);
        update({ loaded: base + file.size, done: state.done + 1 });
      }
    } catch (e) {
      if (batch) fetch(`/api/projects/${projectId}/attachments/${batch}`, { method: 'DELETE' }).catch(() => {});
      if (this._attachAbort !== abort) return;   // cancelled, or another project now
      const name = files.length > 1 ? `${state.name}: ` : '';
      this._attachFailed(kind, into, `${name}${e.message === 'network error' ? 'The connection to Loop was lost.' : e.message}`);
      return;
    }
    if (this._attachAbort !== abort) {
      fetch(`/api/projects/${projectId}/attachments/${batch}`, { method: 'DELETE' }).catch(() => {});
      return;
    }
    this._attachAbort = null;
    this._attach = null;
    this._typeAttached(kind, into, this._attachedText(answers, kind));
  }

  // One entry per thing given, a file or a whole folder, each labelled for the
  // agent so it knows what the user did; bare paths for the shell. The paths
  // need no quoting (uploads.js keeps names to safe characters).
  _attachedText(answers, kind) {
    const tops = new Map();   // path -> whether it's a folder
    for (const { dir, path } of answers) {
      const [top, ...rest] = path.slice(dir.length + 1).split('/');
      const full = `${dir}/${top}`;
      tops.set(full, tops.get(full) || rest.length > 0);
    }
    if (kind === 'shell') return `${[...tops.keys()].join(' ')} `;
    return `${[...tops].map(([path, folder]) => `(uploaded ${folder ? 'folder' : 'file'}: ${path})`).join(' ')} `;
  }

  _typeAttached(kind, into, text) {
    if (into === 'input') {
      const typed = this._mobileInput;
      this._mobileInput = typed.trim() ? `${typed.replace(/\s*$/, ' ')}${text}` : text;
      this.updateComplete.then(() => this.shadowRoot.querySelector('.mobile-input-textarea')?.focus());
      return;
    }
    const term = kind === 'shell' ? this._shellTerm : this._term;
    term?.paste(text);
    term?.focus();
  }

  _onTermDragOver(e, kind) {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (this._attachDrag !== kind) this._attachDrag = kind;
  }

  _onTermDragLeave(e) {
    if (!e.currentTarget.contains(e.relatedTarget)) this._attachDrag = null;
  }

  _onTermDrop(e, kind) {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    this._attachDrag = null;
    if (this._attachAbort) return;
    const refusal = this._attachRefusal(kind, 'terminal');
    if (refusal) { this._attachFailed(kind, 'terminal', refusal); return; }
    // As in _onTreeDrop: folders only come as entries, taken before returning.
    const entries = Array.from(e.dataTransfer.items ?? [])
      .filter(item => item.kind === 'file')
      .map(item => item.webkitGetAsEntry?.())
      .filter(Boolean);
    const files = Array.from(e.dataTransfer.files);
    const abort = this._startAttach(kind, 'terminal');
    const items = entries.length
      ? this._collectDroppedEntries(entries)
      : Promise.resolve(files.map(file => ({ file, dir: '' })));
    items
      .then(found => { if (this._attachAbort === abort) this._attachFiles(found, kind, 'terminal', abort); })
      .catch(err => { if (this._attachAbort === abort) this._attachFailed(kind, 'terminal', err.message); });
  }

  // The phone's attach button's file picker: its files into the message.
  _onAttachPicked(e) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';   // picking the same file again still fires `change`
    if (files.length) this._attachFiles(files.map(file => ({ file, dir: '' })), this._activeTab === 'shell' ? 'shell' : 'agent', 'input');
  }

  _renderAttach(kind) {
    const a = this._attach?.kind === kind && this._attach.shown ? this._attach : null;
    const drop = this._attachDrag === kind;
    if (!a && !drop) return '';
    const pct = a?.phase === 'uploading' && a.totalBytes ? Math.round((a.loaded / a.totalBytes) * 100) : null;
    return html`
      ${drop ? html`
        <div class="attach-drop">
          <div class="attach-drop-label">
            ${iconPaperclip}
            <div>
              ${this._attachAbort ? html`<div>Wait for the upload under way to finish.</div>` : html`
                <div>${kind === 'shell' ? 'Drop to upload, and type the path in the shell' : 'Drop to give the agent these files'}</div>
                <div class="attach-drop-note">They aren't added to the project.</div>`}
            </div>
          </div>
        </div>` : ''}
      ${a ? html`
        <div class="attach-card ${a.phase === 'error' ? 'error' : ''}" role=${a.phase === 'error' ? 'alert' : 'status'}>
          ${a.phase === 'error' ? html`
            <div class="attach-body">
              <div class="attach-title">Couldn't upload</div>
              <div class="attach-detail">${a.error}</div>
            </div>
            <button class="attach-btn" @click=${() => { this._attach = null; }}>Dismiss</button>
          ` : html`
            <div class="attach-body">
              <div class="attach-title">${a.phase === 'collecting' ? 'Getting the files ready…'
                : a.total === 1 ? `Uploading ${a.name}` : `Uploading ${Math.min(a.done + 1, a.total)} of ${a.total}`}</div>
              <div class="attach-bar ${pct === null ? 'busy' : ''}"><div style=${pct === null ? '' : `width:${pct}%`}></div></div>
              ${a.phase === 'uploading' ? html`<div class="attach-detail">
                ${this._formatSize(a.loaded)} of ${this._formatSize(a.totalBytes)}${a.total > 1 ? html` · ${a.name}` : ''}</div>` : ''}
            </div>
            <button class="attach-btn" @click=${() => this._cancelAttach()}>Cancel</button>
          `}
        </div>` : ''}
    `;
  }

  async _moveItems(fromPaths, toDir) {
    if (!this.project) return;
    for (const fromPath of fromPaths) {
      const name = fromPath.split('/').pop();
      const newPath = toDir ? `${toDir}/${name}` : name;
      if (newPath === fromPath) continue;
      try {
        const res = await fetch(`/api/projects/${this.project.id}/fs/rename`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPath: fromPath, newPath }),
        });
        if (res.ok) {
          const affectedFiles = this._openFiles.filter(f => f.path === fromPath || f.path.startsWith(fromPath + '/'));
          affectedFiles.forEach(f => this._confirmClose(f.path));
          const affectedImages = this._openImages.filter(p => p === fromPath || p.startsWith(fromPath + '/'));
          affectedImages.forEach(p => this._closeImage(p));
        }
      } catch (e) {
        console.error('Failed to move', fromPath, e);
      }
    }
    await this._loadFileTree();
    this._loadChanges();
  }

  _getFlatPaths(nodes = this._fileTree ?? [], parentPath = '') {
    const result = [];
    for (const node of nodes) {
      const nodePath = parentPath ? `${parentPath}/${node.name}` : node.name;
      result.push(nodePath);
      if (node.type === 'dir' && this._expandedDirs.has(nodePath) && node.children) {
        result.push(...this._getFlatPaths(node.children, nodePath));
      }
    }
    return result;
  }

  _isDirPath(path, nodes = this._fileTree, parentPath = '') {
    for (const node of nodes ?? []) {
      const nodePath = parentPath ? `${parentPath}/${node.name}` : node.name;
      if (nodePath === path) return node.type === 'dir';
      if (node.type === 'dir' && path.startsWith(nodePath + '/')) {
        return this._isDirPath(path, node.children, nodePath);
      }
    }
    return false;
  }

  // True when focus is in a text field, the editor, or a terminal — anywhere a
  // key press belongs to that widget rather than to the file tree.
  _isTypingTarget() {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (!el) return false;
    if (/^(input|textarea|select)$/i.test(el.tagName)) return true;
    if (el.isContentEditable) return true;
    return !!el.closest?.('.monaco-editor, .xterm');
  }

  _filterTopLevelPaths(paths) {
    return paths.filter(p => !paths.some(other => other !== p && p.startsWith(other + '/')));
  }

  _handleNodeClick(e, nodePath, isDir = false) {
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(this._selectedFiles);
      if (next.has(nodePath)) next.delete(nodePath);
      else next.add(nodePath);
      this._selectedFiles = next;
      this._lastSelectedFile = nodePath;
    } else if (e.shiftKey && this._lastSelectedFile) {
      const flatPaths = this._getFlatPaths();
      const lastIdx = flatPaths.indexOf(this._lastSelectedFile);
      const currIdx = flatPaths.indexOf(nodePath);
      if (lastIdx >= 0 && currIdx >= 0) {
        const [from, to] = lastIdx < currIdx ? [lastIdx, currIdx] : [currIdx, lastIdx];
        const next = new Set(this._selectedFiles);
        for (let i = from; i <= to; i++) next.add(flatPaths[i]);
        this._selectedFiles = next;
      }
    } else {
      this._selectedFiles = new Set([nodePath]);
      this._lastSelectedFile = nodePath;
      if (!isDir) this._openFile(nodePath);
    }
  }

  _showContextMenu(e, path, isDir) {
    e.preventDefault();
    e.stopPropagation();
    this._contextMenu = { x: e.clientX, y: e.clientY, path, isDir };
    const close = () => {
      this._contextMenu = null;
      document.removeEventListener('click', close);
      document.removeEventListener('contextmenu', close);
    };
    document.addEventListener('click', close);
    document.addEventListener('contextmenu', close);
  }

  _showChangesContextMenu(e, file) {
    e.preventDefault();
    e.stopPropagation();
    this._changesContextMenu = { x: e.clientX, y: e.clientY, file };
    const close = () => {
      this._changesContextMenu = null;
      document.removeEventListener('click', close);
      document.removeEventListener('contextmenu', close);
    };
    document.addEventListener('click', close);
    document.addEventListener('contextmenu', close);
  }

  async _revertFile(file) {
    this._changesContextMenu = null;
    if (!this.project) return;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/changes/${file.id}/revert`, { method: 'POST' });
      if (await this._checkGitResponse(res, 'Revert failed')) {
        this._files = this._files.filter(f => f.id !== file.id);
      }
    } catch (e) {
      console.error('Failed to revert file', e);
      this._gitError = { label: 'Revert failed', message: e.message };
    }
  }

  // --- Workstreams ---------------------------------------------------------

  // Tab title: "<project>" or "<project> - <workstream>", prefixed with
  // "Done!" while an agent-done notification hasn't been seen yet, or with a
  // braille spinner while the agent is working. Tracked as flags because
  // `project` is re-set on every runtime update, which would otherwise clobber
  // the prefix while the tab is in the background.
  _updateTitle() {
    if (!this.project) return;
    const { name, workstream } = this.project;
    const base = workstream ? `${name} - ${workstream}` : name;
    if (this._agentAsks) document.title = `Asking you — ${base}`;
    else if (this._agentDoneUnseen) document.title = `Done! — ${base}`;
    else if (this._agentBusy) document.title = `${SPINNER_FRAMES[this._spinnerFrame]} ${base}`;
    else document.title = base;
  }

  _setAgentBusy(busy) {
    this._agentBusy = busy;
    if (busy && !this._spinnerTimer) {
      this._spinnerTimer = setInterval(() => {
        this._spinnerFrame = (this._spinnerFrame + 1) % SPINNER_FRAMES.length;
        this._updateTitle();
      }, SPINNER_INTERVAL_MS);
    } else if (!busy && this._spinnerTimer) {
      clearInterval(this._spinnerTimer);
      this._spinnerTimer = null;
    }
    this._updateTitle();
  }

  // The id of the project this workstream belongs to (itself, if it is the
  // default workstream).
  get _parentId() {
    return this.project?.parentId ?? this.project?.id ?? null;
  }

  async _loadWorkstreams() {
    if (!this.project) return;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/workstreams`);
      this._workstreams = res.ok ? await res.json() : [];
    } catch (e) {
      console.error('Failed to load workstreams', e);
      this._workstreams = [];
    }
  }

  // The changes panel "..." menu. Positioned fixed off the button's rect so the
  // scrolling sidebar can't clip it.
  _showPanelMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    this._panelMenu = { x: rect.right - 180, y: rect.bottom + 4 };
    const close = () => {
      this._panelMenu = null;
      document.removeEventListener('click', close);
      document.removeEventListener('contextmenu', close);
    };
    document.addEventListener('click', close);
    document.addEventListener('contextmenu', close);
  }

  _renderPanelMenu() {
    const m = this._panelMenu;
    if (!m) return '';
    return html`
      <div class="ctx-menu" style="left:${Math.max(8, m.x)}px;top:${m.y}px" @click=${e => e.stopPropagation()}>
        <button class="ctx-menu-item" @click=${() => this._openCreateWorkstreamDialog()}>
          Create workstream…
        </button>
      </div>
    `;
  }

  _openCreateWorkstreamDialog() {
    this._panelMenu = null;
    this._wsMenuOpen = false;
    this._dialogInput = '';
    this._dialog = { type: 'create-workstream' };
    requestAnimationFrame(() => this.shadowRoot.querySelector('.dialog-input')?.focus());
  }

  async _createWorkstream(name) {
    if (!name.trim() || this._creatingWorkstream) return;
    this._creatingWorkstream = true;
    try {
      // Always parent off the project, so creating from inside a workstream
      // makes a sibling rather than failing on the no-nesting rule.
      const res = await fetch(`/api/projects/${this._parentId}/workstreams`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Failed to create workstream');

      // The repo copy runs in the background. Wait for it here so a failure is
      // reported in the dialog instead of after navigating to a broken repo.
      const project = await this._waitForWorkstream(body.id);
      if (project.status === 'error') {
        await fetch(`/api/projects/${body.id}`, { method: 'DELETE' }).catch(() => {});
        throw new Error(project.statusError || 'Failed to create the workstream. Check the server logs.');
      }

      this._dialog = null;
      this.dispatchEvent(new CustomEvent('project-created', {
        detail: { project }, bubbles: true, composed: true,
      }));
    } catch (e) {
      this._dialog = { ...this._dialog, error: e.message };
    } finally {
      this._creatingWorkstream = false;
    }
  }

  // Poll a new workstream until its background repo copy finishes. Gives up
  // after ~5 minutes rather than waiting forever.
  async _waitForWorkstream(id) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 500));
      try {
        const res = await fetch(`/api/projects/${id}`);
        if (!res.ok) return { status: 'error', statusError: 'Workstream disappeared while being created.' };
        const project = await res.json();
        if (project.status !== 'cloning') return project;
      } catch {
        // Transient fetch error — keep polling until the deadline.
      }
    }
    return { status: 'error', statusError: 'Timed out waiting for the workstream repository.' };
  }

  _openDeleteWorkstreamDialog(e, ws) {
    e.stopPropagation();
    this._wsMenuOpen = false;
    // impact is filled in asynchronously; the dialog shows "checking…" until then.
    this._dialog = { type: 'delete-workstream', id: ws.id, name: ws.workstream, impact: null };
    this._loadDeletionImpact(ws.id);
  }

  // What deleting this workstream would throw away: commits on no remote, plus
  // uncommitted files. A failed check is reported as unknown rather than as
  // "nothing to lose", so we never talk someone into a destructive click.
  async _loadDeletionImpact(id) {
    let impact;
    try {
      const res = await fetch(`/api/projects/${id}/deletion-impact`);
      impact = res.ok ? await res.json() : { unknown: true };
    } catch (e) {
      console.error('Failed to check for unpushed work', e);
      impact = { unknown: true };
    }
    if (this._dialog?.type === 'delete-workstream' && this._dialog.id === id) {
      this._dialog = { ...this._dialog, impact };
    }
  }

  // The "you are about to lose work" block of the delete dialog. Renders
  // nothing when everything is already on a remote and the tree is clean.
  _renderDeletionWarning(impact) {
    if (!impact) return html`<div class="dialog-body">Checking for unpushed work…</div>`;
    if (impact.unknown) {
      return html`<div class="dialog-warning"><div>
        Couldn't check this workstream for unpushed work. Anything that hasn't been
        pushed will be lost.
      </div></div>`;
    }

    const { commits = 0, uncommittedFiles = 0, subjects = [], hasRemote } = impact;
    if (commits === 0 && uncommittedFiles === 0) return '';

    const parts = [];
    if (commits > 0) parts.push(`${commits} commit${commits === 1 ? '' : 's'} that ${commits === 1 ? 'is' : 'are'} not on any remote`);
    if (uncommittedFiles > 0) parts.push(`${uncommittedFiles} uncommitted file${uncommittedFiles === 1 ? '' : 's'}`);

    return html`
      <div class="dialog-warning">
        <div>
          This workstream has ${parts.join(' and ')}. Deleting it destroys that work
          permanently.${!hasRemote ? ' It has no remote to push to.' : ''}
          ${subjects.length > 0 ? html`
            <ul class="dialog-warning-list">
              ${subjects.map(s => html`<li>${s}</li>`)}
              ${commits > subjects.length ? html`<li>…and ${commits - subjects.length} more</li>` : ''}
            </ul>
          ` : ''}
        </div>
      </div>
    `;
  }

  async _deleteWorkstream(id) {
    if (this._deletingWorkstream) return;
    this._deletingWorkstream = true;
    try {
      const res = await fetch(`/api/projects/${id}`, { method: 'DELETE' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to delete workstream');
      }
      this._dialog = null;
      const wasCurrent = id === this.project?.id;
      // `stay` because we navigate ourselves below when needed — falling back to
      // the home screen would be a surprise when deleting a sibling workstream.
      this.dispatchEvent(new CustomEvent('project-deleted', {
        detail: { id, stay: true }, bubbles: true, composed: true,
      }));
      if (wasCurrent) this._switchWorkstream(this._parentId);
      else await this._loadWorkstreams();
    } catch (e) {
      console.error('Failed to delete workstream', e);
      this._dialog = { ...this._dialog, error: e.message };
    } finally {
      this._deletingWorkstream = false;
    }
  }

  _switchWorkstream(id) {
    this._wsMenuOpen = false;
    if (!id || id === this.project?.id) return;
    this.dispatchEvent(new CustomEvent('navigate-project', {
      detail: { id }, bubbles: true, composed: true,
    }));
  }

  _toggleWorkstreamMenu(e) {
    e.stopPropagation();
    if (this._wsMenuOpen) {
      this._wsMenuOpen = false;
      return;
    }
    this._wsMenuOpen = true;
    // Any click closes the menu — items handle their action on the way up.
    const close = () => {
      this._wsMenuOpen = false;
      document.removeEventListener('click', close);
    };
    document.addEventListener('click', close);
  }

  _renderRepoChip() {
    const repo = (this.project?.repo || '').trim();
    if (!repo) return '';
    // Normalize to a browsable https URL: strip scp-style scheme, credentials and .git suffix.
    let url = repo.replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, '');
    if (!/^https?:\/\//.test(url)) url = `https://${url}`;
    let label = url;
    try {
      const u = new URL(url);
      u.username = '';
      u.password = '';
      url = u.toString();
      label = u.pathname.replace(/^\//, '') || u.hostname;
    } catch {
      return '';
    }
    return html`
      <a class="repo-chip" href=${url} target="_blank" rel="noopener noreferrer" title=${url}>
        ${iconExternal}
        <span class="repo-chip-name">${label}</span>
      </a>
    `;
  }

  _renderWorkstreamChip() {
    const current = this.project?.workstream ?? null;
    return html`
      <div class="ws-chip-wrap">
        <button class="ws-chip ${this._wsMenuOpen ? 'open' : ''}" title="Switch workstream" @click=${this._toggleWorkstreamMenu}>
          ${iconBranch}
          <span class="ws-chip-name">${current ?? 'default'}</span>
          ${iconChevron}
        </button>
        ${this._wsMenuOpen ? html`
          <div class="ws-menu">
            <div class="ws-menu-label">Workstreams</div>
            ${this._workstreams.map(ws => html`
              <div class="ws-menu-row">
                <button
                  class="ws-menu-item ${ws.id === this.project?.id ? 'active' : ''}"
                  @click=${() => this._switchWorkstream(ws.id)}
                >
                  <span class="ws-menu-check">${ws.id === this.project?.id ? iconCheck : ''}</span>
                  <span class="ws-menu-name">${ws.workstream ?? 'default'}</span>
                  ${ws.status === 'cloning' ? html`<span class="ws-menu-hint">creating…</span>` : ''}
                </button>
                ${ws.workstream ? html`
                  <button
                    class="ws-menu-del"
                    title="Delete workstream ${ws.workstream}"
                    @click=${e => this._openDeleteWorkstreamDialog(e, ws)}
                  >${iconTrash}</button>
                ` : ''}
              </div>
            `)}
            <div class="ctx-menu-sep"></div>
            <button class="ws-menu-item" @click=${() => this._openCreateWorkstreamDialog()}>
              <span class="ws-menu-check">${iconPlus}</span>
              <span class="ws-menu-name">New workstream…</span>
            </button>
          </div>
        ` : ''}
      </div>
    `;
  }

  _openCreateFolderDialog(parentPath) {
    this._dialogInput = '';
    this._dialog = { type: 'create-folder', parentPath };
    this._contextMenu = null;
    requestAnimationFrame(() => this.shadowRoot.querySelector('.dialog-input')?.focus());
  }

  _openCreateFileDialog(parentPath) {
    this._dialogInput = '';
    this._dialog = { type: 'create-file', parentPath };
    this._contextMenu = null;
    requestAnimationFrame(() => this.shadowRoot.querySelector('.dialog-input')?.focus());
  }

  _openRenameDialog(path, isDir) {
    const name = path.split('/').pop();
    this._dialogInput = name;
    this._dialog = { type: 'rename', path, isDir };
    this._contextMenu = null;
    requestAnimationFrame(() => {
      const el = this.shadowRoot.querySelector('.dialog-input');
      if (el) { el.focus(); el.select(); }
    });
  }

  _openDeleteDialog(path, isDir) {
    this._dialog = { type: 'delete-confirm', path, isDir };
    this._contextMenu = null;
  }

  async _createFolder(parentPath, name) {
    const trimmed = name.trim();
    if (!trimmed || !this.project) return;
    const folderPath = parentPath ? `${parentPath}/${trimmed}` : trimmed;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/fs/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: folderPath }),
      });
      if (res.ok) {
        this._dialog = null;
        this._expandedDirs = new Set([...this._expandedDirs, ...(parentPath ? [parentPath] : [])]);
        await this._loadFileTree();
      }
    } catch (e) {
      console.error('Failed to create folder', e);
    }
  }

  async _createFile(parentPath, name) {
    const trimmed = name.trim();
    if (!trimmed || !this.project) return;
    const filePath = parentPath ? `${parentPath}/${trimmed}` : trimmed;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/fs/touch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      });
      if (res.ok) {
        this._dialog = null;
        if (parentPath) this._expandedDirs = new Set([...this._expandedDirs, parentPath]);
        await this._loadFileTree();
        this._selectedFiles = new Set([filePath]);
        this._lastSelectedFile = filePath;
        this._openFile(filePath);
      } else {
        const body = await res.json().catch(() => ({}));
        this._dialog = { ...this._dialog, error: body.error || 'Failed to create file' };
      }
    } catch (e) {
      console.error('Failed to create file', e);
    }
  }

  async _renameItem(oldPath, newName, isDir) {
    const trimmed = newName.trim();
    if (!trimmed || !this.project) return;
    const parts = oldPath.split('/');
    parts[parts.length - 1] = trimmed;
    const newPath = parts.join('/');
    if (newPath === oldPath) { this._dialog = null; return; }
    try {
      const res = await fetch(`/api/projects/${this.project.id}/fs/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldPath, newPath }),
      });
      if (res.ok) {
        this._dialog = null;
        // Close any open file tabs for the renamed path
        if (!isDir) {
          if (this._openFiles.some(f => f.path === oldPath)) this._confirmClose(oldPath);
          if (this._openImages.includes(oldPath)) this._closeImage(oldPath);
        } else {
          const affected = this._openFiles.filter(f => f.path.startsWith(oldPath + '/'));
          affected.forEach(f => this._confirmClose(f.path));
          const affectedImages = this._openImages.filter(p => p.startsWith(oldPath + '/'));
          affectedImages.forEach(p => this._closeImage(p));
        }
        await this._loadFileTree();
        this._loadChanges();
      } else {
        const body = await res.json().catch(() => ({}));
        this._dialog = { ...this._dialog, error: body.error || 'Failed to rename' };
      }
    } catch (e) {
      console.error('Failed to rename', e);
    }
  }

  async _deleteItem(path, isDir) {
    if (!this.project) return;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/fs/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      if (res.ok) {
        this._dialog = null;
        // Close any open file tabs for the deleted path
        if (!isDir) {
          if (this._openFiles.some(f => f.path === path)) this._confirmClose(path);
          if (this._openImages.includes(path)) this._closeImage(path);
        } else {
          const affected = this._openFiles.filter(f => f.path === path || f.path.startsWith(path + '/'));
          affected.forEach(f => this._confirmClose(f.path));
          const affectedImages = this._openImages.filter(p => p === path || p.startsWith(path + '/'));
          affectedImages.forEach(p => this._closeImage(p));
        }
        await this._loadFileTree();
        this._loadChanges();
      }
    } catch (e) {
      console.error('Failed to delete', e);
    }
  }

  _connectSse() {
    this._sse?.close();
    this._sse = new EventSource(`/api/projects/${this.project.id}/events`);
    // EventSource reconnects on its own, and any status/ports event pushed while
    // it was down is lost — so resync from the API whenever it (re)opens.
    this._sse.addEventListener('open', () => {
      this._syncRunState();
    });
    this._sse.addEventListener('changes', (e) => { this._files = JSON.parse(e.data); this._historySoon(); });
    // Git state (branch ahead/behind) moves with commits made outside the UI too.
    this._sse.addEventListener('remote-status', (e) => { this._remoteStatus = JSON.parse(e.data); this._historySoon(); });
    // The Description: the agent's, another page's edit, or cleared by a
    // commit. Not while this page has an edit on its way.
    this._sse.addEventListener('summary', (e) => { if (!this._summaryTimer) this._summary = JSON.parse(e.data); });
    this._sse.addEventListener('files', (e) => { this._fileTree = JSON.parse(e.data); });
    this._sse.addEventListener('status', (e) => {
      const { status, detail } = JSON.parse(e.data);
      this._running = status === 'running';
      this._asleep = status === 'asleep';
      this._stopping = status === 'stopping';
      if (status !== 'running' && status !== 'asleep') this._stale = false;
      this._buildError = (status === 'error' && detail) ? detail : '';
      this._emitRuntime({ status });
    });
    this._sse.addEventListener('compose', (e) => {
      this._emitRuntime({ hasCompose: JSON.parse(e.data).hasCompose });
    });
    this._sse.addEventListener('ports', (e) => { this._ports = JSON.parse(e.data); });
    this._sse.addEventListener('release', (e) => { this._release = JSON.parse(e.data); });
    this._sse.addEventListener('stale', (e) => { this._stale = JSON.parse(e.data).stale; });
    this._sse.addEventListener('shared-file', (e) => {
      const entry = JSON.parse(e.data);
      // Showing the same view again replaces its entry.
      const same = i => i.file === entry.file || (entry.view && i.kind === entry.kind && JSON.stringify(i.view) === JSON.stringify(entry.view));
      this._sharedFiles = [entry, ...this._sharedFiles.filter(i => !same(i))];
      this._onShown(entry);
    });
    // The agent asking to read its release's logs, and what it read
    // (loop-agent-access.js).
    this._sse.addEventListener('agent-permission', (e) => {
      const pending = JSON.parse(e.data).pending || [];
      const fresh = pending.some(p => !(this._agentPending || []).some(q => q.id === p.id));
      this._agentPending = pending;
      if (fresh && document.visibilityState !== 'visible') {
        this._agentAsks = true;
        this._updateTitle();
      }
      if (!pending.length && this._agentAsks) { this._agentAsks = false; this._updateTitle(); }
    });
    // Something in a sandbox ran out of memory (loop-memory-notice.js).
    this._sse.addEventListener('memory', (e) => { this._memoryNotice = JSON.parse(e.data).notice; });
    this._sse.addEventListener('agent-read', (e) => { this._agentRead = JSON.parse(e.data); });
    this._sse.addEventListener('tools-log', (e) => { this._toolsLog = JSON.parse(e.data).kept; });
    this._sse.addEventListener('agent-busy', (e) => {
      this._setAgentBusy(JSON.parse(e.data).busy);
    });
    this._sse.addEventListener('agent-done', () => {
      this._setAgentBusy(false);
      if (document.visibilityState !== 'visible') {
        this._agentDoneUnseen = true;
        this._updateTitle();
      }
    });
  }

  // The app shell keeps the project row (sidebar status, Run button) in sync
  // from this event rather than opening a second EventSource on the same
  // /events endpoint: every extra stream permanently eats one of the browser's
  // six per-origin HTTP connections, and shared-file loads starve behind them.
  _emitRuntime(detail) {
    if (!this.project) return;
    this.dispatchEvent(new CustomEvent('project-runtime', {
      detail: { id: this.project.id, ...detail },
      bubbles: true,
      composed: true,
    }));
  }

  async _loadSharedFiles() {
    try {
      const res = await fetch(`/api/projects/${this.project.id}/shared-files`);
      if (!res.ok) return;
      this._sharedFiles = await res.json();
    } catch {
      // panel just stays empty
    }
  }

  _sharedFileUrl(entry, { download = false } = {}) {
    const url = `/api/projects/${this.project.id}/shared-files/${encodeURIComponent(entry.file)}`;
    return download ? `${url}?download=1` : url;
  }

  async _deleteSharedFile(entry) {
    this._sharedFiles = this._sharedFiles.filter(i => i.file !== entry.file);
    if (this._lightbox?.file === entry.file) this._lightbox = null;
    if (this._offer?.file === entry.file) this._offer = null;
    this._closePaneTab(`shown:${entry.file}`);
    try {
      await fetch(this._sharedFileUrl(entry), { method: 'DELETE' });
    } catch { /* already gone from the UI */ }
  }

  async _clearSharedFiles() {
    this._sharedFiles = [];
    this._lightbox = null;
    this._offer = null;
    this._paneMenu = '';
    for (const t of this._pane.tabs.filter(x => x.startsWith('shown:'))) this._closePaneTab(t);
    try {
      await fetch(`/api/projects/${this.project.id}/shared-files`, { method: 'DELETE' });
    } catch { /* already gone from the UI */ }
  }

  _formatSize(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let n = bytes / 1024;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
  }

  _formatSharedTime(iso) {
    const t = new Date(iso).getTime();
    if (Number.isNaN(t)) return '';
    const secs = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (secs < 60) return 'just now';
    if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
    if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
    return new Date(t).toLocaleDateString();
  }

  _renderLightbox() {
    if (!this._lightbox) return '';
    const entry = this._lightbox;
    return html`
      <div class="lightbox" @click=${() => this._lightbox = null}>
        <img src=${this._sharedFileUrl(entry)} alt=${entry.name} @click=${e => e.stopPropagation()}>
        ${entry.caption ? html`<div class="lightbox-caption">${entry.caption}</div>` : ''}
      </div>
    `;
  }

  // --- Pages, and what's beside the agent ----------------------------------

  _loadPref(key, fallback) {
    try { return JSON.parse(localStorage.getItem(`loop.${key}`)) ?? fallback; } catch { return fallback; }
  }

  _savePref(key, value) {
    try { localStorage.setItem(`loop.${key}`, JSON.stringify(value)); } catch { /* private mode */ }
  }

  _modeFromUrl() {
    const view = new URLSearchParams(window.location.search).get('view');
    return view in PAGES ? view : 'work';
  }

  // The pages this project has. Workstreams don't deploy.
  get _pages() {
    const app = this.project?.hasCompose;
    return ['work', ...(app || this._toolsLog ? ['logs'] : []), ...(app && this._config.resourceHistory ? ['metrics'] : []), ...(this._canDeploy ? ['release'] : []), 'setup'];
  }

  get _page() { return this._pages.includes(this._mode) ? this._mode : 'work'; }

  _setMode(mode) {
    this._inputOpen = false;
    if (mode === this._mode) return;
    this._mode = mode;
    window.history.pushState(window.history.state, '', window.location.pathname + (mode === 'work' ? '' : `?view=${mode}`));
  }

  // The user changed what Logs or Metrics shows: it's theirs from here on.
  _changeView(patch) {
    this._view = { ...this._view, ...patch };
    this._mine = null;
    saveChoice(this._view);
  }

  _myFilters() {
    this._view = this._mine;
    this._mine = null;
  }

  _openLogs(app) {
    this._view = { ...this._view, app, q: '' };
    this._mine = null;
    saveChoice(this._view);
    if (this._page === 'work' && !this._narrow) this._openPane('logs');
    else this._setMode('logs');
  }

  _openPane(tab = this._pane.tab) {
    const tabs = this._pane.tabs.includes(tab) ? this._pane.tabs : [...this._pane.tabs, tab];
    this._pane = { open: true, tab, tabs };
    this._paneMenu = '';
    if (tab.startsWith('shown:')) this._loadShownText(tab.slice(6));
  }

  _closePaneTab(tab) {
    const at = this._pane.tabs.indexOf(tab);
    if (at < 0) return;
    const tabs = this._pane.tabs.filter(t => t !== tab);
    const next = this._pane.tab === tab ? tabs[Math.min(at, tabs.length - 1)] : this._pane.tab;
    if (this._offer && this._tabOf(this._offer) === tab) this._offer = null;
    this._pane = tabs.length ? { ...this._pane, tab: next, tabs } : { open: false, tab: 'logs', tabs: ['logs'] };
  }

  _tabOf(entry) { return entry.view ? entry.kind : `shown:${entry.file}`; }

  // The agent showed something. With nothing beside it, it opens there; it
  // never replaces what the user is looking at: that only gets an offer.
  _onShown(entry) {
    if (this._page === 'work' && !this._narrow && !this._pane.open) return this._showEntry(entry);
    const tab = this._tabOf(entry);
    if (!this._pane.tabs.includes(tab)) this._pane = { ...this._pane, tabs: [...this._pane.tabs, tab] };
    this._offer = entry;
  }

  _showEntry(entry) {
    const tab = this._tabOf(entry);
    this._offer = null;
    this._paneMenu = '';
    if (entry.view) {
      const { kind, range, q = '', name = '' } = entry.view;
      this._mine ??= this._view;
      const span = range || (entry.kind === 'metrics' ? this._view.range : q ? '24h' : 'live');
      this._view = { app: kind, range: entry.kind === 'logs' && !this._config.logHistory ? 'live' : span, q: entry.kind === 'logs' ? q : '', metric: name };
      if (this._page === entry.kind) return;
      if (this._narrow && this._pages.includes(entry.kind)) { this._setMode(entry.kind); return; }
    }
    this._setMode('work');
    this._openPane(tab);
  }

  async _loadShownText(file) {
    const entry = this._sharedFiles.find(e => e.file === file);
    if (!entry || entry.kind !== 'file' || this._shownText.has(file) || entry.size > MAX_TEXT_PREVIEW) return;
    if (!TEXT_EXTENSIONS.has(entry.name.split('.').pop().toLowerCase())) return;
    try {
      const res = await fetch(this._sharedFileUrl(entry));
      if (res.ok) this._shownText = new Map(this._shownText).set(file, await res.text());
    } catch { /* it can still be downloaded */ }
  }

  _dockAgent(on) {
    this._agentDocked = on;
    this._savePref('agentDocked', on);
  }

  // Log lines into the agent's prompt, for the user to finish and send. They
  // go in as one paste; a program that doesn't take pastes gets one line, so
  // a newline can't submit it.
  _sendToAgent(text) {
    const term = this._term;
    if (!term) return;
    this._activeTab = 'agent';
    if (this._narrow) this._setMode('work');
    else if (this._page !== 'work') this._dockAgent(true);
    term.paste(term.modes.bracketedPasteMode ? text : `${text.trim().replace(/\n+/g, ' / ')} `);
    term.focus();
  }

  // The right-hand column's width: what's beside the agent on Work, the agent
  // beside a page elsewhere.
  get _rightKey() { return this._page === 'work' ? 'pane' : 'dock'; }

  _rightPx() {
    const left = 72 + (this._page === 'work' && this._sidebarOpen ? this._sidebarWidth : 0);
    const room = window.innerWidth - left;
    const want = this._rightWidth[this._rightKey] ?? (this._page === 'work' ? room * 0.52 : 440);
    return Math.round(Math.max(300, Math.min(room - 320, want)));
  }

  _startRightResize(e) {
    e.preventDefault();
    const startX = e.clientX;
    const start = this._rightPx();
    const key = this._rightKey;
    const handle = e.currentTarget;
    handle.setPointerCapture?.(e.pointerId);
    handle.classList.add('dragging');
    const onMove = ev => { this._rightWidth = { ...this._rightWidth, [key]: start + startX - ev.clientX }; };
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      handle.classList.remove('dragging');
      this._rightWidth = { ...this._rightWidth, [key]: this._rightPx() };
      this._savePref('rightWidth', this._rightWidth);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }

  _renderRail() {
    const asks = this._agentPending?.length && !this._agentVisible;
    return html`
      <nav class="rail" aria-label="Project">
        ${this._pages.map(p => html`
          <button aria-current=${p === this._page ? 'page' : nothing} @click=${() => this._setMode(p)}>
            ${PAGES[p][1]}${PAGES[p][0]}${p === 'work' && asks ? html`<span class="asks" title="The agent is asking you something"></span>` : ''}
          </button>`)}
      </nav>`;
  }

  // Whether the agent's column is on screen.
  get _agentVisible() {
    if (this._page === 'work') return !(this._narrow && this._pane.open);
    return !this._narrow && this._agentDocked && (this._page === 'logs' || this._page === 'metrics');
  }

  // What Logs can show, and what it shows of that.
  get _logApps() {
    return [...(this.project?.hasCompose ? APPS : []), ...(this._toolsLog ? [['tools', 'Tools']] : [])];
  }

  _renderView(what, compact) {
    const v = this._view;
    const common = { agentSet: !!this._mine, agentHidden: !compact && !this._narrow && !this._agentVisible };
    if (what === 'logs') {
      const apps = this._logApps;
      return html`<loop-logs-view ?compact=${compact || this._narrow} .project=${this.project} .apps=${apps} .app=${apps.some(([id]) => id === v.app) ? v.app : apps[0]?.[0] ?? 'dev'} .range=${v.range} .q=${v.q}
        .release=${this._release} .history=${!!this._config.logHistory} .agentSet=${common.agentSet} .agentHidden=${common.agentHidden}
        @view-change=${e => this._changeView(e.detail)} @my-filters=${this._myFilters}
        @show-agent=${() => this._dockAgent(true)} @send-to-agent=${e => this._sendToAgent(e.detail.text)}></loop-logs-view>`;
    }
    return html`<loop-metrics-view ?compact=${compact} .project=${this.project} .app=${v.app === 'tools' ? 'dev' : v.app} .range=${v.range} .metric=${v.metric}
      .release=${this._release} .agentSet=${common.agentSet} .agentHidden=${common.agentHidden}
      @view-change=${e => this._changeView(e.detail)} @my-filters=${this._myFilters} @show-agent=${() => this._dockAgent(true)}></loop-metrics-view>`;
  }

  _renderOffer() {
    const e = this._offer;
    if (!e) return '';
    return html`<div class="offer" role="status">
      <span>The agent opened <b>${shownTitle(e)}</b>${e.caption ? `: ${e.caption}` : ''}</span>
      <button class="text-btn primary" @click=${() => this._showEntry(e)}>Show it</button>
      <button class="text-btn framed" @click=${() => { this._offer = null; }}>Not now</button>
    </div>`;
  }

  _renderShownMenu() {
    if (!this._sharedFiles.length) return '';
    return html`
      <div class="menu-anchor">
        <button class="text-btn" aria-expanded=${this._paneMenu === 'shown'} @click=${() => { this._paneMenu = this._paneMenu === 'shown' ? '' : 'shown'; }}>Shown (${this._sharedFiles.length}) ▾</button>
        ${this._paneMenu === 'shown' ? html`
          <div class="pane-menu" aria-label="Shown by the agent">
            ${this._sharedFiles.map(e => html`
              <div class="menu-row">
                <button class="menu-pick" @click=${() => this._showEntry(e)}><span>${shownTitle(e)}</span><span class="sub">${e.caption ? `${e.caption}, ` : ''}${this._formatSharedTime(e.createdAt)}</span></button>
                <button class="icon-btn-bar" aria-label=${`Remove ${shownTitle(e)}`} @click=${() => this._deleteSharedFile(e)}>${iconClose}</button>
              </div>`)}
            <button class="menu-clear" @click=${this._clearSharedFiles}>Clear the list</button>
          </div>` : ''}
      </div>`;
  }

  _renderShown(entry) {
    if (!entry) return html`<div class="shown">This isn't kept any more.</div>`;
    const text = this._shownText.get(entry.file);
    return html`
      <div class="shown">
        <div class="shown-head">
          <span>${entry.caption || entry.name}</span>
          <span class="size">${this._formatSize(entry.size)}</span>
          <a class="text-btn framed" href=${this._sharedFileUrl(entry, { download: true })} download=${entry.name}>Download</a>
        </div>
        ${entry.kind === 'image' ? html`<img src=${this._sharedFileUrl(entry)} alt=${entry.caption || entry.name} @click=${() => { this._lightbox = entry; }}>`
          : entry.kind === 'video' ? html`<video controls preload="metadata" src=${this._sharedFileUrl(entry)}></video>`
          : entry.kind === 'audio' ? html`<audio controls preload="metadata" src=${this._sharedFileUrl(entry)}></audio>`
          : text !== undefined ? html`<pre>${text}</pre>` : ''}
      </div>`;
  }

  _renderPane() {
    const { tab, tabs } = this._pane;
    const entryOf = t => this._sharedFiles.find(e => t === `shown:${e.file}`);
    const title = t => (t.startsWith('shown:') ? entryOf(t)?.name ?? 'Gone' : PAGES[t][0]);
    const more = ['logs', 'metrics'].filter(v => this._pages.includes(v) && !tabs.includes(v));
    const offered = this._offer && this._tabOf(this._offer);
    return html`
      <div class="pane-bar">
        <div class="tabs">
          ${tabs.map(t => html`
            <div class="tab file-tab ${t === tab ? 'active' : ''}" @click=${() => (t === offered && t !== tab ? this._showEntry(this._offer) : this._openPane(t))}
              @auxclick=${e => e.button === 1 && this._closePaneTab(t)}>
              <span class="file-tab-name">${title(t)}</span>${t === offered ? html`<span class="new-dot"></span>` : ''}
              ${tabs.length > 1 ? html`<span class="tab-close" @click=${e => { e.stopPropagation(); this._closePaneTab(t); }}>${iconClose}</span>` : ''}
            </div>`)}
        </div>
        ${more.length ? html`
          <div class="menu-anchor">
            <button class="icon-btn-bar" aria-label="Add a view" @click=${() => { if (more.length === 1) this._openPane(more[0]); else this._paneMenu = this._paneMenu === 'add' ? '' : 'add'; }}>${iconPlus}</button>
            ${this._paneMenu === 'add' ? html`<div class="pane-menu small">${more.map(v => html`<div class="menu-row"><button class="menu-pick" @click=${() => this._openPane(v)}>${PAGES[v][0]}</button></div>`)}</div>` : ''}
          </div>` : ''}
        <span class="spacer"></span>
        ${this._renderShownMenu()}
        ${this._pages.includes(tab) ? html`<button class="text-btn" @click=${() => this._setMode(tab)}>Full page</button>` : ''}
        <button class="icon-btn-bar" aria-label="Close the view" @click=${() => { this._pane = { ...this._pane, open: false }; this._paneMenu = ''; }}>${iconClose}</button>
      </div>
      ${this._renderOffer()}
      ${tab.startsWith('shown:') ? this._renderShown(entryOf(tab)) : this._renderView(tab, true)}`;
  }

  // What's beside the agent (Work), or the page.
  _renderSide(width) {
    const page = this._page;
    if (page === 'work') {
      return this._pane.open ? html`<section class="side pane ${this._narrow ? '' : 'fixed'}" style=${this._narrow ? '' : `width:${width}px`} aria-label="Beside the agent">${this._renderPane()}</section>` : '';
    }
    return html`
      <main class="side">
        ${this._renderOffer()}
        ${page === 'release' ? html`<loop-release-page .project=${this.project} .summary=${this._release} @open-logs=${() => this._openLogs('release')}></loop-release-page>`
          : page === 'setup' ? html`<loop-setup-page .project=${this.project} .config=${this._config} @agent-cli-changed=${this._onAgentCliChanged}></loop-setup-page>`
          : this._renderView(page, false)}
      </main>`;
  }

  // The port Dev links to.
  get _appPort() {
    return this._ports.find(p => p.url || p.hostPort);
  }

  // Dev is running and has an address to open.
  get _appReady() {
    return this._running && !this._stopping && !this._buildError && !!this._appPort;
  }

  // The new-user pointer Dev's controls have now, if any. Run's waits until the
  // agent has stopped working: the compose file often comes before the rest.
  get _tip() {
    if (!this.project?.hasCompose) return '';
    if (this._appReady) return this.tips?.includes('open') ? 'open' : '';
    return this._agentBusy === false && !this._running && !this._stopping && !this._buildError && this.tips?.includes('run') ? 'run' : '';
  }

  // Dev and the release. Dev's state opens the app when it's up (then it's green),
  // otherwise its logs; the release's opens the Release page, which links to
  // the app.
  _renderEnvs() {
    if (!this.project?.hasCompose) return '';
    const starting = this._running && !this._ports.length;
    const tip = this._tip;
    const up = this._running || this._stopping || this._asleep;
    const [dot, state] = this._stopping ? ['busy', 'stopping…'] : this._buildError ? ['bad', 'failed'] : this._waking ? ['busy', 'waking…']
      : starting ? ['busy', 'starting…'] : this._running ? ['on', 'running'] : this._asleep ? ['', 'asleep'] : ['', 'stopped'];
    const port = this._appPort;
    const devUrl = port && this._appUrl(port);
    const r = this._release;
    const deploying = r?.deploying != null;
    const live = r?.live != null;
    const [relDot, relState] = deploying ? ['busy', 'deploying…'] : !live ? ['', r ? 'not live' : '']
      : r.state === 'running' ? ['on', 'live'] : [r.state === 'crashing' || r.state === 'failed' ? 'bad' : 'busy', r.state];
    const dev = html`<span class="env-dot ${dot}"></span><b>Dev</b> <span class=${dot === 'on' ? 'fine' : ''}>${state}</span>`;
    return html`
      <div class="envs">
        <div class="tip-anchor">
        <div class="env ${tip ? 'tip-ring' : ''}">
          ${this._appReady
            ? html`<a @click=${() => tipDone(this, 'open')} href=${devUrl} target="_blank" rel="noopener noreferrer" title=${`Open ${devUrl}`}>${dev}${iconExternal}</a>`
            : html`<button title=${this._buildError || (this._asleep ? 'Sleeping: starts on the next visit' : "Dev's logs")} @click=${() => this._openLogs('dev')}>${dev}</button>`}
          ${this._asleep && !this._stopping ? html`<button class="icon go" aria-label="Wake dev" title="Wake dev: starts it as it was, without building" ?disabled=${this._waking} @click=${this._wake}>${iconPlay}</button>` : ''}
          ${this._running && !this._stopping ? html`<button class="icon ${this._stale ? 'stale' : ''}" aria-label="Restart dev" title=${this._stale ? 'Files changed: restart to apply' : 'Restart dev'} @click=${this._restartRun}>${iconRefresh}</button>` : ''}
          <button class="icon ${up ? '' : 'go'}" aria-label=${up ? 'Stop dev' : 'Run dev'} title=${up ? 'Stop dev' : 'Run dev'} ?disabled=${this._stopping} @click=${this._toggleRun}>${up ? iconStop : iconPlay}</button>
        </div>
        ${tip ? html`<loop-tip tip=${tip} ?start=${this._narrow} ?private=${!!this._appPort?.url} style="--tip-arrow:${tip === 'open' ? 100 : 12}px"></loop-tip>` : ''}
        </div>
        ${this._canDeploy ? html`
          <div class="env">
            <button title="Release" @click=${() => this._setMode('release')}><span class="env-dot ${relDot}"></span><b>Release${deploying ? ` ${r.deploying}` : live ? ` ${r.live}` : ''}</b> <span class=${relDot === 'on' ? 'fine' : ''}>${relState}</span></button>
          </div>` : ''}
      </div>`;
  }

  _isImageFile(path) {
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    return IMAGE_EXTENSIONS.has(ext);
  }

  _isAudioFile(path) {
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    return AUDIO_EXTENSIONS.has(ext);
  }

  _isVideoFile(path) {
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    return VIDEO_EXTENSIONS.has(ext);
  }

  _isImageTab(tab) {
    return this._openImages.includes(tab);
  }

  _isFilePath(tab) {
    return !['agent', 'shell', 'changes'].includes(tab) && !this._isDiffTab(tab) && !this._isImageTab(tab);
  }

  _isMarkdownFile(path) {
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    return MARKDOWN_EXTENSIONS.has(ext);
  }

  // Markdown files open rendered; the Edit button flips a path into source mode.
  _isMarkdownPreview(tab) {
    return this._isFilePath(tab) && this._isMarkdownFile(tab) && !this._markdownEditing.has(tab);
  }

  _setMarkdownEditing(path, editing) {
    const next = new Set(this._markdownEditing);
    if (editing) next.add(path); else next.delete(path);
    this._markdownEditing = next;
  }

  _showFileInEditor(path) {
    this._ensureMonaco();
    if (!this._monacoEditor) return;
    this._monacoEditor.setModel(this._fileModels.get(path) ?? null);
    const savedState = this._fileViewStates.get(path);
    requestAnimationFrame(() => {
      this._monacoEditor?.layout();
      if (savedState) this._monacoEditor?.restoreViewState(savedState);
      this._applyPendingNav();
      this._monacoEditor?.focus();
    });
  }

  _isDiffTab(tab) {
    return typeof tab === 'string' && tab.startsWith('diff:');
  }

  _diffTabId(path, staged) {
    return `diff:${staged ? 'staged' : 'unstaged'}:${path}`;
  }

  async _openFile(filePath) {
    // Images, audio and video open in a preview tab instead of the editor.
    if (this._isImageFile(filePath) || this._isAudioFile(filePath) || this._isVideoFile(filePath)) {
      if (!this._openImages.includes(filePath)) {
        this._openImages = [...this._openImages, filePath];
      }
      this._activeTab = filePath;
      return;
    }
    // If already open, just switch to it
    if (this._fileModels.has(filePath)) {
      this._activeTab = filePath;
      return;
    }
    // Add tab immediately so the user sees it
    this._openFiles = [...this._openFiles, { path: filePath, dirty: false }];
    this._activeTab = filePath;

    try {
      const res = await fetch(`/api/projects/${this.project.id}/file?path=${encodeURIComponent(filePath)}`);
      if (!res.ok) {
        this._openFiles = this._openFiles.filter(f => f.path !== filePath);
        if (this._activeTab === filePath) this._activeTab = this._openFiles.at(-1)?.path ?? 'agent';
        return;
      }
      const { content, mtime } = await res.json();
      this._fileMtimes.set(filePath, mtime);

      const filename = filePath.split('/').pop() ?? filePath;
      const model = monaco.editor.createModel(content, detectLanguage(filename));
      this._fileModels.set(filePath, model);
      this._fileCleanVersions.set(filePath, model.getAlternativeVersionId());

      const listener = model.onDidChangeContent(() => {
        const isDirty = model.getAlternativeVersionId() !== this._fileCleanVersions.get(filePath);
        const entry = this._openFiles.find(f => f.path === filePath);
        if (entry && entry.dirty !== isDirty) {
          this._openFiles = this._openFiles.map(f => f.path === filePath ? { ...f, dirty: isDirty } : f);
        }
        // Re-render a visible preview when the file reloads from disk.
        if (this._activeTab === filePath && this._isMarkdownPreview(filePath)) this.requestUpdate();
      });
      this._fileChangeListeners.set(filePath, listener);

      // Set model in editor if this is still the active file
      if (this._activeTab === filePath && !this._isMarkdownPreview(filePath)) {
        this._showFileInEditor(filePath);
      } else if (this._activeTab === filePath) {
        this.requestUpdate();
      }
    } catch (e) {
      console.error('Failed to load file', e);
    }
  }

  _closeFile(path, e) {
    e?.stopPropagation();
    const entry = this._openFiles.find(f => f.path === path);
    if (entry?.dirty) {
      this._dialog = { type: 'close-dirty', path };
    } else {
      this._confirmClose(path);
    }
  }

  _confirmClose(path) {
    this._fileChangeListeners.get(path)?.dispose();
    this._fileChangeListeners.delete(path);
    this._fileModels.get(path)?.dispose();
    this._fileModels.delete(path);
    this._fileViewStates.delete(path);
    this._fileMtimes.delete(path);
    this._fileCleanVersions.delete(path);
    this._markdownCache.delete(path);
    this._markdownScroll.delete(path);
    if (this._markdownEditing.has(path)) this._setMarkdownEditing(path, false);
    const remaining = this._openFiles.filter(f => f.path !== path);
    this._openFiles = remaining;
    if (this._activeTab === path) {
      this._activeTab = remaining.length > 0 ? remaining.at(-1).path : 'agent';
    }
    this._dialog = null;
  }

  _closeImage(path, e) {
    e?.stopPropagation();
    const remaining = this._openImages.filter(p => p !== path);
    this._openImages = remaining;
    if (this._activeTab === path) {
      this._activeTab = remaining.length > 0 ? remaining.at(-1) : 'agent';
    }
  }

  async _openDiff(file) {
    if (file.path.endsWith('/')) return;
    const tabId = this._diffTabId(file.path, file.staged);
    if (this._diffModels.has(tabId)) {
      this._activeTab = tabId;
      return;
    }
    // Add tab immediately
    if (!this._openDiffs.find(d => d.tabId === tabId)) {
      this._openDiffs = [...this._openDiffs, { tabId, path: file.path, staged: file.staged, dirty: false }];
    }
    this._activeTab = tabId;

    try {
      const params = new URLSearchParams({ path: file.path, staged: String(file.staged) });
      const res = await fetch(`/api/projects/${this.project.id}/diff?${params}`);
      if (!res.ok) { this._closeDiff(tabId); return; }
      const { original, modified, mtime } = await res.json();
      const lang = detectLanguage(file.path);
      const modifiedModel = monaco.editor.createModel(modified, lang);
      const models = {
        original: monaco.editor.createModel(original, lang),
        modified: modifiedModel,
      };
      this._diffModels.set(tabId, models);
      this._diffMtimes.set(tabId, mtime ?? 0);
      this._diffCleanVersions.set(tabId, modifiedModel.getAlternativeVersionId());

      const listener = modifiedModel.onDidChangeContent(() => {
        const isDirty = modifiedModel.getAlternativeVersionId() !== this._diffCleanVersions.get(tabId);
        const entry = this._openDiffs.find(d => d.tabId === tabId);
        if (entry && entry.dirty !== isDirty) {
          this._openDiffs = this._openDiffs.map(d => d.tabId === tabId ? { ...d, dirty: isDirty } : d);
        }
      });
      this._diffChangeListeners.set(tabId, listener);

      if (this._activeTab === tabId) {
        this._ensureMonacoDiff();
        if (this._monacoDiffEditor) this._monacoDiffEditor.setModel(models);
      }
    } catch (e) {
      console.error('Failed to load diff', e);
      this._closeDiff(tabId);
    }
  }

  _closeDiff(tabId, e) {
    e?.stopPropagation();
    const models = this._diffModels.get(tabId);
    if (models) { models.original?.dispose(); models.modified?.dispose(); }
    this._diffModels.delete(tabId);
    this._diffViewStates.delete(tabId);
    this._diffChangeListeners.get(tabId)?.dispose();
    this._diffChangeListeners.delete(tabId);
    this._diffMtimes.delete(tabId);
    this._diffCleanVersions.delete(tabId);
    const remaining = this._openDiffs.filter(d => d.tabId !== tabId);
    this._openDiffs = remaining;
    if (this._activeTab === tabId) {
      if (remaining.length > 0) this._activeTab = remaining.at(-1).tabId;
      else if (this._openFiles.length > 0) this._activeTab = this._openFiles.at(-1).path;
      else this._activeTab = 'agent';
    }
  }

  _ensureMonacoDiff() {
    const container = this.shadowRoot?.querySelector('#diff-container');
    if (!container) return;
    if (this._monacoDiffEditor) {
      const r = container.getBoundingClientRect();
      if (r.width && r.height) this._monacoDiffEditor.layout({ width: r.width, height: r.height });
      return;
    }
    const { width, height } = container.getBoundingClientRect();
    if (width === 0 || height === 0) {
      requestAnimationFrame(() => this._ensureMonacoDiff());
      return;
    }
    this._monacoDiffEditor = monaco.editor.createDiffEditor(container, {
      theme: 'vs-dark',
      fontSize: 13,
      fontFamily: '"Cascadia Code", ui-monospace, monospace',
      fontLigatures: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderSideBySide: true,
      ignoreTrimWhitespace: false,
      originalEditable: false,
    });
    this._monacoDiffEditor.getModifiedEditor().addCommand(
      monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS,
      () => { if (this._isDiffTab(this._activeTab)) this._saveDiffFile(this._activeTab); }
    );
    this._monacoDiffEditor.layout({ width, height });
    new ResizeObserver(() => {
      const r = container.getBoundingClientRect();
      if (r.width && r.height) this._monacoDiffEditor?.layout({ width: r.width, height: r.height });
    }).observe(container);
    this._mirrorMonacoStyles();
    if (this._isDiffTab(this._activeTab)) {
      const models = this._diffModels.get(this._activeTab);
      if (models) this._monacoDiffEditor.setModel(models);
    }
  }

  async _saveFile(path, force = false) {
    const model = this._fileModels.get(path);
    if (!model) return;
    const content = model.getValue();
    const mtime = this._fileMtimes.get(path) ?? 0;
    try {
      const res = await fetch(
        `/api/projects/${this.project.id}/file?path=${encodeURIComponent(path)}`,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content, mtime, force }) }
      );
      if (res.status === 409) {
        const { mtime: externalMtime } = await res.json();
        this._dialog = { type: 'save-conflict', path, externalMtime };
        return;
      }
      if (res.ok) {
        const { mtime: newMtime } = await res.json();
        this._fileMtimes.set(path, newMtime);
        this._fileCleanVersions.set(path, model.getAlternativeVersionId());
        this._openFiles = this._openFiles.map(f => f.path === path ? { ...f, dirty: false } : f);
        this._dialog = null;
        this._loadChanges();
      }
    } catch (e) {
      console.error('Failed to save file', e);
    }
  }

  async _saveDiffFile(tabId, force = false) {
    const diff = this._openDiffs.find(d => d.tabId === tabId);
    if (!diff) return;
    const models = this._diffModels.get(tabId);
    if (!models) return;
    const content = models.modified.getValue();
    const mtime = this._diffMtimes.get(tabId) ?? 0;
    try {
      const res = await fetch(
        `/api/projects/${this.project.id}/file?path=${encodeURIComponent(diff.path)}`,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content, mtime, force }) }
      );
      if (res.status === 409) {
        const { mtime: externalMtime } = await res.json();
        this._dialog = { type: 'save-diff-conflict', tabId, path: diff.path, externalMtime };
        return;
      }
      if (res.ok) {
        const { mtime: newMtime } = await res.json();
        this._diffMtimes.set(tabId, newMtime);
        this._diffCleanVersions.set(tabId, models.modified.getAlternativeVersionId());
        this._openDiffs = this._openDiffs.map(d => d.tabId === tabId ? { ...d, dirty: false } : d);
        this._dialog = null;
        this._loadChanges();
      }
    } catch (e) {
      console.error('Failed to save diff file', e);
    }
  }

  _ensureMonaco() {
    const container = this.shadowRoot?.querySelector('#monaco-container');
    if (!container) return;
    if (this._monacoEditor) {
      requestAnimationFrame(() => this._monacoEditor.layout());
      return;
    }
    this._monacoEditor = monaco.editor.create(container, {
      model: null,
      theme: 'vs-dark',
      fontSize: 13,
      fontFamily: '"Cascadia Code", ui-monospace, monospace',
      fontLigatures: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      lineNumbers: 'on',
      wordWrap: 'off',
      renderWhitespace: 'none',
      smoothScrolling: true,
    });
    new ResizeObserver(() => this._monacoEditor?.layout()).observe(container);
    this._monacoEditor.addCommand(
      monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS,
      () => { if (this._isFilePath(this._activeTab)) this._saveFile(this._activeTab); }
    );
    this._mirrorMonacoStyles();
  }

  // Monaco injects <style> into document.head at runtime (theme tokens etc).
  // Shadow DOM won't see those, so we mirror them into the shadow root.
  _mirrorMonacoStyles() {
    const root = this.shadowRoot;
    if (!root || this._styleObserver) return;
    const adopt = (node) => {
      if (node.nodeType !== Node.ELEMENT_NODE || node.tagName !== 'STYLE') return;
      if (!node.textContent?.includes('.monaco-')) return;
      const clone = node.cloneNode(true);
      root.appendChild(clone);
      new MutationObserver(() => { clone.textContent = node.textContent; })
        .observe(node, { childList: true, characterData: true, subtree: true });
    };
    document.head.querySelectorAll('style').forEach(adopt);
    this._styleObserver = new MutationObserver((mutations) => {
      for (const m of mutations) m.addedNodes.forEach(adopt);
    });
    this._styleObserver.observe(document.head, { childList: true });
  }

  _startPolling(immediate = false) {
    clearInterval(this._pollInterval);
    if (immediate) this._pollFile();
    this._pollInterval = setInterval(() => this._pollFile(), 2000);
  }

  _stopPolling() {
    clearInterval(this._pollInterval);
    this._pollInterval = null;
  }

  async _pollFile() {
    const path = this._isFilePath(this._activeTab) ? this._activeTab : null;
    if (!this.project || !path) return;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/file?path=${encodeURIComponent(path)}`);
      if (!res.ok) return;
      const { content, mtime } = await res.json();
      if (mtime === this._fileMtimes.get(path)) return;
      // Always update our stored mtime so save conflict detection works
      this._fileMtimes.set(path, mtime);
      const entry = this._openFiles.find(f => f.path === path);
      if (!entry?.dirty) this._reloadFile(path, content);
      // If dirty: leave the model alone; save will show a conflict dialog
    } catch {
      // Silently ignore poll errors
    }
  }

  // Pull an external edit into an unmodified file's model without the tab
  // going dirty. model.setValue() fires the model's change listener
  // synchronously, and at that point _fileCleanVersions still holds the *old*
  // version id, so the listener flags the tab dirty and the next close/switch
  // prompts to save changes the user never made. Stamping the new clean
  // version and clearing the flag afterwards is what keeps the file "clean";
  // both happen in this same task, so lit renders the tab only once.
  _reloadFile(path, content) {
    const model = this._fileModels.get(path);
    if (!model) return;
    if (model.getValue() !== content) {
      // setValue drops the editor's scroll offset and cursor, so put them back.
      const inEditor = this._monacoEditor && this._monacoEditor.getModel() === model;
      const viewState = inEditor ? this._monacoEditor.saveViewState() : null;
      model.setValue(content);
      if (viewState) this._monacoEditor.restoreViewState(viewState);
      // A markdown preview re-renders off the new version id; _syncMarkdownScroll()
      // restores its scroll offset on the update that follows.
    }
    this._fileCleanVersions.set(path, model.getAlternativeVersionId());
    if (this._openFiles.some(f => f.path === path && f.dirty)) {
      this._openFiles = this._openFiles.map(f => f.path === path ? { ...f, dirty: false } : f);
    }
  }

  _renderDialog() {
    const d = this._dialog;
    if (!d) return '';
    if (d.type === 'close-dirty') {
      const filename = d.path.split('/').pop();
      return html`
        <div class="dialog-title">Unsaved Changes</div>
        <div class="dialog-body">Save changes to <strong>${filename}</strong> before closing?</div>
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-danger" @click=${() => this._confirmClose(d.path)}>Discard</button>
          <button class="dialog-btn dialog-btn-primary" @click=${async () => {
            await this._saveFile(d.path);
            if (!this._dialog) this._confirmClose(d.path);
          }}>Save</button>
        </div>
      `;
    }
    if (d.type === 'save-conflict') {
      const filename = d.path.split('/').pop();
      return html`
        <div class="dialog-title">File Changed Externally</div>
        <div class="dialog-body"><strong>${filename}</strong> was modified since you opened it. Overwrite with your changes?</div>
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-danger" @click=${() => this._saveFile(d.path, true)}>Overwrite</button>
        </div>
      `;
    }
    if (d.type === 'save-diff-conflict') {
      const filename = d.path.split('/').pop();
      return html`
        <div class="dialog-title">File Changed Externally</div>
        <div class="dialog-body"><strong>${filename}</strong> was modified since you opened it. Overwrite with your changes?</div>
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-danger" @click=${() => this._saveDiffFile(d.tabId, true)}>Overwrite</button>
        </div>
      `;
    }
    if (d.type === 'create-workstream') {
      const submit = () => this._createWorkstream(this._dialogInput);
      return html`
        <div class="dialog-title">New Workstream</div>
        <div class="dialog-body">
          An isolated copy of the repo with its own branch and its own agent sandbox,
          so you can work on something else in parallel.
        </div>
        <input
          class="dialog-input"
          type="text"
          placeholder="feature-name"
          .value=${this._dialogInput}
          @input=${e => this._dialogInput = e.target.value}
          @keydown=${e => { if (e.key === 'Enter') submit(); if (e.key === 'Escape') this._dialog = null; }}
        />
        ${d.error ? html`<div class="dialog-error">${d.error}</div>` : ''}
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-primary"
            ?disabled=${!this._dialogInput.trim() || this._creatingWorkstream}
            @click=${submit}
          >${this._creatingWorkstream ? 'Creating…' : 'Create'}</button>
        </div>
      `;
    }
    if (d.type === 'discard-changes') {
      return html`
        <div class="dialog-title">Undo changes</div>
        <div class="dialog-body">
          Throw away every change since your last save? This can't be undone.
        </div>
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-danger" ?disabled=${this._discarding}
            @click=${this._discard}>${this._discarding ? 'Undoing…' : 'Undo changes'}</button>
        </div>
      `;
    }
    if (d.type === 'delete-workstream') {
      return html`
        <div class="dialog-title">Delete Workstream</div>
        <div class="dialog-body">
          Delete <strong>${d.name}</strong>? This permanently removes its branch,
          working tree, and sandbox from the server.
        </div>
        ${this._renderDeletionWarning(d.impact)}
        ${d.error ? html`<div class="dialog-error">${d.error}</div>` : ''}
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-danger"
            ?disabled=${this._deletingWorkstream}
            @click=${() => this._deleteWorkstream(d.id)}
          >${this._deletingWorkstream ? 'Deleting…' : 'Delete workstream'}</button>
        </div>
      `;
    }
    if (d.type === 'create-folder') {
      const label = d.parentPath ? `inside ${d.parentPath}/` : 'at project root';
      return html`
        <div class="dialog-title">New Folder</div>
        <div class="dialog-body">Create a new folder ${label}.</div>
        <input
          class="dialog-input"
          type="text"
          placeholder="folder-name"
          .value=${this._dialogInput}
          @input=${e => this._dialogInput = e.target.value}
          @keydown=${e => { if (e.key === 'Enter') this._createFolder(d.parentPath, this._dialogInput); if (e.key === 'Escape') this._dialog = null; }}
        />
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-primary"
            ?disabled=${!this._dialogInput.trim()}
            @click=${() => this._createFolder(d.parentPath, this._dialogInput)}
          >Create</button>
        </div>
      `;
    }
    if (d.type === 'create-file') {
      const label = d.parentPath ? `inside ${d.parentPath}/` : 'at project root';
      return html`
        <div class="dialog-title">New File</div>
        <div class="dialog-body">Create a new file ${label}.</div>
        <input
          class="dialog-input"
          type="text"
          placeholder="file-name.js"
          .value=${this._dialogInput}
          @input=${e => this._dialogInput = e.target.value}
          @keydown=${e => { if (e.key === 'Enter') this._createFile(d.parentPath, this._dialogInput); if (e.key === 'Escape') this._dialog = null; }}
        />
        ${d.error ? html`<div class="dialog-error">${d.error}</div>` : ''}
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-primary"
            ?disabled=${!this._dialogInput.trim()}
            @click=${() => this._createFile(d.parentPath, this._dialogInput)}
          >Create</button>
        </div>
      `;
    }
    if (d.type === 'rename') {
      const kind = d.isDir ? 'Folder' : 'File';
      return html`
        <div class="dialog-title">Rename ${kind}</div>
        <input
          class="dialog-input"
          type="text"
          .value=${this._dialogInput}
          @input=${e => this._dialogInput = e.target.value}
          @keydown=${e => { if (e.key === 'Enter') this._renameItem(d.path, this._dialogInput, d.isDir); if (e.key === 'Escape') this._dialog = null; }}
        />
        ${d.error ? html`<div class="dialog-error">${d.error}</div>` : ''}
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-primary"
            ?disabled=${!this._dialogInput.trim()}
            @click=${() => this._renameItem(d.path, this._dialogInput, d.isDir)}
          >Rename</button>
        </div>
      `;
    }
    if (d.type === 'delete-confirm') {
      const name = d.path.split('/').pop();
      const kind = d.isDir ? 'folder' : 'file';
      return html`
        <div class="dialog-title">Delete ${d.isDir ? 'Folder' : 'File'}</div>
        <div class="dialog-body">Delete <strong>${name}</strong>? This ${d.isDir ? 'and all its contents ' : ''}cannot be undone.</div>
        <div class="dialog-actions">
          <button class="dialog-btn" @click=${() => this._dialog = null}>Cancel</button>
          <button class="dialog-btn dialog-btn-danger" @click=${() => this._deleteItem(d.path, d.isDir)}>Delete ${kind}</button>
        </div>
      `;
    }
    return '';
  }

  _renderContextMenu() {
    const m = this._contextMenu;
    if (!m) return '';
    const fileParent = m.isDir ? m.path : (m.path.includes('/') ? m.path.split('/').slice(0, -1).join('/') : '');
    const multiSelected = this._selectedFiles.size > 1 && this._selectedFiles.has(m.path);
    return html`
      <div class="ctx-menu" style="left:${m.x}px;top:${m.y}px" @click=${e => e.stopPropagation()}>
        ${!multiSelected ? html`
          <button class="ctx-menu-item" @click=${() => this._openCreateFileDialog(fileParent)}>
            New file${m.isDir ? ' inside' : ' here'}
          </button>
          <button class="ctx-menu-item" @click=${() => this._openCreateFolderDialog(fileParent)}>
            New folder${m.isDir ? ' inside' : ' here'}
          </button>
          <div class="ctx-menu-sep"></div>
          <button class="ctx-menu-item" @click=${() => this._openRenameDialog(m.path, m.isDir)}>
            Rename<span class="ctx-menu-key">F2</span>
          </button>
        ` : ''}
        <button class="ctx-menu-item danger" @click=${() => {
          this._contextMenu = null;
          if (multiSelected) {
            this._deleteSelected();
          } else {
            this._openDeleteDialog(m.path, m.isDir);
          }
        }}>Delete${multiSelected ? ` ${this._selectedFiles.size} files` : ''}</button>
      </div>
    `;
  }

  async _deleteSelected() {
    if (!this.project) return;
    const paths = [...this._selectedFiles];
    for (const path of paths) {
      try {
        const res = await fetch(`/api/projects/${this.project.id}/fs/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path }),
        });
        if (res.ok) {
          const affected = this._openFiles.filter(f => f.path === path || f.path.startsWith(path + '/'));
          affected.forEach(f => this._confirmClose(f.path));
          const affectedImages = this._openImages.filter(p => p === path || p.startsWith(path + '/'));
          affectedImages.forEach(p => this._closeImage(p));
        }
      } catch (e) {
        console.error('Failed to delete', path, e);
      }
    }
    this._selectedFiles = new Set();
    await this._loadFileTree();
    this._loadChanges();
  }

  _renderChangesContextMenu() {
    const m = this._changesContextMenu;
    if (!m) return '';
    return html`
      <div class="ctx-menu" style="left:${m.x}px;top:${m.y}px" @click=${e => e.stopPropagation()}>
        <button class="ctx-menu-item danger" @click=${() => this._revertFile(m.file)}>Revert changes</button>
      </div>
    `;
  }

  async _saveIdentity() {
    if (!this._identityName.trim() || !this._identityEmail.trim()) return;
    this._savingIdentity = true;
    try {
      const res = await fetch('/api/config', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gitName: this._identityName.trim(), gitEmail: this._identityEmail.trim() }),
      });
      if (res.ok) {
        this._identityNeeded = false;
        // Retry the commit now that identity is set
        await this._commit({ all: this._lastCommitAll });
      }
    } catch (e) {
      console.error('Failed to save identity', e);
    } finally {
      this._savingIdentity = false;
    }
  }

  // For git routes: on a non-2xx response (or a `{ ok: false }` body), puts the
  // backend's error — usually git's stderr — in the sidebar status bar and
  // returns false. The body is only read on failure, so callers can still
  // `res.json()` a success.
  async _checkGitResponse(res, label) {
    if (res.ok) {
      const body = await res.clone().json().catch(() => null);
      if (body?.ok !== false) return true;
      this._gitError = { label, message: body.error || 'git operation failed' };
      return false;
    }
    const body = await res.json().catch(() => null);
    this._gitError = { label, message: body?.error || `request failed (${res.status})` };
    return false;
  }

  async _sync() {
    if (!this.project || this._syncing) return;
    this._syncing = true;
    this._gitError = null;
    const label = this._remoteStatus?.hasUpstream === false ? 'Publish failed' : 'Sync failed';
    try {
      const res = await fetch(`/api/projects/${this.project.id}/sync`, { method: 'POST' });
      if (!(await this._checkGitResponse(res, label))) {
        // A conflict is shown where it is, not as an error.
        if (res.status === 409) { this._gitError = null; await this._loadChanges(); }
        return;
      }
      await this._loadChanges();
      this._loadHistory();
    } catch (e) {
      console.error('Failed to sync', e);
      this._gitError = { label, message: e.message };
    } finally {
      this._syncing = false;
    }
  }

  // --- The Summary view (docs/summary-view.md) -----------------------------

  _setSidebarMode(mode) {
    this._sidebarMode = mode;
    this._savePref('sidebarMode', mode);
    if (mode === 'git' && this._filesOpen) this._loadFileTree();
  }

  // The user's edit of the Description, shared by both views. Saved after a
  // pause; incoming ones wait until it is.
  _editSummary(text) {
    this._summary = { ...this._summary, text, edited: true };
    clearTimeout(this._summaryTimer);
    this._summaryTimer = setTimeout(() => this._flushSummary(), 600);
  }

  async _flushSummary() {
    if (!this._summaryTimer || !this.project) return;
    clearTimeout(this._summaryTimer);
    const text = this._summary.text;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/summary`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (res.ok && this._summary.text === text) this._summary = await res.json();
    } catch (e) {
      console.error('Failed to save the description', e);
    } finally {
      if (this._summary.text === text) this._summaryTimer = null;
    }
  }

  // Save with no description: say which files.
  _fallbackMessage() {
    const names = this._files.map(f => f.path.split('/').pop());
    if (!names.length) return 'Save changes';
    return names.length <= 3 ? `Update ${names.join(', ')}` : `Update ${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
  }

  async _loadHistory() {
    if (!this.project) return;
    const id = this.project.id;
    try {
      const res = await fetch(`/api/projects/${id}/history?limit=${this._historyAll ? 200 : 5}`);
      if (res.ok && this.project?.id === id) this._history = await res.json();
    } catch (e) {
      console.error('Failed to load saved versions', e);
    }
  }

  // Commits can come from anywhere (the agent, the terminal), and show up as
  // changes or remote-status events, which come in bursts.
  _historySoon() {
    clearTimeout(this._historyTimer);
    this._historyTimer = setTimeout(() => this._loadHistory(), 1500);
  }

  async _discard() {
    if (!this.project || this._discarding) return;
    this._discarding = true;
    this._gitError = null;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/discard`, { method: 'POST' });
      if (!(await this._checkGitResponse(res, 'Undo failed'))) return;
      clearTimeout(this._summaryTimer);
      this._summaryTimer = null;
      this._summary = EMPTY_SUMMARY;
      await this._loadChanges();
    } catch (e) {
      this._gitError = { label: 'Undo failed', message: e.message };
    } finally {
      this._discarding = false;
      if (this._dialog?.type === 'discard-changes') this._dialog = null;
    }
  }

  // Go back to a version: its files become unsaved changes.
  async _restore(version) {
    if (!this.project || this._restoring) return;
    this._restoring = true;
    this._gitError = null;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha: version.sha }),
      });
      if (await this._checkGitResponse(res, 'Going back failed')) await this._loadChanges();
    } catch (e) {
      this._gitError = { label: 'Going back failed', message: e.message };
    } finally {
      this._restoring = false;
    }
  }

  _askAgentToFix() {
    const files = this._files.filter(f => f.conflict).map(f => f.path);
    this._sendToAgent(`Syncing stopped on a merge conflict in ${files.join(', ')}. Resolve the conflicts, keeping what both sides meant, and stage the files. Don't commit: I'll save it.`);
  }

  // "Today, 2:14 PM", "Yesterday, 4:40 PM", else the date.
  _formatVersionTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((day(new Date()) - day(d)) / 86400000);
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (days === 0) return `Today, ${time}`;
    if (days === 1) return `Yesterday, ${time}`;
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(days > 300 ? { year: 'numeric' } : {}) });
  }

  _renderSidebarSwitch() {
    const tab = (mode, label) => html`<button role="tab" aria-selected=${this._sidebarMode === mode ? 'true' : 'false'}
      class=${this._sidebarMode === mode ? 'on' : ''} @click=${() => this._setSidebarMode(mode)}>${label}</button>`;
    return html`<div class="view-switch-wrap"><div class="view-switch" role="tablist" aria-label="Sidebar view">${tab('summary', 'Summary')}${tab('git', 'Files & Git')}</div></div>`;
  }

  _renderSummary() {
    const conflicts = this._files.filter(f => f.conflict);
    const state = conflicts.length ? 'conflict' : this._files.length ? 'unsaved' : 'clean';
    const versions = this._history?.versions ?? [];
    const total = this._history?.total ?? 0;
    const latest = versions[0];
    const rs = this._remoteStatus;
    const publish = rs?.hasUpstream === false;
    return html`
      <div class="summary">
        <div class="summary-head">
          <div class="summary-status">
            <span class="summary-dot ${state}"></span>
            <span class="summary-state">${state === 'conflict' ? 'Merge conflict' : state === 'unsaved' ? 'Unsaved changes' : 'All changes saved'}</span>
          </div>
          ${state === 'unsaved' ? html`<div class="summary-when">
            <button class="summary-files" title="See them in Files &amp; Git" @click=${() => this._setSidebarMode('git')}>${this._files.length} ${this._files.length === 1 ? 'file' : 'files'} changed</button>${latest ? ` since ${this._formatVersionTime(latest.time)}` : ''}
          </div>` : ''}
        </div>

        ${state === 'unsaved' ? html`
          <div class="summary-card">
            <label class="summary-label" for="summary-text">Description</label>
            <textarea id="summary-text" class="summary-text"
              placeholder="The agent describes its changes here when it finishes. You can also write your own."
              .value=${this._summary.text}
              @input=${e => this._editSummary(e.target.value)}></textarea>
            ${this._identityNeeded ? this._renderIdentityCard() : ''}
            <div class="summary-actions">
              <button class="summary-save" ?disabled=${this._committing} @click=${() => this._commit({ all: true })}>
                ${iconCheck}${this._committing ? 'Saving…' : 'Save'}</button>
              <button class="summary-undo" ?disabled=${this._discarding} @click=${() => { this._dialog = { type: 'discard-changes' }; }}>
                ${iconUndo}Undo changes</button>
            </div>
          </div>
        ` : state === 'clean' ? html`
          <div class="summary-empty">
            <div class="summary-empty-icon ok">${iconCheck}</div>
            <div class="summary-empty-title">No changes since your last save</div>
            <div class="summary-empty-sub">When the agent changes something, a description of it shows up here, ready to save.</div>
          </div>
        ` : html`
          <div class="summary-empty conflict">
            <div class="summary-empty-icon bad">${iconWarning}</div>
            <div class="summary-empty-title">Your changes clash with changes made elsewhere</div>
            <div class="summary-empty-sub">Switch to the Files &amp; Git view, or ask the agent to fix the merge conflict.</div>
            <div class="summary-empty-actions">
              <button class="summary-save" @click=${this._askAgentToFix}>Ask the agent to fix it</button>
              <button class="summary-undo" @click=${() => this._setSidebarMode('git')}>Open Files &amp; Git</button>
            </div>
          </div>
        `}

        <div class="versions">
          <div class="versions-head">
            <span>Saved versions</span>
            ${rs ? html`
              <button class="sync-btn summary-sync" ?disabled=${this._syncing || state === 'conflict'}
                title=${state === 'conflict' ? 'Fix the conflict first' : publish ? 'Push this branch and set its upstream' : 'Get newer versions, and send yours'}
                @click=${this._sync}>
                ${iconRefresh}${this._syncing ? (publish ? 'Publishing…' : 'Syncing…') : (publish ? 'Publish' : 'Sync')}
                ${rs.ahead > 0 || rs.behind > 0 ? html`<span class="remote-counts">
                  ${rs.ahead > 0 ? html`<span class="remote-ahead">↑${rs.ahead}</span>` : ''}
                  ${rs.behind > 0 ? html`<span class="remote-behind">↓${rs.behind}</span>` : ''}
                </span>` : ''}
              </button>` : ''}
          </div>
          ${!this._history ? '' : versions.length === 0 ? html`<div class="versions-none">Nothing saved yet.</div>` : versions.map((v, i) => html`
            <div class="version ${i === 0 ? 'latest' : ''}">
              <div class="version-main">
                <div class="version-title" title=${v.subject}>${v.subject}</div>
                <div class="version-when">${this._formatVersionTime(v.time)}</div>
              </div>
              ${i === 0 ? html`<span class="version-tag">Latest</span>` : html`
                <button class="version-restore" aria-label="Go back to this version"
                  title=${state === 'clean' ? 'Go back to this version' : 'Save or undo your changes first'}
                  ?disabled=${state !== 'clean' || this._restoring}
                  @click=${() => this._restore(v)}>${iconHistory}</button>`}
            </div>
          `)}
          ${total > versions.length ? html`<button class="link-btn versions-more"
            @click=${() => { this._historyAll = true; this._loadHistory(); }}>Show all ${total} versions</button>` : ''}
        </div>
      </div>
    `;
  }

  _staged() { return this._files.filter(f => f.staged); }
  _unstaged() { return this._files.filter(f => !f.staged); }

  async _toggleStage(file) {
    if (!this.project) return;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/changes/${file.id}/toggle`, {
        method: 'POST',
      });
      if (!(await this._checkGitResponse(res, file.staged ? 'Unstage failed' : 'Stage failed'))) return;
      const updated = await res.json();
      this._files = this._files.map(f => f.id === updated.id ? updated : f);
    } catch (e) {
      // Optimistic update on failure
      this._files = this._files.map(f =>
        f.id === file.id ? { ...f, staged: !f.staged } : f
      );
    }
  }

  async _stageAll() {
    try {
      const res = await fetch(`/api/projects/${this.project.id}/changes/stage-all`, { method: 'POST' });
      if (await this._checkGitResponse(res, 'Stage failed')) this._files = await res.json();
    } catch (e) {
      console.error('Failed to stage all', e);
      this._gitError = { label: 'Stage failed', message: e.message };
    }
  }

  async _toggleRun() {
    if (!this.project) return;
    if (!this._running) tipDone(this, 'run');
    this._buildError = '';
    try {
      const res = await fetch(`/api/projects/${this.project.id}/run`, { method: 'POST' });
      if (res.ok) {
        const { status } = await res.json();
        this._running = status === 'running';
        this._asleep = status === 'asleep';
        this._stopping = status === 'stopping';
      }
    } catch (e) {
      this._running = !this._running;
      this._stopping = false;
    }
  }

  // Wake a sleeping dev stack: the same version as before, no build.
  async _wake() {
    if (!this.project || this._waking) return;
    this._waking = true;
    this._buildError = '';
    try {
      const res = await fetch(`/api/projects/${this.project.id}/wake`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) this._buildError = body.error || 'Couldn\'t wake it — see Logs';
      else { this._running = true; this._asleep = false; }
    } catch {
      this._buildError = 'Couldn\'t reach Loop. Try again.';
    } finally {
      this._waking = false;
    }
  }

  // Pull authoritative run status + ports from the API. Used when the SSE stream
  // opens or reopens, so a missed broadcast can't leave the sidebar stale.
  async _syncRunState() {
    if (!this.project) return;
    try {
      const res = await fetch(`/api/projects/${this.project.id}`);
      if (!res.ok) return;
      const project = await res.json();
      this._running = project.status === 'running';
      this._asleep = project.status === 'asleep';
      this._stopping = project.status === 'stopping';
      if (project.status !== 'running' && project.status !== 'asleep') this._stale = false;
    } catch { /* keep whatever we had */ }
    if (this._running) this._fetchPorts();
  }

  // A published port's address: the URL Loop reports for it, else its host
  // port on the host serving this page.
  _appUrl(port) {
    return port.url || `http://${window.location.hostname}:${port.hostPort}`;
  }

  get _canDeploy() {
    return !!this.project?.hasCompose && !this.project?.parentId;
  }

  async _loadRelease() {
    if (!this.project?.hasCompose) { this._release = null; return; }
    const id = this.project.id;
    try {
      // A workstream's charts mark its project's releases.
      const res = await fetch(`/api/projects/${this.project.parentId || id}/release`);
      if (res.ok && this.project?.id === id) this._release = await res.json();
    } catch {}
  }

  async _fetchPorts() {
    if (!this.project) return;
    try {
      const res = await fetch(`/api/projects/${this.project.id}/ports`);
      if (res.ok) this._ports = await res.json();
    } catch { /* ignore */ }
  }

  async _restartRun() {
    if (!this.project) return;
    this._ports = [];
    try {
      await fetch(`/api/projects/${this.project.id}/restart`, { method: 'POST' });
    } catch { /* ignore */ }
  }

  // Commit what's staged (Files & Git), or with `all` everything (the Summary
  // view's Save), with the Description as the message.
  async _commit({ all = false } = {}) {
    if (!this.project) return;
    const message = this._summary.text.trim() || (all ? this._fallbackMessage() : '');
    if (!message) return;
    const staged = this._staged();
    if (!all && staged.length === 0) return;
    this._lastCommitAll = all;
    this._committing = true;
    this._gitError = null;
    try {
      await this._flushSummary();
      const res = await fetch(`/api/projects/${this.project.id}/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, all }),
      });
      const result = await res.json().catch(() => ({}));
      if (res.ok && result.ok) {
        this._files = all ? [] : this._files.filter(f => !f.staged);
        this._summary = EMPTY_SUMMARY;
        this._loadHistory();
        this._committed = true;
        this._identityNeeded = false;
        setTimeout(() => this._committed = false, 2500);
        fetch(`/api/projects/${this.project.id}/remote-status`)
          .then(r => r.ok ? r.json() : null)
          .then(s => { if (s !== null) this._remoteStatus = s; });
      } else {
        const msg = result.error || 'commit failed';
        console.error('Commit failed:', msg);
        const isIdentityError = /user\.(name|email)|identity unknown|Please tell me who you are/i.test(msg);
        if (isIdentityError) {
          this._identityNeeded = true;
          this._identityName = '';
          this._identityEmail = '';
          // Pre-populate from saved config
          fetch('/api/config').then(r => r.ok ? r.json() : null).then(cfg => {
            if (cfg) { this._identityName = cfg.gitName || ''; this._identityEmail = cfg.gitEmail || ''; }
          });
        } else {
          this._gitError = { label: 'Commit failed', message: msg };
        }
      }
    } catch (e) {
      this._gitError = { label: 'Commit failed', message: e.message };
    } finally {
      this._committing = false;
    }
  }

  _back() {
    this.dispatchEvent(new CustomEvent('navigate-home', { bubbles: true, composed: true }));
  }

  // The top bar switched this project's agent CLI; the backend has already torn
  // down its agent session and the terminal reconnects on its own.
  _onAgentCliChanged(e) {
    this.project = { ...this.project, agentCli: e.detail.agentCli };
  }

  // The mobile input bar drives whichever terminal tab is showing.
  _activeTermWs() {
    return this._activeTab === 'shell' ? this._shellWs : this._termWs;
  }

  _sendEscape() {
    const ws = this._activeTermWs();
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'input', data: '\x1b' }));
    }
  }

  _sendMobileInput() {
    const text = this._mobileInput;
    if (!text.trim()) return;
    if (this._starts[this._activeTab === 'shell' ? 'shell' : 'agent']?.state !== 'ready') return; // keep the text
    const ws = this._activeTermWs();
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'input', data: text + '\r' }));
    }
    this._mobileInput = '';
    this._inputOpen = false;
  }

  _pathParts(path) {
    const parts = path.split('/');
    const filename = parts.pop();
    const dir = parts.length > 0 ? parts.join('/') + '/' : '';
    return { dir, filename };
  }

  static SIDEBAR_WIDTH_KEY = 'loop.sidebarWidth';
  static SIDEBAR_MIN = 200;
  static SIDEBAR_MAX = 720;

  _loadSidebarWidth() {
    try {
      const raw = Number(localStorage.getItem(LoopProjectScreen.SIDEBAR_WIDTH_KEY));
      if (Number.isFinite(raw) && raw > 0) return this._clampSidebarWidth(raw);
    } catch {}
    return 320;
  }

  _clampSidebarWidth(w) {
    const max = Math.min(LoopProjectScreen.SIDEBAR_MAX, Math.max(LoopProjectScreen.SIDEBAR_MIN, window.innerWidth - 320));
    return Math.round(Math.min(max, Math.max(LoopProjectScreen.SIDEBAR_MIN, w)));
  }

  // Pointer capture keeps the drag alive over the xterm canvas / iframes.
  _startSidebarResize(e) {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = this._sidebarWidth;
    const handle = e.currentTarget;
    handle.setPointerCapture?.(e.pointerId);
    this._resizingSidebar = true;
    this.requestUpdate();

    const onMove = (ev) => {
      this._sidebarWidth = this._clampSidebarWidth(startWidth + (ev.clientX - startX));
    };
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      handle.releasePointerCapture?.(e.pointerId);
      this._resizingSidebar = false;
      this.requestUpdate();
      try { localStorage.setItem(LoopProjectScreen.SIDEBAR_WIDTH_KEY, String(this._sidebarWidth)); } catch {}
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }

  _renderFileRow(file) {
    const { dir, filename } = this._pathParts(file.path);
    const isDir = file.path.endsWith('/');
    const tabId = this._diffTabId(file.path, file.staged);
    const isActive = this._activeTab === tabId;
    return html`
      <div class="file-row ${isActive ? 'selected' : ''} ${isDir ? 'no-diff' : ''}" @click=${() => this._openDiff(file)} @contextmenu=${(e) => this._showChangesContextMenu(e, file)}>
        <div class="file-checkbox ${file.staged ? 'checked' : ''}"
          @click=${(e) => { e.stopPropagation(); this._toggleStage(file); }}>
          ${file.staged ? html`
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
              <path d="m5 12 5 5L20 7"/>
            </svg>
          ` : ''}
        </div>
        <span class="status-badge status-${file.status}">${file.status}</span>
        <span class="file-path" title=${file.path}>
          <span class="dir">${dir}</span>${filename}
        </span>
        <span class="diff-stat">
          ${file.additions > 0 ? html`<span class="diff-add">+${file.additions}</span>` : ''}
          ${file.deletions > 0 ? html`<span class="diff-del">-${file.deletions}</span>` : ''}
        </span>
      </div>
    `;
  }

  _toggleDir(path) {
    const next = new Set(this._expandedDirs);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    this._expandedDirs = next;
  }

  async _runSearch() {
    const q = this._searchQuery.trim();
    if (!q) { this._searchResults = null; return; }
    this._searchLoading = true;
    try {
      const params = new URLSearchParams({ q, caseSensitive: this._searchCaseSensitive });
      const res = await fetch(`/api/projects/${this.project.id}/search?${params}`);
      if (!res.ok) { this._searchResults = null; return; }
      const data = await res.json();
      this._searchResults = data;
      // Auto-expand all result files
      this._searchExpandedFiles = new Set(data.results.map(r => r.file));
    } finally {
      this._searchLoading = false;
    }
  }

  _toggleSearchFile(filePath) {
    const next = new Set(this._searchExpandedFiles);
    if (next.has(filePath)) next.delete(filePath); else next.add(filePath);
    this._searchExpandedFiles = next;
  }

  async _openFileAtLine(filePath, line) {
    this._pendingNavLine = { path: filePath, line };
    if (this._isMarkdownFile(filePath)) this._setMarkdownEditing(filePath, true);
    await this._openFile(filePath);
    this._applyPendingNav();
  }

  _applyPendingNav() {
    if (!this._pendingNavLine) return;
    const { path, line } = this._pendingNavLine;
    if (this._activeTab === path && this._monacoEditor && this._fileModels.has(path)) {
      this._monacoEditor.revealLineInCenter(line);
      this._monacoEditor.setPosition({ lineNumber: line, column: 1 });
      this._monacoEditor.focus();
      this._pendingNavLine = null;
    }
  }

  _renderMarkdownHtml(path) {
    const model = this._fileModels.get(path);
    if (!model) return null;
    const versionId = model.getAlternativeVersionId();
    const cached = this._markdownCache.get(path);
    if (cached?.versionId === versionId) return cached.html;

    const frag = DOMPurify.sanitize(marked.parse(model.getValue(), { gfm: true }), { RETURN_DOM_FRAGMENT: true });
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    for (const img of frag.querySelectorAll('img[src]')) {
      const target = this._resolveRepoPath(dir, img.getAttribute('src'));
      if (target) img.setAttribute('src', `/api/projects/${this.project.id}/image?path=${encodeURIComponent(target)}`);
    }
    // GitHub-style heading ids so in-document #anchors work.
    const seen = new Map();
    for (const h of frag.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
      const base = h.textContent.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      h.id = n ? `${base}-${n}` : base;
    }
    // ```mermaid blocks: swap in the rendered SVG when we have it; until then
    // the source stays visible as a code block.
    const pending = [];
    for (const code of frag.querySelectorAll('pre > code.language-mermaid')) {
      const pre = code.parentElement;
      const src = code.textContent;
      const result = mermaidResults.get(src);
      if (result?.svg) {
        const box = document.createElement('div');
        box.className = 'mermaid-diagram';
        box.innerHTML = result.svg;   // produced by mermaid in strict mode from sanitized text
        pre.replaceWith(box);
      } else if (result?.error) {
        const note = document.createElement('div');
        note.className = 'mermaid-error';
        note.textContent = `Unable to render Mermaid diagram: ${result.error}`;
        pre.before(note);
      } else {
        pending.push(src);
      }
    }
    if (pending.length) this._renderMermaidDiagrams(path, pending);
    const holder = document.createElement('div');
    holder.appendChild(frag);
    const html = holder.innerHTML;
    this._markdownCache.set(path, { versionId, html });
    return html;
  }

  async _renderMermaidDiagrams(path, sources) {
    const todo = [...new Set(sources)].filter(src => !mermaidInFlight.has(src));
    if (!todo.length) return;
    todo.forEach(src => mermaidInFlight.add(src));
    try {
      let mermaid;
      try {
        mermaid = await loadMermaid(getComputedStyle(this).getPropertyValue('--font-sans').trim());
      } catch (err) {
        mermaidLoader = null;   // let a later preview retry the import
        for (const src of todo) mermaidResults.set(src, { error: `could not load Mermaid (${err?.message || err})` });
        return;
      }
      for (const src of todo) {
        try {
          const { svg } = await mermaid.render(`loop-mermaid-${++mermaidSeq}`, src);
          mermaidResults.set(src, { svg });
        } catch (err) {
          mermaidResults.set(src, { error: String(err?.message || err).split('\n')[0] });
        }
        while (mermaidResults.size > MERMAID_CACHE_MAX) mermaidResults.delete(mermaidResults.keys().next().value);
      }
    } finally {
      todo.forEach(src => mermaidInFlight.delete(src));
    }
    // Rebuild the preview HTML with the diagrams in place. The version id is
    // unchanged, so _syncMarkdownScroll() leaves the scroll position alone.
    this._markdownCache.delete(path);
    this.requestUpdate();
  }

  // Resolve a link/src from a markdown file to a repo-relative path, or null
  // when it points outside the repo (absolute URLs, anchors, data: URIs).
  _resolveRepoPath(dir, href) {
    if (!href || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) return null;
    let clean = href.split(/[?#]/)[0];
    try { clean = decodeURIComponent(clean); } catch { /* keep as written */ }
    const parts = clean.startsWith('/') ? [] : (dir ? dir.split('/') : []);
    for (const seg of clean.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop(); else parts.push(seg);
    }
    return parts.length ? parts.join('/') : null;
  }

  _onMarkdownClick(e, path) {
    const a = e.composedPath().find(el => el.tagName === 'A');
    const href = a?.getAttribute('href');
    if (!href) return;
    e.preventDefault();
    if (href.startsWith('#')) {
      const id = decodeURIComponent(href.slice(1));
      e.currentTarget.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView();
      return;
    }
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    const target = this._resolveRepoPath(dir, href);
    if (target) {
      if (!target.endsWith('/')) this._openFile(target);
    } else {
      window.open(href, '_blank', 'noopener,noreferrer');
    }
  }

  _renderMarkdownToolbar(path) {
    if (!this._isFilePath(path) || !this._isMarkdownFile(path)) return '';
    const editing = this._markdownEditing.has(path);
    return html`
      <div class="md-toolbar">
        <span class="md-toolbar-path">${path}</span>
        <button class="md-toolbar-btn" @click=${() => this._setMarkdownEditing(path, !editing)}>
          ${editing ? 'Preview' : html`${iconPencil} Edit`}
        </button>
      </div>
    `;
  }

  // Put the preview back where the user left it. The element is recreated
  // whenever the tab comes back into view, and its contents are replaced
  // wholesale whenever the file changes on disk (the poll that resumes on tab
  // activation reloads the model) — both reset scrollTop to 0, so this runs on
  // every update and re-applies the saved offset whenever what's on screen is
  // not what was there last time.
  _syncMarkdownScroll() {
    const path = this._activeTab;
    const el = this._isMarkdownPreview(path) ? this.shadowRoot?.querySelector('.md-preview') : null;
    const versionId = el ? this._markdownCache.get(path)?.versionId : undefined;
    if (versionId === undefined) {   // hidden, or still showing "Loading…"
      this._mdShown = null;
      return;
    }
    if (this._mdShown?.path === path && this._mdShown.versionId === versionId) return;
    this._mdShown = { path, versionId };
    el.scrollTop = this._markdownScroll.get(path) ?? 0;
  }

  _onMarkdownScroll(e, path) {
    const el = e.currentTarget;
    // Scroll events are delivered a frame late, so one can arrive after the
    // element was detached by a tab switch or reset by a content swap. Both
    // report 0 and would overwrite the position we're trying to remember.
    if (!el.isConnected || this._mdShown?.path !== path) return;
    this._markdownScroll.set(path, el.scrollTop);
  }

  _renderMarkdownPreview(path) {
    const rendered = this._renderMarkdownHtml(path);
    // Keyed so switching between two markdown tabs gets a fresh element
    // instead of inheriting the other file's scroll offset.
    return keyed(path, html`
      <div class="md-preview"
        @click=${(e) => this._onMarkdownClick(e, path)}
        @scroll=${(e) => this._onMarkdownScroll(e, path)}>
        ${rendered === null
          ? html`<div class="log-empty">Loading…</div>`
          : html`<div class="md-body">${unsafeHTML(rendered)}</div>`}
      </div>
    `);
  }

  _focusSearch() {
    this._searchOpen = true;
    requestAnimationFrame(() => {
      const input = this.shadowRoot?.querySelector('.search-input');
      if (input) { input.focus(); input.select(); }
    });
  }

  _renderSearchResults() {
    if (this._searchLoading) return html`<div class="search-status">Searching…</div>`;
    if (!this._searchResults) return '';
    const { results, total } = this._searchResults;
    if (results.length === 0) return html`<div class="search-status">No results</div>`;
    return html`
      <div class="search-status">${total} match${total !== 1 ? 'es' : ''} in ${results.length} file${results.length !== 1 ? 's' : ''}${total >= 100 ? ' (limit reached)' : ''}</div>
      <div class="search-results">
        ${results.map(({ file, matches }) => {
          const expanded = this._searchExpandedFiles.has(file);
          const fname = file.split('/').pop();
          const fdir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
          return html`
            <div class="search-file-row" @click=${() => this._toggleSearchFile(file)}>
              <svg class="tree-dir-chevron ${expanded ? 'open' : ''}" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="m9 6 6 6-6 6"/>
              </svg>
              <svg class="tree-icon tree-dir-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                <polyline points="14 2 14 8 20 8"/>
              </svg>
              <span class="search-file-name" title=${file}>${fname}${fdir ? html`<span style="color:var(--fg-3)"> ${fdir}</span>` : ''}</span>
              <span class="search-match-count">${matches.length}</span>
            </div>
            ${expanded ? matches.map(m => {
              const before = m.text.slice(0, m.matchStart);
              const match = m.text.slice(m.matchStart, m.matchEnd);
              const after = m.text.slice(m.matchEnd);
              return html`
                <div class="search-match-row" @click=${() => this._openFileAtLine(file, m.line)}>
                  <span class="search-match-line-num">${m.line}</span>
                  <span class="search-match-text">${before}<span class="search-match-hl">${match}</span>${after}</span>
                </div>
              `;
            }) : ''}
          `;
        })}
      </div>
    `;
  }

  _renderTreeNodes(nodes, depth = 0, parentPath = '') {
    const indent = depth * 14;
    return nodes.map(node => {
      const nodePath = parentPath ? `${parentPath}/${node.name}` : node.name;
      if (node.type === 'dir') {
        const open = this._expandedDirs.has(nodePath);
        const isDropTarget = this._dropTargetDir === nodePath;
        const isSelected = this._selectedFiles.has(nodePath);
        const isDragging = this._draggingPath === nodePath ||
          (this._draggingPath && this._selectedFiles.has(this._draggingPath) && this._selectedFiles.has(nodePath));
        return html`
          <div class="tree-node ${isDropTarget ? 'drop-target' : ''} ${isSelected ? 'selected' : ''} ${isDragging ? 'dragging' : ''}" style="padding-left:${12 + indent}px"
            draggable="true"
            @dragstart=${(e) => { this._draggingPath = nodePath; e.dataTransfer.setData('text/x-loop-filepath', nodePath); e.dataTransfer.effectAllowed = 'move'; }}
            @dragend=${() => { this._draggingPath = null; this._dropTargetDir = null; }}
            @dragover=${(e) => this._onTreeDragOver(e, nodePath)}
            @drop=${(e) => this._onTreeDrop(e, nodePath)}
            @contextmenu=${(e) => this._showContextMenu(e, nodePath, true)}
          >
            <button class="tree-dir-toggle" @click=${(e) => {
              e.stopPropagation();
              this._handleNodeClick(e, nodePath, true);
              if (!e.ctrlKey && !e.metaKey && !e.shiftKey) this._toggleDir(nodePath);
            }}>
              <svg class="tree-dir-chevron ${open ? 'open' : ''}" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="m9 6 6 6-6 6"/>
              </svg>
              <svg class="tree-icon tree-dir-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="none">
                <path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z"/>
              </svg>
              <span class="tree-node-name">${node.name}</span>
            </button>
          </div>
          ${open ? this._renderTreeNodes(node.children, depth + 1, nodePath) : ''}
        `;
      } else {
        const isSelected = this._selectedFiles.has(nodePath);
        const isDragging = this._draggingPath === nodePath ||
          (this._draggingPath && this._selectedFiles.has(this._draggingPath) && this._selectedFiles.has(nodePath));
        return html`
          <div
            class="tree-node ${isSelected ? 'selected' : ''} ${isDragging ? 'dragging' : ''}"
            style="padding-left:${12 + indent + 15}px;cursor:pointer"
            draggable="true"
            @dragstart=${(e) => { this._draggingPath = nodePath; e.dataTransfer.setData('text/x-loop-filepath', nodePath); e.dataTransfer.effectAllowed = 'move'; }}
            @dragend=${() => { this._draggingPath = null; this._dropTargetDir = null; }}
            @click=${(e) => this._handleNodeClick(e, nodePath)}
            @contextmenu=${(e) => this._showContextMenu(e, nodePath, false)}
          >
            <svg class="tree-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
              <polyline points="14 2 14 8 20 8"/>
            </svg>
            <span class="tree-node-name">${node.name}</span>
          </div>
        `;
      }
    });
  }

  // The Git identity, asked for when a commit fails without one.
  _renderIdentityCard() {
    return html`
      <div class="identity-card">
        <div class="identity-card-title">Git identity required</div>
        <div class="identity-card-sub">Set your name and email to commit.</div>
        <div class="identity-inputs">
          <input
            class="identity-input"
            type="text"
            placeholder="Your name"
            .value=${this._identityName}
            @input=${e => this._identityName = e.target.value}
            @keydown=${e => e.key === 'Enter' && this._saveIdentity()}
          />
          <input
            class="identity-input"
            type="email"
            placeholder="you@example.com"
            .value=${this._identityEmail}
            @input=${e => this._identityEmail = e.target.value}
            @keydown=${e => e.key === 'Enter' && this._saveIdentity()}
          />
        </div>
        <button
          class="identity-save-btn"
          ?disabled=${!this._identityName.trim() || !this._identityEmail.trim() || this._savingIdentity}
          @click=${this._saveIdentity}
        >${this._savingIdentity ? 'Saving…' : 'Save & commit'}</button>
      </div>
    `;
  }

  _renderSidebar(asTab = false) {
    const staged = this._staged();
    const unstaged = this._unstaged();
    const allFiles = [...staged, ...unstaged];
    const branch = this.project?.branch || 'main';

    return html`
      <div class="sidebar ${asTab ? 'as-tab' : ''}" style=${asTab ? '' : `width:${this._sidebarWidth}px`}>
        ${asTab && this.project?.hasCompose ? html`<div class="sidebar-top">${this._renderEnvs()}</div>` : ''}
        ${this._renderSidebarSwitch()}

        ${this._sidebarMode === 'summary' ? this._renderSummary() : html`
        <div class="collapsible-section">
          <div class="section-header" @click=${() => this._changesOpen = !this._changesOpen}>
            <div class="section-header-left">
              <svg class="section-chevron ${this._changesOpen ? 'open' : ''}" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="m9 6 6 6-6 6"/>
              </svg>
              <div class="section-title">
                Changes
                ${allFiles.length > 0 ? html`<span class="count-badge">${allFiles.length}</span>` : ''}
              </div>
            </div>
            <div class="section-actions" @click=${e => e.stopPropagation()}>
              <button class="link-btn" @click=${this._stageAll}>Stage all</button>
              <button class="icon-btn-sm" title="Refresh" @click=${this._loadChanges}>${iconRefresh}</button>
              <button class="icon-btn-sm" title="More actions" @click=${this._showPanelMenu}>${iconMore}</button>
            </div>
          </div>

          ${this._changesOpen ? html`
            <div class="changes-section">
              ${allFiles.length === 0 ? html`
                <div class="clean-state">
                  ${this._committed ? html`
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--add)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;margin-bottom:4px;vertical-align:middle">
                      <path d="m5 12 5 5L20 7"/>
                    </svg>
                    Committed successfully
                  ` : 'Working tree clean'}
                </div>
              ` : html`
                ${staged.length > 0 ? html`
                  <div class="subhead">Staged</div>
                  ${staged.map(f => this._renderFileRow(f))}
                ` : ''}
                ${unstaged.length > 0 ? html`
                  <div class="subhead">Unstaged</div>
                  ${unstaged.map(f => this._renderFileRow(f))}
                ` : ''}
              `}
            </div>

            <div class="commit-box">
              <textarea
                class="commit-textarea"
                aria-label="Description"
                placeholder="${staged.length > 0 ? 'Commit message…' : 'Stage files to commit'}"
                .value=${this._summary.text}
                @input=${e => this._editSummary(e.target.value)}
                ?disabled=${staged.length === 0}
              ></textarea>
              ${this._identityNeeded ? this._renderIdentityCard() : ''}
              <div class="commit-row">
                <div class="branch-indicator">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="9" r="2"/>
                    <path d="M6 7v10"/><path d="M18 11c0 3.5-3 5-6 5"/>
                  </svg>
                  ${branch}
                  ${this._remoteStatus ? html`
                    <span class="remote-counts">
                      ${this._remoteStatus.ahead > 0 ? html`<span class="remote-ahead">↑${this._remoteStatus.ahead}</span>` : ''}
                      ${this._remoteStatus.behind > 0 ? html`<span class="remote-behind">↓${this._remoteStatus.behind}</span>` : ''}
                    </span>
                  ` : ''}
                </div>
                <div style="display:flex;gap:6px;align-items:center">
                  ${this._remoteStatus ? html`
                    <button
                      class="sync-btn"
                      ?disabled=${this._syncing}
                      @click=${this._sync}
                      title=${this._remoteStatus.hasUpstream === false
                        ? 'Push this branch and set its upstream'
                        : 'Fetch, pull, and push'}
                    >${this._syncing
                      ? (this._remoteStatus.hasUpstream === false ? 'Publishing…' : 'Syncing…')
                      : (this._remoteStatus.hasUpstream === false ? 'Publish' : 'Sync')}</button>
                  ` : ''}
                  <button
                    class="commit-btn"
                    ?disabled=${staged.length === 0 || !this._summary.text.trim() || this._committing}
                    @click=${this._commit}
                  >
                    ${this._committing ? 'Committing…' : `Commit${staged.length > 0 ? ` ${staged.length}` : ''}`}
                  </button>
                </div>
              </div>
            </div>
          ` : ''}
        </div>

        <div class="collapsible-section">
          <div class="section-header" @click=${() => { if (!this._filesOpen) this._loadFileTree(); this._filesOpen = !this._filesOpen; }}>
            <div class="section-header-left">
              <svg class="section-chevron ${this._filesOpen ? 'open' : ''}" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="m9 6 6 6-6 6"/>
              </svg>
              <div class="section-title">Files</div>
            </div>
            <div class="section-actions" @click=${e => e.stopPropagation()}>
              <button class="icon-btn-sm" title="Refresh" @click=${this._loadFileTree}>${iconRefresh}</button>
            </div>
          </div>

          ${this._filesOpen ? html`
            <div class="file-tree ${this._dragOverFiles ? 'drag-over' : ''}"
              @click=${(e) => { if (e.target === e.currentTarget) this._selectedFiles = new Set(); }}
              @dragover=${(e) => this._onTreeDragOver(e, null)}
              @dragleave=${(e) => this._onTreeDragLeave(e)}
              @drop=${(e) => this._onTreeDrop(e, '')}
            >
              ${this._filesLoading ? html`<div class="tree-empty">Loading…</div>` :
                !this._fileTree || this._fileTree.length === 0
                  ? html`<div class="tree-empty">${this._dragOverFiles ? 'Drop to upload' : 'No files'}</div>`
                  : this._renderTreeNodes(this._fileTree)
              }
              ${this._dragOverFiles ? html`
                <div class="upload-hint">
                  ${this._dropTargetDir
                    ? `Drop to upload into ${this._dropTargetDir}/`
                    : 'Drop to upload to project root'
                  }
                </div>
              ` : this._draggingPath && this._dropTargetDir !== null ? html`
                <div class="upload-hint">
                  ${this._dropTargetDir
                    ? `Move into ${this._dropTargetDir}/`
                    : 'Move to project root'
                  }
                </div>
              ` : ''}
            </div>
          ` : ''}
        </div>

        <div class="collapsible-section">
          <div class="section-header" @click=${() => { this._searchOpen = !this._searchOpen; }}>
            <div class="section-header-left">
              <svg class="section-chevron ${this._searchOpen ? 'open' : ''}" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="m9 6 6 6-6 6"/>
              </svg>
              <div class="section-title">Search</div>
            </div>
          </div>

          ${this._searchOpen ? html`
            <div class="search-box-wrap">
              <div class="search-input-row">
                <input
                  class="search-input"
                  type="text"
                  placeholder="Search files…"
                  .value=${this._searchQuery}
                  @input=${e => { this._searchQuery = e.target.value; }}
                  @keydown=${e => { if (e.key === 'Enter') this._runSearch(); }}
                />
                <button
                  class="search-case-btn ${this._searchCaseSensitive ? 'active' : ''}"
                  title="Match case"
                  @click=${() => { this._searchCaseSensitive = !this._searchCaseSensitive; }}
                >Aa</button>
              </div>
            </div>
            ${this._renderSearchResults()}
          ` : ''}
        </div>
        `}

        <loop-status-bar .items=${this._statusItems()}
          @dismiss=${e => {
            if (e.detail.id === 'upload-error') this._uploadError = null;
            if (e.detail.id === 'git-error') this._gitError = null;
          }}></loop-status-bar>
      </div>
    `;
  }

  _renderTerminalPlaceholder() {
    return html`
      <div class="terminal-body">
        <div class="agent-tag">
          ${iconSparkle}
          claude agent · claude-sonnet-4-5
        </div>

        <div class="transcript-line">
          <div class="user-bubble">add a copy as markdown link command</div>
        </div>

        <div class="transcript-line">
          <div class="agent-think">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>
            </svg>
            Reading Toolbar.tsx…
          </div>
        </div>

        <div class="transcript-line">
          <div style="display:flex;flex-direction:column;gap:4px">
            <span class="tool-badge tool-read">read · src/editor/Toolbar.tsx</span>
          </div>
        </div>

        <div class="transcript-line">
          <div class="agent-text">
            I'll add a "Copy as Markdown link" command to the toolbar. This will copy the current selection as a formatted Markdown link to the clipboard.<br/><br/>
            Let me update <code style="font-family:var(--font-mono);font-size:12px;background:var(--bg-3);padding:1px 5px;border-radius:3px">Toolbar.tsx</code> and create the <code style="font-family:var(--font-mono);font-size:12px;background:var(--bg-3);padding:1px 5px;border-radius:3px">insertLink.ts</code> command file.
          </div>
        </div>

        <div class="transcript-line">
          <div style="display:flex;flex-direction:column;gap:4px">
            <span class="tool-badge tool-write">write · src/editor/Toolbar.tsx</span>
            <span class="tool-badge tool-write">write · src/editor/commands/insertLink.ts</span>
          </div>
        </div>

        <div class="transcript-line">
          <div class="done-line">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="m5 12 5 5L20 7"/>
            </svg>
            Done — 2 files updated, command added to toolbar
          </div>
        </div>

        <div class="transcript-line">
          <span class="cursor-blink"></span>
        </div>
      </div>
    `;
  }

  render() {
    if (!this.project) return html`<div style="padding:40px;color:var(--fg-3)">Loading…</div>`;

    const baseTabs = this._narrow ? ['agent', 'shell', 'changes'] : ['agent', 'shell'];
    const page = this._page;
    const agentVisible = this._agentVisible;
    const sidebar = !this._narrow && this._sidebarOpen;
    const twoColumns = !this._narrow && (page === 'work' ? this._pane.open : agentVisible);
    const right = twoColumns ? this._rightPx() : 0;
    const access = floating => html`<loop-agent-access ?floating=${floating} .projectId=${this.project.id} .pending=${this._agentPending || []} .lastRead=${this._agentRead}></loop-agent-access>`;
    const changeCount = this._files.length;

    return html`
      ${this._narrow ? '' : html`
      <loop-top-bar .project=${this.project}>
        <div slot="breadcrumb" class="crumbs">
          <span class="crumb-name" title=${this.project.name}>${this.project.name}</span>
          ${this._renderWorkstreamChip()}
          <span class="repo-slot">${this._renderRepoChip()}</span>
        </div>
        <div slot="actions">${this._renderEnvs()}</div>
      </loop-top-bar>
      `}

      <div class="layout ${page === 'work' ? '' : 'page'}">
        ${this._renderRail()}
        ${sidebar ? this._renderSidebar() : ''}
        ${sidebar ? html`
          <div
            class="sidebar-resizer ${this._resizingSidebar ? 'dragging' : ''}"
            @pointerdown=${this._startSidebarResize}
          ></div>
        ` : ''}

        <div class="main-area ${page !== 'work' && twoColumns ? 'fixed' : ''}"
          style="${agentVisible ? '' : 'display:none;'}${page !== 'work' && twoColumns ? `width:${right}px` : ''}">
          <div class="tab-bar">
            <div class="tab-logo" @click=${this._back} title="Back to projects">
              <svg width="22" height="18" viewBox="0 0 26 20" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M13 10C13 7.5 11 4 7.5 4C4 4 2 6.5 2 9.5C2 13.5 5 16 8 16C11 16 13 13.5 13 10Z" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
                <path d="M13 10C13 7.5 15 4 18.5 4C22 4 24 6.5 24 9.5C24 13.5 21 16 18 16C15 16 13 13.5 13 10Z" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
              </svg>
            </div>
            ${page === 'work' && !this._narrow ? html`
              <button class="icon-btn-bar" aria-label=${this._sidebarOpen ? 'Hide files' : 'Show files'} title=${this._sidebarOpen ? 'Hide files' : 'Show files'}
                @click=${() => { this._sidebarOpen = !this._sidebarOpen; this._savePref('sidebarOpen', this._sidebarOpen); }}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16v14H4zM9.5 5v14"/></svg>
              </button>` : ''}
            <div class="tabs">
              ${baseTabs.map(tab => html`
                <div
                  class="tab ${this._activeTab === tab ? 'active' : ''}"
                  @click=${() => this._activeTab = tab}
                >
                  ${{ agent: 'Agent', shell: 'Shell', changes: 'Project' }[tab]}${tab === 'changes' && changeCount > 0 ? html` <span class="count-badge">${changeCount}</span>` : ''}${tab === 'changes' && this._activeTab !== tab && this._tip ? html`<span class="new-dot"></span>` : ''}
                </div>
              `)}
              ${this._openFiles.map(({ path, dirty }) => {
                const filename = path.split('/').pop();
                return html`
                  <div
                    class="tab file-tab ${this._activeTab === path ? 'active' : ''}"
                    @click=${() => this._activeTab = path}
                    @auxclick=${(e) => e.button === 1 && this._closeFile(path, e)}
                  >
                    <span class="file-tab-name">${filename}</span>
                    ${dirty ? html`<span class="file-tab-dirty" title="Unsaved changes"></span>` : ''}
                    <span class="tab-close" @click=${(e) => this._closeFile(path, e)}>
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M18 6 6 18M6 6l12 12"/>
                      </svg>
                    </span>
                  </div>
                `;
              })}
              ${this._openDiffs.map(({ tabId, path, dirty }) => {
                const filename = path.split('/').pop();
                return html`
                  <div
                    class="tab file-tab ${this._activeTab === tabId ? 'active' : ''}"
                    @click=${() => this._activeTab = tabId}
                    @auxclick=${(e) => e.button === 1 && this._closeDiff(tabId, e)}
                  >
                    <span class="file-tab-name">${filename}</span>
                    <span class="diff-tab-badge">diff</span>
                    ${dirty ? html`<span class="file-tab-dirty" title="Unsaved changes"></span>` : ''}
                    <span class="tab-close" @click=${(e) => this._closeDiff(tabId, e)}>
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M18 6 6 18M6 6l12 12"/>
                      </svg>
                    </span>
                  </div>
                `;
              })}
              ${this._openImages.map(path => {
                const filename = path.split('/').pop();
                return html`
                  <div
                    class="tab file-tab ${this._activeTab === path ? 'active' : ''}"
                    @click=${() => this._activeTab = path}
                    @auxclick=${(e) => e.button === 1 && this._closeImage(path, e)}
                  >
                    <span class="file-tab-name">${filename}</span>
                    <span class="tab-close" @click=${(e) => this._closeImage(path, e)}>
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M18 6 6 18M6 6l12 12"/>
                      </svg>
                    </span>
                  </div>
                `;
              })}
            </div>
            ${page === 'work' && !this._pane.open ? html`
              ${this._renderShownMenu()}
              ${this._narrow || !this._pages.includes('logs') ? '' : html`
                <button class="icon-btn-bar" aria-label="Open a view beside the agent" title="Open a view beside the agent" @click=${() => this._openPane()}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16v14H4zM13 5v14"/></svg>
                </button>`}` : ''}
            ${page !== 'work' ? html`<button class="icon-btn-bar" aria-label="Hide the agent" title="Hide the agent" @click=${() => this._dockAgent(false)}>${iconClose}</button>` : ''}
          </div>

          <div class="terminal-body" style="display:${this._activeTab === 'agent' ? 'flex' : 'none'};padding:0;overflow:hidden;position:relative"
            @dragover=${e => this._onTermDragOver(e, 'agent')}
            @dragleave=${e => this._onTermDragLeave(e)}
            @drop=${e => this._onTermDrop(e, 'agent')}>
            <div id="xterm-container"></div>
            ${this._renderStart('agent')}
            ${this._renderAttach('agent')}
            ${this._claudeLink ? html`
              <div class="claude-link-toast">
                <span class="claude-link-icon">${iconExternal}</span>
                <div class="claude-link-body">
                  <div class="claude-link-label">Open this link?</div>
                  <a class="claude-link-url" href=${this._claudeLink} target="_blank" rel="noopener noreferrer" title=${this._claudeLink}>${this._claudeLink}</a>
                </div>
                <button class="claude-link-open" @click=${() => this._openClaudeLink()}>Open</button>
                <button class="claude-link-dismiss" @click=${() => this._dismissClaudeLink()} title="Dismiss">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M18 6 6 18M6 6l12 12"/>
                  </svg>
                </button>
              </div>
            ` : ''}
            ${this._renderOsc52Toast('agent')}
          </div>
          <div class="terminal-body" style="display:${this._activeTab === 'shell' ? 'flex' : 'none'};padding:0;overflow:hidden;position:relative"
            @dragover=${e => this._onTermDragOver(e, 'shell')}
            @dragleave=${e => this._onTermDragLeave(e)}
            @drop=${e => this._onTermDrop(e, 'shell')}>
            <div id="xterm-shell-container"></div>
            ${this._renderStart('shell')}
            ${this._renderAttach('shell')}
            ${this._renderOsc52Toast('shell')}
          </div>
          ${this._narrow && this._activeTab === 'changes' ? this._renderSidebar(true) : ''}
          ${this._renderMarkdownToolbar(this._activeTab)}
          ${this._isMarkdownPreview(this._activeTab) ? this._renderMarkdownPreview(this._activeTab) : ''}
          <div id="monaco-container" style="display:${this._isFilePath(this._activeTab) && !this._isMarkdownPreview(this._activeTab) ? 'flex' : 'none'};flex:1;min-height:0"></div>
          <div id="diff-container" style="display:${this._isDiffTab(this._activeTab) ? 'flex' : 'none'};flex:1;min-height:0"></div>
          ${this._isImageTab(this._activeTab) && this._isAudioFile(this._activeTab) ? html`
            <div class="audio-preview">
              <div class="audio-preview-name">${this._activeTab.split('/').pop()}</div>
              <audio
                controls
                preload="metadata"
                src="/api/projects/${this.project.id}/image?path=${encodeURIComponent(this._activeTab)}"
              ></audio>
            </div>
          ` : this._isImageTab(this._activeTab) && this._isVideoFile(this._activeTab) ? html`
            <div class="video-preview">
              <video
                controls
                preload="metadata"
                src="/api/projects/${this.project.id}/image?path=${encodeURIComponent(this._activeTab)}"
              ></video>
            </div>
          ` : this._isImageTab(this._activeTab) ? html`
            <div style="display:flex;flex:1;min-height:0;align-items:center;justify-content:center;padding:16px;overflow:hidden">
              <img
                src="/api/projects/${this.project.id}/image?path=${encodeURIComponent(this._activeTab)}"
                style="max-width:100%;max-height:100%;object-fit:contain;width:100%;height:100%;image-rendering: pixelated"
                alt=${this._activeTab.split('/').pop()}
              >
            </div>
          ` : ''}

          ${this._narrow && page === 'work' && !this._pane.open ? this._renderOffer() : ''}
          ${agentVisible && this._memoryNotice ? html`<loop-memory-notice .projectId=${this.project.id} .notice=${this._memoryNotice} @dismiss=${() => { this._memoryNotice = null; }}></loop-memory-notice>` : ''}
          ${agentVisible ? access(false) : ''}
        </div>

        ${twoColumns ? html`<div class="sidebar-resizer right-resizer" @pointerdown=${this._startRightResize}></div>` : ''}
        ${this._renderSide(right)}
      </div>

      ${this._renderLightbox()}
      ${this._runningFor ? html`<loop-running-dialog resource=${this._runningFor.resource} @close=${e => this._closeRunning(e.detail)}></loop-running-dialog>` : ''}

      ${this._dialog ? html`
        <div class="dialog-overlay" @click=${() => this._dialog = null}>
          <div class="dialog-box" @click=${e => e.stopPropagation()}>
            ${this._renderDialog()}
          </div>
        </div>
      ` : ''}

      ${this._renderContextMenu()}
      ${this._renderChangesContextMenu()}
      ${this._renderPanelMenu()}

      ${this._narrow && page === 'work' && !this._pane.open && this._activeTab !== 'changes' && !this._isFilePath(this._activeTab)
        && this._starts[this._activeTab === 'shell' ? 'shell' : 'agent']?.state === 'ready' ? html`
        ${this._inputOpen ? html`
          <div class="mobile-input-backdrop" @click=${() => this._inputOpen = false}></div>
          <div class="mobile-input-bar">
            <button class="mobile-input-attach" aria-label="Attach files" title="Attach files"
              ?disabled=${!!this._attachAbort} @click=${() => this.shadowRoot.querySelector('.attach-input')?.click()}>${iconPaperclip}</button>
            <input class="attach-input" type="file" multiple hidden @change=${e => this._onAttachPicked(e)}>
            <textarea
              class="mobile-input-textarea"
              placeholder="Send a message…"
              rows="1"
              .value=${this._mobileInput}
              @input=${e => this._mobileInput = e.target.value}
              @keydown=${e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this._sendMobileInput(); } }}
            ></textarea>
            <button
              class="mobile-input-send"
              ?disabled=${!this._mobileInput.trim()}
              @click=${this._sendMobileInput}
            >${iconSend}</button>
          </div>
        ` : html`
          ${this._activeTab === 'shell' ? '' : html`
            <button class="input-fab input-fab-stop" @click=${this._sendEscape}>${iconStop}</button>
          `}
          <button class="input-fab" @click=${() => this._inputOpen = true}>${iconPencil}</button>
        `}
      ` : ''}
      ${agentVisible ? '' : access(true)}
    `;
  }
}

customElements.define('loop-project-screen', LoopProjectScreen);
