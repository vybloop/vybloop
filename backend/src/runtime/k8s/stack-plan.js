// A project's compose file as the k8s runtime would run it: parse, then
// translate. Shared by stack start-up and the "Show generated manifest" view,
// which also works under the podman runtime as a "will this run on k3s?" check.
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
  });
}
