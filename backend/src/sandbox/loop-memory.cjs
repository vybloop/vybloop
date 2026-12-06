// Written by Loop (backend/src/sandbox/loop-memory.cjs); keeps a sandbox from
// running out of memory.
//
// At a container's memory limit the kernel kills the whole sandbox, the agent
// and its conversation included: kubelets set memory.oom.group, and under
// gVisor the sandbox is a single process to the kernel. So shortly before the
// limit this stops the program that uses the most instead. The agent stays,
// sees its command fail, and is told why (the note below, which the
// PostToolUse hooks hand it through loop-api.js memory-note).
//
// It runs inside loop-watch.js, so it costs no process of its own. It does
// nothing in a sandbox without a memory limit.
const fs = require('fs');
const path = require('path');

const MiB = 2 ** 20;
const NOTE = '/tmp/loop-memory-note'; // for the agent; taken by its next hook
const LOG = '/tmp/loop-memory.log'; // everything stopped, kept

const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const field = (text, name) => {
  for (const line of (text || '').split('\n')) {
    const [k, v] = line.split(/:?\s+/);
    if (k === name) return Number(v);
  }
  return null;
};

// { used, limit } in bytes, or null without a limit (or a way to tell).
// `used` is what can't be given back: file cache isn't counted, since the
// kernel drops it before it kills anything.
function usage(root = '') {
  const max = read(root + '/sys/fs/cgroup/memory.max'); // cgroup v2
  if (max !== null) {
    const limit = Number(max); // "max": NaN
    const current = Number(read(root + '/sys/fs/cgroup/memory.current') ?? NaN);
    if (!Number.isFinite(limit) || !Number.isFinite(current)) return null;
    const stat = read(root + '/sys/fs/cgroup/memory.stat');
    const cache = (field(stat, 'active_file') ?? 0) + (field(stat, 'inactive_file') ?? 0);
    return { used: Math.max(0, current - cache), limit };
  }
  // gVisor has cgroup v1 files without memory.stat. Its usage_in_bytes counts
  // mapped program files the host doesn't charge to the sandbox, so use the
  // anonymous memory, and tmpfs with it, from /proc/meminfo.
  const dir = root + '/sys/fs/cgroup/memory/';
  const limit = Number(read(dir + 'memory.limit_in_bytes') ?? NaN);
  if (!Number.isFinite(limit) || fs.existsSync(dir + 'memory.stat')) return null;
  const info = read(root + '/proc/meminfo');
  const total = field(info, 'MemTotal'), anon = field(info, 'Active(anon)'), inactive = field(info, 'Inactive(anon)');
  if (total === null || anon === null || limit > total * 1024) return null; // no limit of its own
  return { used: (anon + (inactive ?? 0)) * 1024, limit };
}

// What to keep free: room for what a program can take between two checks,
// and for the runtime's own memory, which isn't visible from in here.
const reserve = limit => Math.min(1024 * MiB, limit * 0.15);

// Every process: pid -> { pid, ppid, name, exe, mem }. `mem` is its anonymous
// memory: the rest is program files, which processes share and the kernel can
// drop (a browser's dozen processes each map the same 200 MiB). Linux has it
// in status; gVisor only in smaps, about 20 ms a process, so that's read from
// the largest down and for `budgetMs` at most.
function processes(root = '', budgetMs = 400) {
  const out = new Map();
  const unsure = [];
  for (const d of fs.readdirSync(root + '/proc')) {
    if (!/^\d+$/.test(d)) continue;
    const status = read(`${root}/proc/${d}/status`);
    if (!status) continue;
    const anon = field(status, 'RssAnon');
    let exe = '';
    try { exe = fs.readlinkSync(`${root}/proc/${d}/exe`); } catch {}
    const name = /^Name:\s*(.*)$/m.exec(status)?.[1] || '?';
    const p = { pid: Number(d), ppid: field(status, 'PPid') ?? 0, name, exe, mem: (anon ?? field(status, 'VmRSS') ?? 0) * 1024 };
    out.set(p.pid, p);
    if (anon === null && p.mem >= 16 * MiB) unsure.push(p);
  }
  const until = Date.now() + budgetMs;
  for (const p of unsure.sort((a, b) => b.mem - a.mem)) {
    if (Date.now() > until) break;
    const smaps = read(`${root}/proc/${p.pid}/smaps`);
    if (!smaps) continue;
    let kb = 0;
    for (const m of smaps.matchAll(/^Anonymous:\s+(\d+)/gm)) kb += Number(m[1]);
    p.mem = kb * 1024;
  }
  return out;
}

