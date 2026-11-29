// The podman runtime: rootless podman inside Loop's own (privileged) container.
// See ../index.js for the interface every runtime implements.
import { capabilities, sessionCommand, destroySessions } from './sessions.js';
import { describeSandbox, pruneSandboxImages } from './sandbox.js';
import {
  stackUp, cancelStackUp, prepareStackUp, stackDown, stackPorts, stackRunning, logStackState, followStackLogs,
} from './stacks.js';
import { listVolumes, removeVolume, pruneProjectStorage } from './storage.js';
import { agentVersions, installAgents } from './agents.js';

export default {
  name: 'podman',
  capabilities,
  sessionCommand,
  destroySessions,
  describeSandbox,
  stackUp,
  cancelStackUp,
  prepareStackUp,
  stackDown,
  stackPorts,
  stackRunning,
  logStackState,
  followStackLogs,
  listVolumes,
  removeVolume,
  async pruneStorage({ repoPaths, isLiveProject }) {
    try {
      await pruneSandboxImages(repoPaths);
    } catch (err) {
      console.error('[sandbox] image prune failed:', err.message);
    }
    try {
      await pruneProjectStorage(isLiveProject);
    } catch (err) {
      console.error('[gc] storage prune failed:', err.message);
    }
  },
  agentVersions,
  installAgents,
};
