// Sandbox images under k8s: `<registry>/sandbox:<hash>` on top of this
// instance's `claude-inner` (built and pushed by install.sh / dev.sh, named by
// LOOP_BASE_IMAGE). Builds run on the cluster's BuildKit through its socket,
// which Loop's pod mounts; see ../../sandbox-image.js for the hash and the
// generated Dockerfile.
import {
  describeSandbox as describe, prepareSandbox as prepare, currentSandboxTags,
} from '../../sandbox-image.js';
import { manifestDigest, listTags, deleteImage } from './registry.js';
import { instance } from './instance.js';

export const BUILDKIT_ADDR = process.env.LOOP_BUILDKIT_ADDR || 'unix:///run/buildkit/buildkitd.sock';

const SANDBOX_REPO = `${instance.registry}/sandbox`;

// The base image is rebuilt only by install.sh/dev.sh, which restart Loop, so
// its digest is fixed for this process.
let baseDigest = null;

export const imageBackend = {
  baseImage: instance.baseImage,
  imageRepo: SANDBOX_REPO,
  async baseImageId() {
    baseDigest ??= await manifestDigest(instance.baseImage);
    if (!baseDigest) throw new Error(`the sandbox base image ${instance.baseImage} is not in the registry; rerun install.sh`);
    return baseDigest;
  },
  async imageExists(tag) {
    return !!(await manifestDigest(tag).catch(() => null));
  },
};

export const describeSandbox = (repoPath) => describe(repoPath, imageBackend);
export const prepareSandbox = (repoPath) => prepare(repoPath, imageBackend);

// Untag sandbox images no project's current `.loop/` resolves to. A running
// sandbox keeps working (its node has the image), but would rebuild on restart.
// The registry's GC frees the layers later.
export async function pruneSandboxImages(repoPaths, inUse = new Set()) {
  const keep = await currentSandboxTags(repoPaths, imageBackend);
  for (const tag of await listTags(SANDBOX_REPO)) {
    const ref = `${SANDBOX_REPO}:${tag}`;
    if (keep.has(ref) || inUse.has(ref)) continue;
    if (await deleteImage(ref).catch(() => false)) console.log(`[sandbox] removed unused image ${ref}`);
  }
}
