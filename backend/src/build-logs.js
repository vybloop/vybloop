// Build output, kept per build: each deploy's, each dev Run/Restart's, and each
// build of the project's tools (its sandbox image, .loop/; kind `tools`),
// so the Logs page can show a build next to what the app printed and the
// Release page can show any deploy's. Container output isn't kept here (a
// log history service does that, if there is one: log-history.js).
//
// One file per build in /data/<id>/build-logs, outside the repo and every
// sandbox mount: <kind>-<start ms>[-<release n>].log, a line each of
// "<ISO time> <text>". Writes are batched; a read flushes first.
import { mkdirSync, appendFileSync, readFileSync, readdirSync, rmSync, statSync } from 'fs';
import { join } from 'path';

// Overridable for tests, like LOOP_SHARED_FILES_ROOT.
const dirOf = id => (process.env.LOOP_BUILD_LOGS_ROOT ? join(process.env.LOOP_BUILD_LOGS_ROOT, id) : `/data/${id}/build-logs`);
const KEEP = { dev: 20, release: 50, tools: 10 };
const MAX_BYTES = 1024 * 1024; // per build
const FLUSH_MS = 250;
const NAME = /^(dev|release|tools)-(\d+)(?:-(\d+))?\.log$/;

const open = new Set();

// Newest first; what's still pending is written first.
function files(id, kind) {
  for (const log of open) if (log.id === id) log.flush();
  let names;
  try { names = readdirSync(dirOf(id)); } catch { return []; }
  return names.map(name => ({ name, m: name.match(NAME) })).filter(f => f.m && (!kind || f.m[1] === kind))
    .map(({ name, m }) => ({ name, kind: m[1], at: Number(m[2]), n: m[3] ? Number(m[3]) : null }))
    .sort((a, b) => b.at - a.at);
}

// A new build's log: { add(msg, time), close() }. Never throws: a full disk
// must not fail the build.
export function openBuildLog(id, kind, n = null, now = Date.now()) {
  const dir = dirOf(id);
  const path = join(dir, `${kind}-${now}${n === null ? '' : `-${n}`}.log`);
  let pending = '';
  let bytes = 0;
  let timer = null;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    if (!pending) return;
    const text = pending;
    pending = '';
    try { appendFileSync(path, text, { mode: 0o600 }); } catch (err) { console.error(`[build-logs] ${path}:`, err.message); }
  };
  const log = {
    id,
    path,
    flush,
    add(msg, time = new Date().toISOString()) {
      if (bytes > MAX_BYTES) return;
      let line = `${time} ${msg}\n`;
      bytes += Buffer.byteLength(line);
      if (bytes > MAX_BYTES) line = `${time} [loop] This build's log is over 1 MB; the rest isn't kept.\n`;
      pending += line;
      timer ??= setTimeout(flush, FLUSH_MS);
    },
    close() { flush(); open.delete(log); },
  };
  try {
    mkdirSync(dir, { recursive: true });
    for (const f of files(id, kind).slice(KEEP[kind] - 1)) rmSync(join(dir, f.name), { force: true });
  } catch (err) {
    console.error(`[build-logs] ${dir}:`, err.message);
  }
  open.add(log);
  return log;
}

// A line of Loop's about the app after its build (it went to sleep, it woke),
// at the end of the newest log of that kind: where the Logs page and the agent
// (logs, logs --build) find it. A new log if there's none. Never throws.
export function noteBuildLog(id, kind, msg, time = new Date().toISOString()) {
  const [f] = files(id, kind);
  const path = f && join(dirOf(id), f.name);
  const running = path && [...open].find(l => l.path === path);
  if (running) return running.add(msg, time);
  if (!f) {
    const log = openBuildLog(id, kind, null, Date.parse(time) || Date.now());
    log.add(msg, time);
    return log.close();
  }
  try { appendFileSync(path, `${time} ${msg}\n`, { mode: 0o600 }); } catch (err) { console.error(`[build-logs] ${path}:`, err.message); }
}

function read(id, name) {
  let text;
  try { text = readFileSync(join(dirOf(id), name), 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map(l => {
    const i = l.indexOf(' ');
    return { time: l.slice(0, i), msg: l.slice(i + 1) };
  });
}

// Release n's build, oldest first: [{ time, msg }], or null when it isn't kept.
export function releaseBuildLog(id, n) {
  const f = files(id, 'release').find(x => x.n === n);
  return f ? read(id, f.name) : null;
}

// The newest build of a kind, however old: { n (a release's number, else
// null), running (still going), lines: [{ time, msg }] oldest first }, or null
// when none is kept.
export function latestBuildLog(id, kind) {
  const [f] = files(id, kind);
  if (!f) return null;
  const path = join(dirOf(id), f.name);
  return { n: f.n, running: [...open].some(l => l.path === path), lines: read(id, f.name) };
}

export const hasToolsLog = id => files(id, 'tools').length > 0;

// The apps' build lines in [start, end) (ms), newest first, in the log history's shape
// (service '': no container printed them).
export function searchBuildLogs(id, { kind = '', q = '', start, end }) {
  const want = q.toLowerCase();
  const out = [];
  for (const f of files(id, kind)) {
    if (f.at >= end || f.kind === 'tools') continue;
    let mtime;
    try { mtime = statSync(join(dirOf(id), f.name)).mtimeMs; } catch { continue; }
    if (mtime + 1000 < start) continue;
    const lines = read(id, f.name);
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = Date.parse(lines[i].time);
      if (t >= start && t < end && (!want || lines[i].msg.toLowerCase().includes(want))) out.push({ ...lines[i], kind: f.kind, service: '' });
    }
  }
  return out;
}
