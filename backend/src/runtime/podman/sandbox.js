// Sandbox images under podman: `loop-sandbox:<hash>` on top of the local
// `claude-inner` image (see ../../sandbox-image.js for how the hash and the
// generated Dockerfile are made).
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  describeSandbox as describe, prepareSandbox as prepare, currentSandboxTags, CONTEXT_DIR, FRAGMENT, CONFIG,
} from '../../sandbox-image.js';

const execFileAsync = promisify(execFile);

export const BASE_IMAGE = 'claude-inner';

// Stands in for the image name in a session's `podman run` argv until
// sandboxCommand knows which image the session ends up on.
export const IMAGE_PLACEHOLDER = '__LOOP_SANDBOX_IMAGE__';

// The base image only changes when start.sh rebuilds it, i.e. before the backend
// starts — so its id is fixed for this process.
let baseImageId = null;

async function imageExists(tag) {
  try {
    await execFileAsync('podman', ['image', 'exists', tag], { timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}

export const imageBackend = {
  baseImage: BASE_IMAGE,
  imageRepo: 'loop-sandbox',
  async baseImageId() {
    if (!baseImageId) {
      const { stdout } = await execFileAsync('podman', [
        'image', 'inspect', BASE_IMAGE, '--format', '{{.Id}}',
      ], { timeout: 30_000 });
      baseImageId = stdout.trim();
    }
    return baseImageId;
  },
  imageExists,
};

export const describeSandbox = (repoPath) => describe(repoPath, imageBackend);
export const prepareSandbox = (repoPath) => prepare(repoPath, imageBackend);

// Builds (if needed) then execs the session's `podman run`, all inside the PTY:
//   $1 warning  $2 tag  $3 dockerfile  $4 context  $5 base image  $6… run argv
// The agent and shell tabs, or two workstreams with the same .loop/, can start
// the same build at once; flock makes the later ones wait and then find the
// image already there. A failed build falls back to the base image so the agent
// still starts — and can fix the fragment.
const BUILD_SCRIPT = `
warning=$1 tag=$2 dockerfile=$3 context=$4 img=$5
shift 5
if [ -n "$warning" ]; then
  printf '\\033[33m%s\\033[0m\\n' "$warning"
  sleep 3
fi
if [ -n "$tag" ]; then
  exec 9>"$dockerfile.lock"
  if ! flock -n 9; then
    printf 'Waiting for another session building this sandbox image...\\n'
    flock 9
  fi
  if podman image exists "$tag"; then
    img=$tag
  else
    printf '\\033[36mBuilding sandbox image from ${CONTEXT_DIR}/ ...\\033[0m\\n'
    if podman build --pull=never --label loop.sandbox=1 -t "$tag" -f "$dockerfile" "$context"; then
      img=$tag
    else
      printf '\\033[31mSandbox image build failed - starting on the base image. Fix ${FRAGMENT} or the layers in ${CONFIG}, then restart the sandbox.\\033[0m\\n'
      sleep 5
    fi
  fi
  exec 9>&-
fi
for arg; do
  shift
  [ "$arg" = "${IMAGE_PLACEHOLDER}" ] && arg=$img
  set -- "$@" "$arg"
done
exec "$@"
`;

// The argv to spawn for a session, given its `podman run` argv (with
// IMAGE_PLACEHOLDER as the image) and the result of prepareSandbox.
export function sandboxCommand(sandbox, runArgv) {
  if (!sandbox.build && !sandbox.warning) {
    return runArgv.map(a => (a === IMAGE_PLACEHOLDER ? sandbox.image : a));
  }
  const { tag = '', dockerfile = '', context = '' } = sandbox.build || {};
  return [
    'sh', '-c', BUILD_SCRIPT, 'loop-sandbox',
    sandbox.warning || '', tag, dockerfile, context, BASE_IMAGE,
    ...runArgv,
  ];
}

// Remove `loop-sandbox:*` images no project's current `.loop/` resolves to —
// left behind by edited fragments and deleted projects. `podman rmi` without -f
// refuses images a container still uses, so a running sandbox keeps its image.
// Layers shared with a current image stay, so a rebuild after a small edit is
// still mostly cached.
export async function pruneSandboxImages(repoPaths) {
  const keep = await currentSandboxTags(repoPaths, imageBackend);
  const { stdout } = await execFileAsync('podman', [
    'images', '--filter', 'label=loop.sandbox=1', '--format', '{{.Repository}}:{{.Tag}}',
  ], { timeout: 30_000 });
  const stale = stdout.trim().split('\n').filter(Boolean)
    .map(ref => ref.replace(/^localhost\//, ''))
    .filter(tag => tag.startsWith(`${imageBackend.imageRepo}:`) && !keep.has(tag));
  for (const tag of stale) {
    try {
      await execFileAsync('podman', ['rmi', tag], { timeout: 120_000 });
      console.log(`[sandbox] removed unused image ${tag}`);
    } catch {
      // Still in use by a running sandbox — try again next time.
    }
  }
}
