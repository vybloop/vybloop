// This Loop instance's identity and host paths under the k8s runtime, from the
// environment install.sh puts in Loop's Deployment. One cluster can run several
// instances; everything one creates is named and labelled with LOOP_INSTANCE.
//
// Loop's own pod mounts the data root at /data (as in the Docker setup) and the
// state root at /state; pods it creates mount the same directories by their
// host paths, which is what LOOP_HOST_DATA_ROOT / LOOP_HOST_STATE_ROOT are.
import { basename } from 'path';

export const instance = {
  name: process.env.LOOP_INSTANCE || 'loop',
  // Loop's own namespace, where the `loop` Service sandboxes reach it through lives.
  loopNamespace: process.env.LOOP_NAMESPACE || `loop-${process.env.LOOP_INSTANCE || 'loop'}`,
  namespace: process.env.LOOP_WORK_NAMESPACE || `loop-${process.env.LOOP_INSTANCE || 'loop'}-work`,
  hostDataRoot: process.env.LOOP_HOST_DATA_ROOT || '/data',
  hostStateRoot: process.env.LOOP_HOST_STATE_ROOT || '/state',
  stateRoot: process.env.LOOP_STATE_ROOT || '/state',
  registry: `${process.env.LOOP_REGISTRY || '127.0.0.1:5005'}/loop/${process.env.LOOP_INSTANCE || 'loop'}`,
};
// This instance's claude-inner, built and pushed by install.sh / dev.sh.
instance.baseImage = process.env.LOOP_BASE_IMAGE || `${instance.registry}/claude-inner:latest`;

// /data/<id>/git (Loop's view) → the same repo on the host.
export function hostRepoPath(projectId) {
  return `${instance.hostDataRoot}/${projectId}/git`;
}

// Any path under Loop's /data → the same path on the host.
export function hostDataPath(path) {
  if (!path.startsWith('/data/')) throw new Error(`not under /data: ${path}`);
  return `${instance.hostDataRoot}/${path.slice('/data/'.length)}`;
}

// A release's named volumes: kept apart from the dev stack's, so a release
// never sees what the agent did to the dev data.
export function hostReleaseVolumeRoot(projectId) {
  return `${instance.hostStateRoot}/release-volumes/${projectId}`;
}

export function hostVolumeRoot(projectId) {
  return `${instance.hostStateRoot}/volumes/${projectId}`;
}

export function volumeRoot(projectId) {
  return `${instance.stateRoot}/volumes/${projectId}`;
}

export const instanceLabel = { 'loop.instance': instance.name };

export function checkoutName(dir) {
  return basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'loop';
}
