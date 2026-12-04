// The sandbox side of the sandbox API (sandbox-api.js): two dependency-free
// Node scripts Loop writes into /claudeconfig at startup, so changing them
// needs a Loop restart, not a sandbox image rebuild. They need the sandbox's
// `node` (claude-inner ships it) and the env every session pod gets:
// LOOP_API_URL and LOOP_SANDBOX_TOKEN.
//
//   loop-api.js    a client for the hook scripts, the share tool and the git
//                  credential helper:
//                    loop-api.js event <agent-start|agent-done>   (hook input on stdin)
//                    loop-api.js share <file> <name> [caption]
//                    loop-api.js git-credential get      (git's helper protocol)
//                    loop-api.js workspace-changed [git]
//   loop-watch.js  watches /project from inside the sandbox and reports
//                  changes to Loop (runs next to the session's command, in its container),
//                  through the loop-api.js next to it.
import { writeFileSync } from 'fs';

export const API_CLIENT_PATH = '/claudeconfig/loop-api.js';
export const WATCHER_PATH = '/claudeconfig/loop-watch.js';

const API_CLIENT = `#!/usr/bin/env node
// Written by Loop (sandbox-client.js); talks to Loop's sandbox API.
const fs = require('fs');
const base = (process.env.LOOP_API_URL || '').replace(/\\/+$/, '');
const token = process.env.LOOP_SANDBOX_TOKEN || '';
const [cmd, ...args] = process.argv.slice(2);

async function call(path, { body, headers = {}, query, timeout = 15000 } = {}) {
  if (!base || !token) throw new Error('LOOP_API_URL / LOOP_SANDBOX_TOKEN not set');
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, ...headers },
    body,
    signal: timeout ? AbortSignal.timeout(timeout) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(path + ': HTTP ' + res.status + ' ' + text);
  return text ? JSON.parse(text) : null;
}
// stdin if there is any (a hook's input), giving up after ms milliseconds.
function readStdin(ms) {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise(resolve => {
    let data = '';
    const done = () => { clearTimeout(timer); process.stdin.pause(); resolve(data); };
    const timer = setTimeout(done, ms);
    process.stdin.on('data', d => { data += d; if (data.length > 1e6) done(); });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}
const json = obj => ({ body: JSON.stringify(obj), headers: { 'content-type': 'application/json' } });

async function main() {
  switch (cmd) {
    case 'event': {
      // Claude Code hands hooks a JSON object on stdin; its session_id lets
      // Loop resume the conversation if it stops this sandbox.
      const input = await readStdin(1000);
      let session;
      try { session = JSON.parse(input).session_id; } catch {}
      await call('/events', json({ event: args[0], ...(typeof session === 'string' ? { session } : {}) }));
      return;
    }
    case 'workspace-changed':
      await call('/workspace-changed', json({ git: args[0] === 'git' }));
      return;
    case 'share': {
      const [file, name, caption = ''] = args;
      const blob = await fs.openAsBlob(file);
      await call('/files', {
        body: blob,
        headers: { 'content-type': 'application/octet-stream' },
        query: { name, caption },
        timeout: 0,
      });
      return;
    }
    case 'git-credential': {
      if (args[0] !== 'get') return; // store/erase: nothing to do
      let input = '';
      for await (const chunk of process.stdin) input += chunk;
      const fields = {};
      for (const line of input.split('\\n')) {
        const i = line.indexOf('=');
        if (i > 0) fields[line.slice(0, i)] = line.slice(i + 1).trim();
      }
      const owner = (fields.path || '').split('/')[0] || '';
      const cred = await call('/git-credential', json({ host: fields.host || '', owner }));
      if (cred && cred.username) {
        process.stdout.write('username=' + cred.username + '\\n');
        process.stdout.write('password=' + (cred.password || '') + '\\n');
      }
      return;
    }
    default:
      throw new Error('unknown command: ' + cmd);
  }
}

main().catch(err => {
  // Hooks and git must never fail because Loop is unreachable; the share tool
  // reports the failure itself (it checks the exit code).
  process.stderr.write('loop-api: ' + err.message + '\\n');
  process.exit(cmd === 'share' ? 1 : 0);
});
`;

