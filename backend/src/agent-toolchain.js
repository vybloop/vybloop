// The agent CLIs (Claude Code, Codex) and the Node they run on live on shared
// storage, not in the `claude-inner` image: a podman volume, or a directory under
// the instance's state root on k8s. Every agent/shell sandbox mounts it read-only
// at /opt/loop, and the image symlinks /usr/local/bin/{claude,codex} into
// /opt/loop/bin.
//
// Updating the CLIs is then just an install into a new versions/<id> directory
// plus a symlink swap (inner-container/install-agents.sh) — no image rebuild, so
// layers stacked on top of the base image (installed tools) stay cached across
// CLI updates. The runtime does the storage-specific parts (agentVersions,
// installAgents); this module only sequences them.
import { runtime } from './runtime/index.js';

let installing = null;
let ensuring = null;

export const agentVersions = () => runtime.agentVersions();

// Install the latest CLIs and make them current. Concurrent callers share one
// install. Resolves to the new versions.
export function updateAgents() {
  installing ??= (async () => {
    console.log('[agents] installing agent CLIs…');
    const versions = await runtime.installAgents();
    console.log(`[agents] installed Claude Code ${versions.claude}, Codex ${versions.codex}`);
    return versions;
  })().finally(() => { installing = null; });
  return installing;
}

// Install the CLIs if there are none (first start, or the storage was removed).
// Called at startup without awaiting; sessions wait on it below.
export function ensureAgents() {
  ensuring = (async () => {
    if (await agentVersions()) return;
    await updateAgents().catch(err => console.error('[agents] install failed:', err.stderr || err.message));
  })();
  return ensuring;
}

// Let the first-time install finish before a sandbox starts, so a session
// started right after boot doesn't find /opt/loop empty. An update doesn't need
// waiting for: the previous install stays current until it completes.
export async function agentsReady() {
  if (ensuring) await ensuring;
}
