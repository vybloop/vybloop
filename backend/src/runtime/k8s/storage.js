// Volumes and cleanup under k8s — Stage 4 (docs/k3s-migration-plan.md).
export async function listVolumes() { return []; }
export async function removeVolume() {
  throw Object.assign(new Error('Volumes under the k8s runtime are not implemented yet.'), { status: 501 });
}
export async function pruneProjectStorage() {}
