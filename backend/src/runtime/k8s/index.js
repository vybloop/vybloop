// The k8s runtime: sandboxes and app stacks as pods in this instance's work
// namespace on a host-level k3s (docs/k3s-migration-plan.md). See ../index.js
// for the interface.
import { getJson } from './kubectl.js';
import { capabilities, setCapabilities, sessionCommand, destroySessions, listSessions, sessionOutOfMemory } from './sessions.js';
import { describeSandbox, pruneSandboxImages } from './sandbox.js';
import { agentVersions, agentInstalls, installAgents } from './agents.js';
import * as stacks from './stacks.js';
import { stackSleep, stackWake, stackAsleep } from './stack-sleep.js';
import { releaseUp, releaseDown, releaseState, releasePorts, releaseLogs, setReleaseAccess } from './releases.js';
import * as storage from './storage.js';
import { KVM_RESOURCE } from './compose.js';
import { instance } from './instance.js';
import { startBuildkitReaper, stopBuildkit, buildkitIdle } from './buildkit.js';
import { setMakeRoom } from './room.js';
import { listRunning } from './running.js';

// What the node offers, read once at startup: the KVM device plugin's resource
// says whether KVM is there. GPUs, user namespaces and /dev/kvm's mode can't be
// seen through the API, so install.sh passes what it found (and tested) on the
// host.
//
// LOOP_HOST_ACCESS=0: nothing on the node is Loop's to use. Loop doesn't read
// the node (so needs no access to nodes), and KVM, GPUs and network_mode: host
// are refused as unavailable.
async function init() {
  const hostAccess = process.env.LOOP_HOST_ACCESS !== '0';
  let alloc = {};
  if (hostAccess) {
    try {
      const nodes = (await getJson(['get', 'nodes'], { namespace: null })).items;
      alloc = nodes[0]?.status?.allocatable || {};
    } catch (err) {
      console.error('[k8s] could not read the node (capabilities default to none):', err.message);
    }
  }
  const gpuCount = hostAccess ? Number(process.env.LOOP_GPU_COUNT || 0) : 0;
  const caps = {
    hostAccess,
    kvm: Number(String(alloc[KVM_RESOURCE] || '0').replace(/k$/, '000')) > 0,
    gpu: gpuCount > 0,
    gpuCount,
    userns: process.env.LOOP_USERNS !== '0',
    kvmWorldRw: hostAccess && process.env.LOOP_KVM_WORLD_RW === '1',
  };
  setCapabilities(caps);
  startBuildkitReaper();
  console.log(`[k8s] capabilities: ${JSON.stringify(caps)}`);
}

export default {
  name: 'k8s',
  init,
  capabilities,
  sessionCommand,
  destroySessions,
  listSessions,
  sessionOutOfMemory,
  listRunning,
  stopBuildkit,
  buildkitIdle,
  setMakeRoom,
  describeSandbox,
  // Through the `loop` Service in Loop's namespace (k8s/instance/loop.yaml),
  // unless LOOP_SANDBOX_API_URL says otherwise.
  sandboxApiUrl(port) {
    return process.env.LOOP_SANDBOX_API_URL
      || `http://loop.${instance.loopNamespace}.svc.cluster.local:${port}/sandbox-api/v1`;
  },
  ...stacks,
  stackSleep,
  stackWake,
  stackAsleep,
  releaseUp,
  releaseDown,
  releaseState,
  releasePorts,
  releaseLogs,
  setReleaseAccess,
  ...storage,
  async pruneStorage({ repoPaths, isLiveProject }) {
    try {
      await pruneSandboxImages(repoPaths);
    } catch (err) {
      console.error('[sandbox] image prune failed:', err.message);
    }
    try {
      await storage.pruneProjectStorage(isLiveProject);
    } catch (err) {
      console.error('[gc] storage prune failed:', err.message);
    }
  },
  agentVersions,
  agentInstalls,
  installAgents,
};
