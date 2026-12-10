import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';

// The runtime's modules load, and it has the whole interface documented in
// runtime/index.js.
test('runtime modules load and implement the interface', async () => {
  const { runtime } = await import('../src/runtime/index.js');
  await import('../src/log-manager.js');
  await import('../src/agent-toolchain.js');
  await import('../src/sandbox-image.js');
  for (const fn of [
    'capabilities', 'sessionCommand', 'destroySessions', 'listSessions', 'describeSandbox', 'sandboxApiUrl', 'setStackAccess', 'releaseUp', 'releaseDown', 'releaseState', 'releasePorts', 'releaseLogs', 'setReleaseAccess',
    'prepareStackUp', 'stackUp', 'cancelStackUp', 'stackDown', 'stackPorts', 'stackRunning',
    'logStackState', 'followStackLogs', 'listVolumes', 'removeVolume', 'pruneStorage',
    'agentVersions', 'agentInstalls', 'installAgents',
  ]) {
    assert.equal(typeof runtime[fn], 'function', `runtime.${fn}`);
  }
});

// server.js starts Loop when it's imported, so no test loads it: at least parse
// it, and everything else.
test('every source file parses', () => {
  const src = fileURLToPath(new URL('../src', import.meta.url));
  for (const f of readdirSync(src, { recursive: true }).filter(f => /\.c?js$/.test(f))) {
    const r = spawnSync(process.execPath, ['--check', join(src, f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
});
