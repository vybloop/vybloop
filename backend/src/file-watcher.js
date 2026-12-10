import chokidar from 'chokidar';
import { basename } from 'node:path';
import { createGitignoreMatcher } from './gitignore.js';
import { getChanges, getFileTree, getHasCompose, getRemoteStatus, clearChangeSummary, getChangeSummary } from './data.js';

const GIT_DIR_RE = /(^|[\/\\])\.git([\/\\]|$)/;
const LOCAL_WATCH = process.env.LOOP_WATCH_WORKSPACE !== '0';
const watchers = new Map();
const runStartTimes = new Map(); // projectId -> start timestamp (ms)
const staleProjects = new Set(); // projects with file changes since run started

class ProjectWatcher {
  constructor(projectId) {
    this.projectId = projectId;
    this.clients = new Set();
    this._debounceTimer = null;
    this._chokidar = null;
    this._git = null;
    this._gitignore = null;
    this._worktreeChanged = false;
    this._hasCompose = getHasCompose(projectId);
    this._lastChanges = null;
    this._lastRemote = null;
  }

  _start() {
    // With LOOP_WATCH_WORKSPACE=0, Loop doesn't watch repos itself and relies on
    // the sandboxes' reports (notifyWorkspaceChanged). For setups where its own
    // watches can't see the sandboxes' writes, e.g. both under gVisor.
    if (!LOCAL_WATCH) return;
    const repoPath = `/data/${this.projectId}/git`;
    this._gitignore = createGitignoreMatcher(repoPath);
    this._watchWorktree(repoPath);

    // The worktree watcher ignores `.git`, so git operations run outside the UI
    // — a commit, merge, rebase or checkout typed in the shell tab — produce no
    // event of their own and the changes list keeps showing work that is already
    // committed. Watch the handful of files that record git's state instead of
    // the whole directory: `.git/objects` churns constantly and would be a lot
    // of watches for no signal. Index/ref writes land via a `.lock` rename, so
    // the lock files themselves are noise.
    const gitPath = `${repoPath}/.git`;
    this._git = chokidar.watch(
      [
        `${gitPath}/HEAD`,
        `${gitPath}/index`,
        `${gitPath}/MERGE_HEAD`,
        `${gitPath}/ORIG_HEAD`,
        `${gitPath}/packed-refs`,
        `${gitPath}/refs`,
      ],
      { ignored: /\.lock$/, ignoreInitial: true, persistent: true },
    );
    this._git.on('all', () => this._schedule());
  }

  // Watch the working tree, minus `.git` and everything the repo's gitignore
  // excludes. The watch exists to notice edits that make a running stack out of
  // date, and ignored paths are build output, dependencies and caches: a Rust
  // `target/` alone can hold hundreds of thousands of entries, and watching it
  // cost an inotify watch per directory, a full crawl whenever a project page
  // opened, and an event storm (each one a git status + file tree rebuild)
  // during every build. chokidar never descends into an ignored directory.
  _watchWorktree(repoPath) {
    const gitignore = this._gitignore;
    const watcher = chokidar.watch(repoPath, {
      ignored: (path, stats) =>
        GIT_DIR_RE.test(path) || gitignore.ignores(path, !!stats?.isDirectory()),
      ignoreInitial: true,
      persistent: true,
    });
    this._chokidar = watcher;
    watcher.on('all', (event, path) => {
      if (watcher !== this._chokidar) return; // closed or replaced
      // New rules can both hide watched paths and expose unwatched ones, so
      // re-read them and rebuild the watch rather than patch it.
      if (basename(path) === '.gitignore') {
        gitignore.invalidate();
        watcher.close();
        this._watchWorktree(repoPath);
      }
      this._worktreeChanged = true;
      this._schedule();
    });
  }

  _stop() {
    clearTimeout(this._debounceTimer);
    this._debounceTimer = null;
    this._worktreeChanged = false;
    this._chokidar?.close();
    this._chokidar = null;
    this._git?.close();
    this._git = null;
  }

  _schedule() {
    clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => this._broadcast(), 300);
  }

  async _broadcast() {
    if (this.clients.size === 0) return;
    // Only an edit to the working tree makes a running stack out of date; a
    // commit or fetch that merely moves `.git` state must not flag it.
    const worktreeChanged = this._worktreeChanged;
    this._worktreeChanged = false;
    const [changes, tree, remote] = await Promise.all([
      getChanges(this.projectId),
      Promise.resolve(getFileTree(this.projectId)),
      getRemoteStatus(this.projectId).catch(() => null),
    ]);

    // A git op touches many paths at once; only tell clients when the answer
    // actually moved, so the changes list doesn't churn under the user.
    const changesJson = JSON.stringify(changes);
    const changesChanged = changesJson !== this._lastChanges;
    this._lastChanges = changesJson;
    const remoteJson = JSON.stringify(remote);
    const remoteChanged = remoteJson !== this._lastRemote;
    this._lastRemote = remoteJson;

    const wasStale = staleProjects.has(this.projectId);
    if (worktreeChanged && runStartTimes.has(this.projectId) && !wasStale) {
      staleProjects.add(this.projectId);
    }
    const nowStale = !wasStale && staleProjects.has(this.projectId);

    const hasCompose = getHasCompose(this.projectId);
    const composeChanged = hasCompose !== this._hasCompose;
    this._hasCompose = hasCompose;

    // Nothing uncommitted (a commit or Undo made anywhere, the terminal
    // included): the Description has nothing left to describe.
    const summaryCleared = Array.isArray(changes) && changes.length === 0 && clearChangeSummary(this.projectId);

    for (const res of this.clients) {
      if (changes !== null && changesChanged) sendEvent(res, 'changes', changes);
      if (summaryCleared) sendEvent(res, 'summary', getChangeSummary(this.projectId));
      if (remoteChanged) sendEvent(res, 'remote-status', remote);
      sendEvent(res, 'files', tree ?? []);
      if (nowStale) sendEvent(res, 'stale', { stale: true });
      if (composeChanged) sendEvent(res, 'compose', { hasCompose });
    }
  }

  addClient(res) {
    this.clients.add(res);
    if (this.clients.size === 1) this._start();
    res.on('close', () => this.removeClient(res));
  }

  removeClient(res) {
    this.clients.delete(res);
    if (this.clients.size === 0) {
      this._stop();
      watchers.delete(this.projectId);
    }
  }
}

