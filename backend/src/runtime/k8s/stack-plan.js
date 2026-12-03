// A project's compose file as the k8s runtime would run it: parse, then
// translate. Shared by stack start-up and the "Stack manifest" view.
import { composeEnv, getHostNetwork } from '../../data.js';
import { composeModel } from './compose-config.js';
import { translateStack } from './compose.js';
import { instance, hostRepoPath, hostVolumeRoot } from './instance.js';

export async function stackPlan(projectId, repoPath, caps) {
  const model = await composeModel(repoPath, projectId, composeEnv(projectId));
  return translateStack(model, {
    projectId,
    instance: instance.name,
    repoPath,
    hostRepoPath: hostRepoPath(projectId),
    volumeRoot: hostVolumeRoot(projectId),
    registry: instance.registry,
    caps,
    hostNetwork: getHostNetwork(projectId),
    // LOOP_HOST_PORTS=0: published ports are reached through the stack's
    // Service only (something else routes to it), not bound on the node.
    hostPorts: process.env.LOOP_HOST_PORTS !== '0',
  });
}
