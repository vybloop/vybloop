import { runtime } from './runtime/index.js';

const MAX_BYTES = 1024 * 1024; // 1MB rolling window

// Strip common ANSI escape sequences
export function stripAnsi(str) {
  return str
    .replace(/\x1b\[[0-9;]*[mGKHFABCDEFsu]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

// Entries are { time (ISO), service, msg }: service is the container that
// printed the line, '' for build output and Loop's own lines.
class LogBuffer {
  // `keep`: a build log (build-logs.js) that also gets the build's lines.
  constructor(keep = null) {
    this._keep = keep;
    this._lines = [];
    this._bytes = 0;
    this._clients = new Set();
  }

  add(raw, { time = new Date().toISOString(), service = '' } = {}) {
    const msg = stripAnsi(raw);
    if (!msg) return;
    const entry = { time, service, msg };
    this._lines.push(entry);
    this._bytes += size(entry);
    while (this._bytes > MAX_BYTES && this._lines.length > 1) this._bytes -= size(this._lines.shift());
    if (!service) this._keep?.add(msg, time);
    for (const res of this._clients) _send(res, 'line', entry);
  }

  // The build is over: its log is complete.
  endBuild() {
    this._keep?.close();
    this._keep = null;
  }

  snapshot() {
    return this._lines;
  }

  takeClients() {
    const clients = [...this._clients];
    this._clients.clear();
    return clients;
  }

  addClient(res) {
    _send(res, 'snapshot', this.snapshot());
    this._clients.add(res);
    // One close handler per page, however many buffers it moves between.
    if (!homes.has(res)) res.on('close', () => homes.get(res)?._clients.delete(res));
    homes.set(res, this);
  }
}

const size = e => Buffer.byteLength(e.msg, 'utf8') + e.service.length + e.time.length;

function _send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const homes = new WeakMap(); // page's response -> the LogBuffer it follows
const buffers = new Map(); // projectId -> LogBuffer
const follows = new Map(); // projectId -> { stop() } from runtime.followStackLogs

function stopFollow(projectId) {
  const existing = follows.get(projectId);
  if (existing) { follows.delete(projectId); existing.stop(); }
}

export function startBuildCapture(projectId, keep = null) {
  stopFollow(projectId);
  const old = buffers.get(projectId);
  old?.endBuild();
  const buf = new LogBuffer(keep);
  // Pages following the old buffer follow this one.
  for (const res of old?.takeClients() ?? []) buf.addClient(res);
  buffers.set(projectId, buf);
  return buf;
}

// `since` (an RFC 3339 timestamp) skips output already forwarded to the buffer
// while the stack was still starting.
export function startLogCapture(projectId, repoPath, since = null) {
  stopFollow(projectId);
  // Append to existing buffer (build output may already be there)
  const buf = getOrCreateBuffer(projectId);
  buf.endBuild();
  const follow = runtime.followStackLogs(projectId, repoPath, since, {
    onLine: (line, { time, service, msg } = {}) => (service ? buf.add(msg, { time, service }) : buf.add(line)),
    onEnd: (why) => {
      if (follows.get(projectId) !== follow) return;
      follows.delete(projectId);
      buf.add(`[loop] Container log stream ended (${why}) — containers may have stopped`);
    },
  });
  follows.set(projectId, follow);
}

export function stopLogCapture(projectId) {
  stopFollow(projectId);
  // Keep the buffer so users can read logs after stop
}

export function getOrCreateBuffer(projectId) {
  if (!buffers.has(projectId)) buffers.set(projectId, new LogBuffer());
  return buffers.get(projectId);
}
