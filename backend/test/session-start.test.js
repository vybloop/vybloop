import './setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SESSION_SCRIPT, outputReader, readStart, startFailure, startDetail } from '../src/runtime/k8s/sessions.js';
import { createStartStatus, followStart, drawn, TOOLS_FAILED } from '../src/session-start.js';
import { DirectSession, TerminalSession } from '../src/terminal-session.js';

const dir = mkdtempSync(join(tmpdir(), 'loop-start-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const QUOTA = 'Error from server (Forbidden): pods "p" is forbidden: exceeded quota: tenant, requested: limits.memory=6Gi, used: limits.memory=28Gi, limited: limits.memory=32Gi';

// The real script against a kubectl that plays the cluster: `existing` is the
// pod's phase when it starts, `create` what creating it prints (then fails),
// `attach` the shell code the session runs as.
let n = 0;
function scenario({ build = '', existing = '', create = '', attach = 'sleep 1; echo hello; sleep 5' }) {
  const d = join(dir, String(++n));
  const bin = join(d, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(d, 'attach.sh'), attach);
  writeFileSync(join(d, 'create'), create);
  writeFileSync(join(bin, 'kubectl'), `#!/bin/sh
shift 2
case "$1" in
  get) case "$*" in *phase*) printf '%s' '${existing ? `${existing} ` : ''}' ;; esac ;;
  create) cat >/dev/null; if [ -s ${d}/create ]; then cat ${d}/create >&2; exit 1; fi ;;
  wait) exit 0 ;;
  attach) exec sh ${d}/attach.sh ;;
esac
`, { mode: 0o755 });
  if (build) writeFileSync(join(bin, 'buildctl'), `#!/bin/sh\n${build}\n`, { mode: 0o755 });
  writeFileSync(join(d, 'manifest'), '{}');
  const file = join(d, 'state');
  return {
    command: ['env', `PATH=${bin}:${process.env.PATH}`, 'sh', '-c', SESSION_SCRIPT, 'loop-session', '', build && 'tag', build && join(d, 'Dockerfile'), build && d, 'img', 'p', join(d, 'manifest'), 'ns', '', file],
    start: { read: () => readStart(file), output: outputReader(`${file}.out`), done: () => {}, detail: async () => '', failure: async detail => startFailure(detail),
      again: () => { rmSync(file, { force: true }); writeFileSync(`${file}.again`, ''); } },
    free: () => writeFileSync(join(d, 'create'), ''),
  };
}

async function run(session, start, opts = {}) {
  const seen = [];
  await session.start();
  const status = await followStart({
    start, pollMs: 50, hasContent: () => session.hasContent(), current: () => session.alive,
    onStatus: s => { if (seen.at(-1) !== s.step) seen.push(s.step); }, ...opts,
  });
  await session.destroy();
  return { status, seen };
}

let tmux = true;
try { execFileSync('tmux', ['-V']); } catch { tmux = false; }
const kinds = [
  ['direct', command => new DirectSession({ command, cwd: dir }), false],
  ['tmux', command => new TerminalSession({ sessionKey: `loop-test-${process.pid}-${n}`, command, cwd: dir }), !tmux && 'no tmux'],
];

for (const [name, make, skip] of kinds) {
  test(`${name}: ready once the session itself draws, not before`, { skip }, async () => {
    const s = scenario({ attach: 'sleep 1; echo hello; sleep 5' });
    const t = Date.now();
    const { status, seen } = await run(make(s.command), s.start, { warning: 'w' });
    assert.deepEqual(status, { state: 'ready', warning: 'w', toolsFailed: false, attached: false });
    assert.equal(seen.at(-1), 'open');
    assert.ok(Date.now() - t >= 1000, 'not while the screen was empty');
  });

  test(`${name}: a sandbox that was already running is ready at once`, { skip }, async () => {
    const s = scenario({ existing: 'Running', attach: 'sleep 20' });
    const t = Date.now();
    assert.equal((await run(make(s.command), s.start)).status.state, 'ready');
    assert.ok(Date.now() - t < 5000);
  });

  test(`${name}: the tools' build is kept, and a failed one is told`, { skip }, async () => {
    for (const code of [0, 3]) {
      const s = scenario({ build: `echo 'step é' >&2; sleep 0.3; printf last; exit ${code}` });
      const lines = [];
      let closed = 0;
      const built = [];
      const { status, seen } = await run(make(s.command), s.start, { openLog: () => ({ add: l => lines.push(l), close: () => { closed++; } }), onBuilt: ok => built.push(ok) });
      assert.ok(seen.includes('build'));
      assert.deepEqual(status, { state: 'ready', warning: code ? TOOLS_FAILED : '', toolsFailed: !!code, attached: false });
      assert.deepEqual(built, [!code]);
      assert.deepEqual(lines, ['step é', 'last', code ? `[loop] ${TOOLS_FAILED}` : '[loop] The project tools are built.']);
      assert.equal(closed, 1);
    }
  });

  test(`${name}: no room in the quota`, { skip }, async () => {
    const s = scenario({ create: QUOTA });
    const { status } = await run(make(s.command), s.start);
    assert.equal(status.state, 'failed');
    assert.equal(status.reason, 'quota');
    assert.equal(status.resource, 'limits.memory');
    assert.match(status.message, /28 GiB.*32 GiB.*6 GiB/);
  });
}

test('no room: once there is, the same session goes on; a replaced one does not', async () => {
  const s = scenario({ create: QUOTA });
  const asked = [];
  const { status, seen } = await run(kinds[0][1](s.command), s.start, { makeRoom: async (resources) => { asked.push(resources); s.free(); return true; } });
  assert.equal(status.state, 'ready');
  assert.ok(seen.includes('room'));
  assert.deepEqual(asked, [[{ resource: 'limits.memory', used: 28 * 2 ** 30, limit: 32 * 2 ** 30, needed: 6 * 2 ** 30 }]]);
  // Still refused each time: it gives up.
  const t = scenario({ create: QUOTA });
  let n = 0;
  const end = await run(kinds[0][1](t.command), t.start, { makeRoom: async () => { n++; return true; } });
  assert.equal(end.status.reason, 'quota');
  assert.equal(end.status.resources, undefined);
  assert.equal(n, 2);
});

test('a silent session is ready after a while; a replaced one is dropped', async () => {
  const start = { read: () => ({ step: 'attach', detail: '' }), done() {} };
  const base = { start, hasContent: async () => false, onStatus() {}, pollMs: 5 };
  assert.equal((await followStart({ ...base, current: () => true, quietMs: 30 })).state, 'ready');
  assert.equal(await followStart({ ...base, current: () => false }), null);
});

test('why a sandbox did not start never shows the cluster\'s own words', () => {
  const full = { status: { conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/3 nodes are available: 3 Insufficient cpu.' }] } };
  assert.equal(startFailure('timeout', full).reason, 'capacity');
  assert.equal(startFailure('timeout').reason, 'error');
  assert.deepEqual(['timeout', 'gone', 'create\nx'].map(d => startFailure(d).cause), ['timeout', 'gone', 'error']);
  const other = startFailure('create\nError from server: admission webhook "x" denied');
  assert.equal(other.reason, 'error');
  assert.doesNotMatch(other.message, /webhook|server/);
});

test('what a starting sandbox waits for', () => {
  assert.equal(startDetail({ status: {} }, [{ reason: 'Scheduled' }, { reason: 'Pulling' }]), 'pull');
  assert.equal(startDetail({ status: {} }, [{ reason: 'Pulling' }, { reason: 'Pulled' }]), '');
  assert.equal(startDetail({ status: {} }), '');
});

test('blank terminals: escapes and an echoed ^L are not content', () => {
  assert.equal(drawn('\x1b[2J\x1b[H\x1b[?25l \r\n^L\x1b]0;title\x07'), false);
  assert.equal(drawn('\x1b[1mhi'), true);
});

test('pages get the latest status, but not how an earlier start ended', () => {
  const st = createStartStatus();
  const ws = () => Object.assign(new EventEmitter(), { readyState: 1, got: [], send(m) { this.got.push(JSON.parse(m)); } });
  const a = ws();
  st.set('p:agent', { state: 'starting', step: 'prepare', detail: '' });
  st.join('p:agent', a);
  st.set('p:agent', { state: 'starting', step: 'prepare', detail: '' });
  st.set('p:agent', { state: 'failed', reason: 'error', message: 'm' });
  assert.deepEqual(a.got.map(m => m.state), ['starting', 'failed']);
  const b = ws();
  st.join('p:agent', b);
  assert.deepEqual(b.got, []);
  a.emit('close');
  st.set('p:agent', { state: 'ready', warning: '' });
  assert.equal(a.got.length, 2);
  assert.equal(b.got.length, 1);
});
