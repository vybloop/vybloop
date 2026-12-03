import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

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
    'agentVersions', 'installAgents',
  ]) {
    assert.equal(typeof runtime[fn], 'function', `runtime.${fn}`);
  }
});