// A sandbox reported a change under its /project (sandbox API, from the
// watcher in the session pod). `git` means only git's own state moved (a
// commit, checkout, fetch), which doesn't make a running stack stale. Without
// connected clients there's nothing to refresh: the next page load reads the
// current state anyway.
export function notifyWorkspaceChanged(projectId, { git = false } = {}) {
  const watcher = watchers.get(projectId);
  if (!watcher || watcher.clients.size === 0) return;
  if (!git) watcher._worktreeChanged = true;
  watcher._schedule();
}

function sendEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function getOrCreateWatcher(projectId) {
  if (!watchers.has(projectId)) {
    watchers.set(projectId, new ProjectWatcher(projectId));
  }
  return watchers.get(projectId);
}

// Tear down a project's watcher and close any open SSE connections. Used when
// a project is deleted so chokidar stops watching the now-removed directory.
export function destroyWatcher(projectId) {
  const watcher = watchers.get(projectId);
  if (watcher) {
    watcher._stop();
    for (const res of watcher.clients) {
      try { res.end(); } catch {}
    }
    watcher.clients.clear();
    watchers.delete(projectId);
  }
  runStartTimes.delete(projectId);
  staleProjects.delete(projectId);
}

export function broadcastStatus(projectId, status, detail = null) {
  const watcher = watchers.get(projectId);
  if (!watcher) return;
  for (const res of watcher.clients) {
    sendEvent(res, 'status', detail ? { status, detail } : { status });
  }
}

// Any other named event to a project's SSE clients.
export function broadcastEvent(projectId, event, data) {
  const watcher = watchers.get(projectId);
  if (!watcher) return;
  for (const res of watcher.clients) sendEvent(res, event, data);
}

export function broadcastPorts(projectId, ports) {
  const watcher = watchers.get(projectId);
  if (!watcher) return;
  for (const res of watcher.clients) {
    sendEvent(res, 'ports', ports);
  }
}

export function broadcastAgentDone(projectId) {
  setAgentBusy(projectId, false);
  const watcher = watchers.get(projectId);
  if (!watcher) return;
  for (const res of watcher.clients) {
    sendEvent(res, 'agent-done', {});
  }
}

// Whether each project's agent is mid-turn. Set by the UserPromptSubmit hook
// (agent-start), cleared by the Stop hook (agent-done). Interrupting with Esc
// fires neither, so the agent terminal's output stream is the backstop: a
// working agent redraws its spinner/timer constantly, so a quiet PTY means the
// turn is over.
const AGENT_QUIET_MS = 15000;
const agentBusyTimers = new Map(); // projectId -> quiet-timeout handle

export const anyAgentBusy = () => agentBusyTimers.size > 0;

export function isAgentBusy(projectId) {
  return agentBusyTimers.has(projectId);
}

export function setAgentBusy(projectId, busy) {
  if (busy === isAgentBusy(projectId)) {
    if (busy) noteAgentOutput(projectId);
    return;
  }
  if (busy) {
    agentBusyTimers.set(projectId, null);
    noteAgentOutput(projectId);
  } else {
    clearTimeout(agentBusyTimers.get(projectId));
    agentBusyTimers.delete(projectId);
  }
  const watcher = watchers.get(projectId);
  if (!watcher) return;
  for (const res of watcher.clients) {
    sendEvent(res, 'agent-busy', { busy });
  }
}

// Called on agent PTY output; pushes back the quiet timeout while busy.
export function noteAgentOutput(projectId) {
  if (!agentBusyTimers.has(projectId)) return;
  clearTimeout(agentBusyTimers.get(projectId));
  agentBusyTimers.set(projectId,
    setTimeout(() => setAgentBusy(projectId, false), AGENT_QUIET_MS));
}

export function broadcastSharedFile(projectId, entry) {
  const watcher = watchers.get(projectId);
  if (!watcher) return;
  for (const res of watcher.clients) {
    sendEvent(res, 'shared-file', entry);
  }
}

export function notifyProjectStarted(projectId) {
  runStartTimes.set(projectId, Date.now());
  staleProjects.delete(projectId);
  // Broadcast cleared stale state to any connected clients
  const watcher = watchers.get(projectId);
  if (!watcher) return;
  for (const res of watcher.clients) {
    sendEvent(res, 'stale', { stale: false });
  }
}

export function notifyProjectStopped(projectId) {
  runStartTimes.delete(projectId);
  staleProjects.delete(projectId);
}

export function isProjectStale(projectId) {
  return staleProjects.has(projectId);
}
