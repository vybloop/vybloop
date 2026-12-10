import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { runtime } from '../src/runtime/index.js';
import { oldestInUse, updateAgentsWhenDue, updateHoursFromEnv, _resetUpdates } from '../src/agent-toolchain.js';

const H = 3600_000;
const T0 = Date.UTC(2026, 11, 1);
const at = (id, hours) => ({ id, since: T0 + hours * H });

test('the install each running sandbox may use is kept, and every newer one', () => {
  const installs = [at('a', 0), at('b', 24), at('c', 48)];
  assert.equal(oldestInUse(installs, []), 'c');
  assert.equal(oldestInUse(installs, [T0 + 50 * H]), 'c');
  assert.equal(oldestInUse(installs, [T0 + 50 * H, T0 + 30 * H]), 'b');
  // Started just after a swap: may still be on the one before.
  assert.equal(oldestInUse(installs, [T0 + 48 * H + 60_000]), 'b');
  // Older than every install there is, or no start time: the oldest.
  assert.equal(oldestInUse(installs, [T0 - H]), 'a');
  assert.equal(oldestInUse(installs, [NaN]), 'a');
  assert.equal(oldestInUse([], [T0]), null);
});

test('LOOP_AGENT_UPDATE_HOURS', () => {
  assert.equal(updateHoursFromEnv(undefined), 24);
  assert.equal(updateHoursFromEnv('0'), 0);
  assert.equal(updateHoursFromEnv('6'), 6);
  assert.throws(() => updateHoursFromEnv('daily'));
});

test('the agents update by themselves once the install is old enough, without restarting anything', async () => {
  const saved = { ...runtime };
  const installed = [];
  let installs, sessions;
  Object.assign(runtime, {
    agentVersions: async () => ({ id: installs.at(-1).id }),
    agentInstalls: async () => installs,
    listSessions: async () => sessions,
    installAgents: async opts => { installed.push(opts); return { id: 'new' }; },
    destroySessions: async () => { throw new Error('nothing is restarted'); },
  });
  try {
    const run = async (now, opts = {}) => { _resetUpdates(); await updateAgentsWhenDue({ now, hours: 24, ...opts }); };
    installs = [at('a', 0), at('b', 24)];
    sessions = [{ startedAt: T0 + 30 * H }];

    await run(T0 + 40 * H);               // b is 16 hours old
    assert.deepEqual(installed, []);
    await run(T0 + 50 * H, { hours: 0 }); // off
    assert.deepEqual(installed, []);
    await run(T0 + 50 * H);
    assert.deepEqual(installed, [{ keepFrom: 'b' }]);

    // At most one look an hour.
    installed.length = 0;
    await updateAgentsWhenDue({ now: T0 + 50 * H, hours: 24 });
    assert.deepEqual(installed, []);

    // A sandbox from a's time keeps a, and while three are in use there's no update.
    sessions = [{ startedAt: T0 + H }];
    await run(T0 + 50 * H);
    assert.deepEqual(installed, [{ keepFrom: 'a' }]);
    installed.length = 0;
    installs = [at('a', 0), at('b', 24), at('c', 25)];
    await run(T0 + 50 * H);
    assert.deepEqual(installed, []);

    // A failed install is logged, not thrown.
    runtime.installAgents = async () => { throw new Error('no network'); };
    sessions = [];
    await run(T0 + 50 * H);
  } finally {
    Object.assign(runtime, saved);
  }
});

// The pruning step of install-agents.sh, alone.
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../src/runtime/k8s/install-agents.sh');
const prune = readFileSync(SCRIPT, 'utf8').match(/^# Remove the installs no sandbox[\s\S]*?^done$/m)[0];

test('the installer removes the installs older than KEEP_FROM, and unfinished ones', () => {
  const run = (dirs, id, keepFrom) => {
    const root = mkdtempSync(join(tmpdir(), 'agents-'));
    for (const d of dirs) {
      mkdirSync(join(root, 'versions', d.replace('-', '')), { recursive: true });
      if (!d.endsWith('-')) writeFileSync(join(root, 'versions', d, 'versions.json'), '{}');
    }
    const r = spawnSync('sh', ['-euc', prune], { encoding: 'utf8', env: { PATH: process.env.PATH, ROOT: root, ID: id, ...(keepFrom ? { KEEP_FROM: keepFrom } : {}) } });
    assert.equal(r.status, 0, r.stderr);
    return readdirSync(join(root, 'versions')).sort();
  };
  const ids = ['20260101000000', '20260102000000', '20260103000000', '20260104000000'];
  assert.deepEqual(run(ids, ids[3]), ids.slice(2));
  assert.deepEqual(run(ids, ids[3], ids[1]), ids.slice(1));
  assert.deepEqual(run([ids[0], ids[1], `${ids[2]}-`, ids[3]], ids[3]), [ids[1], ids[3]]);
  assert.deepEqual(run([ids[3]], ids[3]), [ids[3]]);
});
