// This Loop instance's identity and host paths under the k8s runtime, from the
// environment install.sh puts in Loop's Deployment. One cluster can run several
// instances; everything one creates is named and labelled with LOOP_INSTANCE.
//
// Loop's own pod mounts the data root at /data (as in the Docker setup) and the
// state root at /state; pods it creates mount the same directories by their
// host paths, which is what LOOP_HOST_DATA_ROOT / LOOP_HOST_STATE_ROOT are.
import { basename, join } from 'path';
import { repositoryList } from './registry.js';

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

// Where the directories Loop sees at /data and /state live for the pods it
// creates:
//   - host directories (default): LOOP_HOST_DATA_ROOT and LOOP_HOST_STATE_ROOT;
//   - one PersistentVolumeClaim (LOOP_STORAGE_CLAIM): its data/ and state/
//     directories. Loop's own pod mounts the same claim with those subPaths,
//     so Loop and the pods it creates must share a namespace (a claim can't be
//     mounted from another one), and they all run on the node the volume is
//     attached to (storageAffinity()).
//
// storageMounter(roots)(path, name, { create }) turns a Loop path into
// { volume, subPath }: the pod volume to add (deduplicate by name) and the
// subPath to mount from it, if any. With host directories each path is a
// hostPath volume of its own called `name`; with a claim every path is the
// one volume `storage` and the path becomes the subPath.
export function storageMounter({ claim, hostDataRoot, hostStateRoot }) {
  return (path, name, { create = false } = {}) => {
    const m = /^\/(data|state)(?:\/(.*))?$/.exec(path);
    if (!m || (m[2] || '').split('/').includes('..')) throw new Error(`not a Loop storage path: ${path}`);
    const [, root, rel = ''] = m;
    if (claim) {
      return {
        volume: { name: 'storage', persistentVolumeClaim: { claimName: claim } },
        subPath: rel ? `${root}/${rel}` : root,
      };
    }
    const hostRoot = root === 'data' ? hostDataRoot : hostStateRoot;
    return {
      volume: { name, hostPath: { path: rel ? `${hostRoot}/${rel}` : hostRoot, type: create ? 'DirectoryOrCreate' : 'Directory' } },
      subPath: undefined,
    };
  };
}

export const storageClaim = process.env.LOOP_STORAGE_CLAIM || null;
export const storageMount = storageMounter({
  claim: storageClaim, hostDataRoot: instance.hostDataRoot, hostStateRoot: instance.hostStateRoot,
});

// Volumes and mounts for a list of { path, name, mountPath, readOnly?, create? }.
export function podStorage(entries, mount = storageMount) {
  const volumes = new Map();
  const volumeMounts = entries.map(({ path, name, mountPath, readOnly, create }) => {
    const { volume, subPath } = mount(path, name, { create });
    if (!volumes.has(volume.name)) volumes.set(volume.name, volume);
    return { name: volume.name, mountPath, ...(subPath ? { subPath } : {}), ...(readOnly ? { readOnly: true } : {}) };
  });
  return { volumes: [...volumes.values()], volumeMounts };
}

// With a claim, a pod must run where the volume is attached: next to Loop.
// The repositories Loop has pushed stack images to, for pruning deleted
// projects' images where the registry won't list its catalog.
export const pushedRepos = repositoryList(join(instance.stateRoot, 'registry-repositories.json'));

// LOOP_IMAGE_PULL_SECRET: a docker-registry Secret (in the pods' namespace)
// the kubelet uses to pull images for every pod Loop creates.
export function imagePullSecrets(env = process.env) {
  return env.LOOP_IMAGE_PULL_SECRET ? { imagePullSecrets: [{ name: env.LOOP_IMAGE_PULL_SECRET }] } : {};
}

// LOOP_RUNTIME_CLASS: the RuntimeClass for every pod Loop creates (e.g. a
// sandboxed runtime). A GPU pod keeps the GPU runtime instead.
export function runtimeClass(env = process.env) {
  return env.LOOP_RUNTIME_CLASS ? { runtimeClassName: env.LOOP_RUNTIME_CLASS } : {};
}

export function storageAffinity() {
  if (!storageClaim) return {};
  return {
    affinity: {
      podAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: [{
          labelSelector: { matchLabels: { app: 'loop', 'loop.instance': instance.name } },
          namespaces: [instance.loopNamespace],
          topologyKey: 'kubernetes.io/hostname',
        }],
      },
    },
  };
}

export function volumeRoot(projectId) {
  return `${instance.stateRoot}/volumes/${projectId}`;
}

export const instanceLabel = { 'loop.instance': instance.name };

export function checkoutName(dir) {
  return basename(dir).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'loop';
}