// Watches the working tree with one non-recursive fs.watch per directory,
// skipping directories that are build output or dependencies (and those a
// top-level .gitignore names plainly), plus the few files under .git that
// record git's state. It only says "something changed": Loop works out what
// with git, so missing the odd ignored path costs nothing. Debounced, so an
// npm install is a handful of reports, not thousands.
const WATCHER = `#!/usr/bin/env node
// Written by Loop (sandbox-client.js); reports workspace changes to Loop.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const root = path.resolve(process.argv[2] || '/project');
const MAX_WATCHES = 20000;
const DEBOUNCE_MS = 500;
const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'target', 'dist',
  'build', '.next', '.nuxt', '.cache', '.turbo', 'coverage', '.gradle', '.tox', '.mypy_cache']);
const GIT_FILES = new Set(['HEAD', 'index', 'ORIG_HEAD', 'MERGE_HEAD', 'packed-refs']);

let ignored = new Set();
function readIgnores() {
  ignored = new Set();
  try {
    for (let line of fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\\n')) {
      line = line.trim().replace(/^\\/+|\\/+$/g, '');
      if (line && !line.startsWith('#') && !line.startsWith('!') && !/[*?[\\]]/.test(line) && !line.includes('/')) {
        ignored.add(line);
      }
    }
  } catch {}
}

const watches = new Map(); // dir -> FSWatcher
let warned = false;
function watchDir(dir) {
  if (watches.has(dir)) return;
  if (watches.size >= MAX_WATCHES) {
    if (!warned) console.error('loop-watch: watch limit reached; some directories are not watched');
    warned = true;
    return;
  }
  let w;
  try {
    w = fs.watch(dir, (type, name) => onEvent(dir, name));
  } catch { return; }
  w.on('error', () => { w.close(); watches.delete(dir); });
  watches.set(dir, w);
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
  for (const e of entries) {
    if (e.isDirectory() && !SKIP.has(e.name) && !ignored.has(e.name)) watchDir(path.join(dir, e.name));
  }
}

let worktree = false, git = false, timer = null;
function onEvent(dir, name) {
  if (!name) { worktree = true; return schedule(); }
  const full = path.join(dir, String(name));
  if (dir === root && name === '.gitignore') readIgnores();
  // A new directory: watch it (and whatever was created inside it already).
  try {
    const base = path.basename(full);
    if (fs.statSync(full).isDirectory() && !SKIP.has(base) && !ignored.has(base)) watchDir(full);
  } catch {
    // Gone: drop the watches on it and below.
    for (const [d, w] of watches) {
      if (d === full || d.startsWith(full + path.sep)) { w.close(); watches.delete(d); }
    }
  }
  worktree = true;
  schedule();
}
function onGit(name) {
  if (name && GIT_FILES.has(String(name))) { git = true; schedule(); }
}
function schedule() {
  clearTimeout(timer);
  timer = setTimeout(report, DEBOUNCE_MS);
}
let inFlight = false;
function report() {
  if (inFlight) return schedule();
  const which = worktree ? [] : ['git'];
  worktree = git = false;
  inFlight = true;
  execFile(process.execPath, [path.join(__dirname, 'loop-api.js'), 'workspace-changed', ...which],
    { timeout: 20000 }, () => { inFlight = false; });
}

function watchGit() {
  const gitDir = path.join(root, '.git');
  try { fs.watch(gitDir, (t, n) => onGit(n)); } catch {}
  try { fs.watch(path.join(gitDir, 'refs'), { recursive: true }, () => { git = true; schedule(); }); } catch {}
}

readIgnores();
watchDir(root);
watchGit();
console.error('loop-watch: watching ' + watches.size + ' directories under ' + root);
`;

export function installSandboxClient() {
  writeFileSync(API_CLIENT_PATH, API_CLIENT, { mode: 0o755 });
  writeFileSync(WATCHER_PATH, WATCHER, { mode: 0o755 });
}

// For tests: the scripts as written.
export const scripts = { API_CLIENT, WATCHER };