// What to stop: the program using the most, with everything it started, as
// { pids, name, bytes }, or null. Never `main` (the agent or the shell), an
// agent CLI (/opt/loop), or `self` and what started it.
//
// The unit is a program, not a process: a browser is a dozen processes, and
// losing one of them helps little and confuses whatever drives it. From each
// command the agent started, go down to the part that has most of the memory
// (a test runner's browser rather than the runner), then back up to the top
// of that program.
function choose(procs, { main, self }) {
  const kept = new Set([1, main]);
  for (const p of procs.values()) if (p.exe.startsWith('/opt/loop/')) kept.add(p.pid);
  for (let p = procs.get(self); p && !(p.pid !== self && kept.has(p.pid)); p = procs.get(p.ppid)) kept.add(p.pid);

  const children = new Map();
  for (const p of procs.values()) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  }
  // A program's processes, stopping at anything kept.
  const tree = p => {
    const out = [], todo = [p], seen = new Set();
    while (todo.length) {
      const q = todo.pop();
      if (kept.has(q.pid) || seen.has(q.pid)) continue;
      seen.add(q.pid);
      out.push(q);
      todo.push(...(children.get(q.pid) || []));
    }
    return out;
  };
  const size = p => tree(p).reduce((n, q) => n + q.mem, 0);

  let best = null;
  for (const top of procs.values()) {
    if (kept.has(top.pid) || (procs.has(top.ppid) && !kept.has(top.ppid))) continue; // not a command's top
    let at = top, bytes = size(top);
    for (;;) {
      const next = (children.get(at.pid) || []).filter(c => !kept.has(c.pid))
        .map(c => ({ c, bytes: size(c) })).sort((a, b) => b.bytes - a.bytes)[0];
      if (!next || next.bytes < bytes * 0.6) break;
      ({ c: at, bytes } = next);
    }
    while (at.pid !== top.pid && at.exe && procs.get(at.ppid)?.exe === at.exe) at = procs.get(at.ppid);
    bytes = size(at);
    if (!best || bytes > best.bytes) best = { at, bytes };
  }
  if (!best) return null;
  const { at, bytes } = best;
  // The name from the file: the kernel's is cut at 15 characters, and some
  // programs rename their main thread.
  const name = (at.exe ? path.basename(at.exe.replace(/ \(deleted\)$/, '')) : at.name) || at.name;
  return { pids: tree(at).map(p => p.pid), name, bytes };
}

const size = n => (n >= 1024 * MiB ? `${(n / (1024 * MiB)).toFixed(1)} GiB` : `${Math.round(n / MiB)} MiB`);

function note({ name, pids, bytes }, { used, limit }, at = new Date()) {
  return `[${at.toISOString().slice(0, 19)}Z] Loop stopped "${name}" (${pids.length} process${pids.length === 1 ? '' : 'es'}, about ${size(bytes)}): `
    + `this sandbox was using ${size(used)} of its ${size(limit)} of memory, and at the limit the whole sandbox is killed, the agent included. `
    + 'It was not a crash or a bug in the program. Running the same thing again will likely end the same way, so use less memory: '
    + 'close what is no longer needed, run fewer things at once (one browser, one page, fewer test workers), or use a smaller configuration.';
}

// Check often enough to act before a fast program reaches the limit, rarely
// while there's plenty of room. report(event): tell Loop.
function start({ main, report = () => {}, log = console.error }) {
  const first = usage();
  if (!first) return log('loop-memory: no memory limit; nothing to guard');
  log(`loop-memory: limit ${size(first.limit)}, acting at ${size(first.limit - reserve(first.limit))}`);
  const tick = () => {
    let wait = 1000;
    try {
      const u = usage();
      if (u && u.used > u.limit / 2) wait = 200;
      if (u && u.used >= u.limit - reserve(u.limit)) {
        const it = choose(processes(), { main, self: process.pid });
        // Stopping something small wouldn't help.
        if (it && it.bytes >= u.limit * 0.05) {
          const text = note(it, u);
          // The note first: the agent's command ends the moment this kills it.
          try { fs.appendFileSync(NOTE, text + '\n'); fs.appendFileSync(LOG, text + '\n'); } catch {}
          for (const pid of it.pids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
          log(text);
          report({ name: it.name, processes: it.pids.length, bytes: it.bytes, used: u.used, limit: u.limit });
          wait = 1500; // for the memory to come back
        }
      }
    } catch (err) {
      log('loop-memory: ' + err.message);
      wait = 5000;
    }
    setTimeout(tick, wait);
  };
  tick();
}

module.exports = { start, usage, processes, choose, note, reserve, NOTE };
