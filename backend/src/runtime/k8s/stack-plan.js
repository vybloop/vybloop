// A project's compose file as the k8s runtime would run it: parse, then
// translate. Shared by stack start-up and the "Stack manifest" view.
import { realpathSync } from 'fs';
import { relative, isAbsolute } from 'path';
import { composeEnv, getHostNetwork } from '../../data.js';
import { composeModel } from './compose-config.js';
import { translateStack, TranslateError } from './compose.js';
import { instance, storageMount, storageAffinity, imagePullSecrets, runtimeClass } from './instance.js';

export async function stackPlan(projectId, repoPath, caps) {
  const model = await composeModel(repoPath, projectId, composeEnv(projectId));
  checkBindMounts(model, repoPath);
  return translateStack(model, {
    projectId,
    instance: instance.name,
    repoPath,
    repoStoragePath: `/data/${projectId}/git`,
    volumeDir: `/state/volumes/${projectId}`,
    mount: storageMount,
    ...storageAffinity(),
    ...imagePullSecrets(),
    runtimeClass: runtimeClass().runtimeClassName,
    registry: instance.registry,
    caps,
    hostNetwork: getHostNetwork(projectId),
    // LOOP_HOST_PORTS=0: published ports are reached through the stack's
    // Service only (something else routes to it), not bound on the node.
    hostPorts: process.env.LOOP_HOST_PORTS !== '0',
  });
}

// Bind mounts must stay inside the repo once symlinks are resolved. The
// kubelet already refuses a subPath that leaves its volume, but with a storage
// claim the volume is the whole claim, not the repo (see compose.js). A path
// that doesn't exist yet is left to the kubelet, which creates it.
export function checkBindMounts(model, repoPath) {
  let root;
  try { root = realpathSync(repoPath); } catch { return; }
  for (const [service, s] of Object.entries(model.services || {})) {
    for (const v of s.volumes || []) {
      if (v.type !== 'bind') continue;
      let real;
      try { real = realpathSync(v.source); } catch { continue; }
      const rel = relative(root, real);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new TranslateError(`service "${service}": bind mount ${v.source} resolves outside the repository`);
      }
    }
  }
}
