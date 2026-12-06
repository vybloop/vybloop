// The memory guard (src/sandbox/loop-memory.cjs) and what follows from it:
// the agent's note, the user's notice, and a sandbox killed at its limit.
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { scripts } from '../src/sandbox-client.js';
import { memoryNoteScript } from '../src/agent-hooks.js';
import { createMemoryNotices } from '../src/memory-notices.js';
import { outOfMemory } from '../src/runtime/k8s/sessions.js';

const guard = createRequire(import.meta.url)('../src/sandbox/loop-memory.cjs');
const MiB = 2 ** 20;

function fakeRoot(files) {
  const root = mkdtempSync(join(tmpdir(), 'loop-guard-'));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return root;
}

test('usage: cgroup v2 without file cache, gVisor from meminfo, nothing without a limit', () => {
  const v2 = max => fakeRoot({
    'sys/fs/cgroup/memory.max': `${max}\n`, 'sys/fs/cgroup/memory.current': `${900 * MiB}\n`,
    'sys/fs/cgroup/memory.stat': `anon ${500 * MiB}\nfile ${400 * MiB}\ninactive_file ${250 * MiB}\nactive_file ${100 * MiB}\n`,
  });
  assert.deepEqual(guard.usage(v2(1024 * MiB)), { used: 550 * MiB, limit: 1024 * MiB });
  assert.equal(guard.usage(v2('max')), null);
  const gvisor = limit => fakeRoot({
    'sys/fs/cgroup/memory/memory.limit_in_bytes': `${limit}\n`, 'sys/fs/cgroup/memory/memory.usage_in_bytes': '633593856\n',
    'proc/meminfo': 'MemTotal:        4194304 kB\nMemFree:         3574488 kB\nCached:           523936 kB\nActive(anon):      95868 kB\nInactive(anon):        0 kB\n',
  });
  assert.deepEqual(guard.usage(gvisor(4096 * MiB)), { used: 95868 * 1024, limit: 4096 * MiB });
  assert.equal(guard.usage(gvisor('9223372036854771712')), null);
  assert.equal(guard.usage(fakeRoot({ 'proc/meminfo': '' })), null);
});

// pid, ppid, exe, MiB
const procs = rows => new Map(rows.map(([pid, ppid, exe, mem]) => [pid, { pid, ppid, exe, name: exe.split('/').pop().slice(0, 15), mem: mem * MiB }]));
const BASE = [[1, 0, '/pause', 1], [2, 0, '/opt/loop/versions/1/claude', 700], [3, 2, '/bin/sh', 1], [5, 3, '/bin/sh', 1], [6, 5, '/usr/bin/node', 30]];
const who = { main: 2, self: 6 };

test('choose: the browser as a whole, not its runner, one renderer, or the agent', () => {
  const it = guard.choose(procs([...BASE,
    [20, 2, '/bin/bash', 2], [21, 20, '/usr/bin/node', 250], // the test runner
    [30, 21, '/opt/pw/headless_shell', 60], [31, 30, '/opt/pw/headless_shell', 10],
    [32, 31, '/opt/pw/headless_shell', 600], [33, 31, '/opt/pw/headless_shell', 500], [34, 30, '/opt/pw/headless_shell', 90],
  ]), who);
  assert.equal(it.name, 'headless_shell');
  assert.deepEqual(it.pids.sort(), [30, 31, 32, 33, 34]);
  assert.equal(it.bytes, 1260 * MiB);
});

test('choose: the largest of several commands, orphans included; nothing when only the agent is left', () => {
  const rows = [...BASE, [20, 2, '/bin/bash', 2], [21, 20, '/usr/bin/python3.12', 300], [40, 1, '/usr/bin/node', 900]];
  assert.deepEqual(guard.choose(procs(rows), who).pids, [40]);
  assert.deepEqual(guard.choose(procs(rows.slice(0, -1)), who).pids, [21]);
  assert.equal(guard.choose(procs(BASE), who), null);
  // An agent CLI that runs as a child of its launcher stays too.
  assert.equal(guard.choose(procs([...BASE, [9, 2, '/opt/loop/versions/1/codex', 800]]), who), null);
  // In a shell the main process is the shell itself.
  assert.deepEqual(guard.choose(procs([[1, 0, '/pause', 1], [2, 0, '/bin/bash', 5], [3, 2, '/bin/sh', 1], [6, 3, '/usr/bin/node', 30], [8, 2, '/bin/stress', 900]]), who).pids, [8]);
});

test('the note reaches the agent once, through either hook, and costs nothing without one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-note-'));
  writeFileSync(join(dir, 'loop-api.js'), scripts.API_CLIENT);
  const file = join(dir, 'note');
  const run = event => spawnSync('sh', ['-c', memoryNoteScript().replace('/claudeconfig/loop-api.js', join(dir, 'loop-api.js'))],
    { input: JSON.stringify({ hook_event_name: event }), env: { ...process.env, LOOP_MEMORY_NOTE: file }, encoding: 'utf8' });
  assert.deepEqual([run('PostToolUse').status, run('PostToolUse').stdout], [0, '']);
  const text = guard.note({ name: 'headless_shell', pids: [1, 2], bytes: 1260 * MiB }, { used: 5300 * MiB, limit: 6144 * MiB });
  assert.match(text, /stopped "headless_shell" \(2 processes, about 1\.2 GiB\).*5\.2 GiB of its 6\.0 GiB/);
  writeFileSync(file, text + '\n');
  const r = run('PostToolUseFailure');
  assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: text } });
  assert.equal(existsSync(file), false);
  assert.equal(run('PostToolUse').stdout, '');
});

test('a sandbox killed at its limit is recognized until it\'s replaced, whatever its phase says', () => {
  const pod = (state, extra = {}) => ({
    metadata: { name: 'sbx-agent-x', ...extra }, spec: { containers: [{ name: 'main', resources: { limits: { memory: '6144Mi' } } }] },
    status: { phase: 'Running', containerStatuses: [{ name: 'main', restartCount: 0, state }] },
  });
  const killed = { terminated: { reason: 'OOMKilled', exitCode: 137, finishedAt: '2026-01-01T10:00:00Z' } };
  assert.deepEqual(outOfMemory(pod(killed)), { at: Date.parse('2026-01-01T10:00:00Z'), limit: 6144 * MiB });
  assert.equal(outOfMemory(pod(killed, { deletionTimestamp: 'x' })), null);
  assert.equal(outOfMemory(pod({ terminated: { reason: 'Completed', exitCode: 0 } })), null);
  assert.equal(outOfMemory(pod({ running: {} })), null);
  assert.equal(outOfMemory(null), null);
});

test('notices: the latest per project, counted, the same death once, until dismissed', () => {
  const sent = [];
  const n = createMemoryNotices({ broadcast: (id, event, data) => sent.push([id, event, data.notice?.count ?? null]) });
  n.program('a', { session: 'agent', name: 'chrome', bytes: 1, limit: 2, agentTold: true }, 5);
  n.program('a', { session: 'agent', name: 'chrome', bytes: 1, limit: 2, agentTold: true }, 6);
  assert.equal(n.get('a').count, 2);
  const death = { session: 'agent', limit: 2, at: 7, resumed: true };
  n.sandbox('a', death);
  n.sandbox('a', death);
  assert.deepEqual([n.get('a').kind, n.get('a').count, n.get('b')], ['sandbox', 1, null]);
  n.dismiss('a');
  n.dismiss('a');
  assert.equal(n.get('a'), null);
  assert.deepEqual(sent, [['a', 'memory', 1], ['a', 'memory', 2], ['a', 'memory', 1], ['a', 'memory', null]]);
});
