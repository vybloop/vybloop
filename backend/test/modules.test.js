import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Every module the runtime split touched loads, and the podman runtime has the
// whole interface documented in runtime/index.js.
test('runtime modules load and implement the interface', async () => {
  const { runtime } = await import('../src/runtime/index.js');
  await import('../src/log-manager.js');
  await import('../src/agent-toolchain.js');
  await import('../src/sandbox-image.js');
  for (const fn of [
    'capabilities', 'sessionCommand', 'destroySessions', 'describeSandbox',
    'prepareStackUp', 'stackUp', 'cancelStackUp', 'stackDown', 'stackPorts', 'stackRunning',
    'logStackState', 'followStackLogs', 'listVolumes', 'removeVolume', 'pruneStorage',
    'agentVersions', 'installAgents',
  ]) {
    assert.equal(typeof runtime[fn], 'function', `runtime.${fn}`);
  }
});
