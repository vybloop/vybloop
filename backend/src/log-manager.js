import { runtime } from './runtime/index.js';

const MAX_BYTES = 1024 * 1024; // 1MB rolling window

// Strip common ANSI escape sequences
function stripAnsi(str) {
  return str
    .replace(/\x1b\[[0-9;]*[mGKHFABCDEFsu]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

class LogBuffer {
  constructor() {
    this._lines = [];
    this._bytes = 0;
    this._clients = new Set();
  }

  add(raw) {
    const line = stripAnsi(raw);
    if (!line) return;
    const lineBytes = Buffer.byteLength(line + '\n', 'utf8');
    this._lines.push(line);
    this._bytes += lineBytes;
    while (this._bytes > MAX_BYTES && this._lines.length > 1) {
      const removed = this._lines.shift();
      this._bytes -= Buffer.byteLength(removed + '\n', 'utf8');
    }
    for (const res of this._clients) {
      _send(res, 'line', line);
    }
  }

  snapshot() {
    return this._lines.join('\n');
  }

  addClient(res) {
    _send(res, 'snapshot', this.snapshot());
    this._clients.add(res);
    res.on('close', () => this._clients.delete(res));
  }
}

function _send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const buffers = new Map(); // projectId -> LogBuffer
const follows = new Map(); // projectId -> { stop() } from runtime.followStackLogs

function stopFollow(projectId) {
  const existing = follows.get(projectId);
  if (existing) { follows.delete(projectId); existing.stop(); }
}

export function startBuildCapture(projectId) {
  stopFollow(projectId);
  const buf = new LogBuffer();
  buffers.set(projectId, buf);
  return buf;
}

// `since` (an RFC 3339 timestamp) skips output already forwarded to the buffer
// while the stack was still starting.
export function startLogCapture(projectId, repoPath, since = null) {
  stopFollow(projectId);
  // Append to existing buffer (build output may already be there)
  const buf = getOrCreateBuffer(projectId);
  const follow = runtime.followStackLogs(projectId, repoPath, since, {
    onLine: (line) => buf.add(line),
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
