// The k8s runtime: sandboxes and app stacks as pods in this instance's work
// namespace on a host-level k3s (docs/k3s-migration-plan.md). See ../index.js
// for the interface.
import { getJson } from './kubectl.js';
import { capabilities, setCapabilities, sessionCommand, destroySessions } from './sessions.js';
import { describeSandbox, pruneSandboxImages } from './sandbox.js';
import { agentVersions, installAgents } from './agents.js';
import * as stacks from './stacks.js';
import * as storage from './storage.js';
import { KVM_RESOURCE, GPU_RESOURCE } from './compose.js';

// What the node offers, read once at startup: device-plugin resources say
// whether KVM / GPUs are there. User namespaces and /dev/kvm's mode can't be
// seen through the API, so install.sh passes what it found on the host.
async function init() {
  let alloc = {};
  try {
    const nodes = (await getJson(['get', 'nodes'], { namespace: null })).items;
    alloc = nodes[0]?.status?.allocatable || {};
  } catch (err) {
    console.error('[k8s] could not read the node (capabilities default to none):', err.message);
  }
  const gpuSlots = Number(alloc[GPU_RESOURCE] || 0);
  const caps = {
    kvm: Number(String(alloc[KVM_RESOURCE] || '0').replace(/k$/, '000')) > 0,
    gpu: gpuSlots > 0,
    // Physical GPUs; with time-slicing the node advertises several slots each.
    gpuCount: gpuSlots > 0 ? Number(process.env.LOOP_GPU_COUNT || 1) : 0,
    userns: process.env.LOOP_USERNS !== '0',
    kvmWorldRw: process.env.LOOP_KVM_WORLD_RW === '1',
  };
  setCapabilities(caps);
  console.log(`[k8s] capabilities: ${JSON.stringify(caps)}`);
}

export default {
  name: 'k8s',
  init,
  capabilities,
  sessionCommand,
  destroySessions,
  describeSandbox,
  ...stacks,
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
  installAgents,
};
