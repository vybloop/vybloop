// Agent/shell sandboxes under k8s: each session is a Pod (tty + stdin) in the
// instance's work namespace, and the session's PTY runs `kubectl attach` to it.
// The pod doesn't die with the PTY: it survives browser
// disconnects and Loop restarts, and the next connection reattaches. It ends
// when its main process exits (the user exits the shell) or when Loop deletes it
// (destroySessions: restart, CLI switch, project deletion).
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { kubectl, getOrNull, listPods, deletePods, selector } from './kubectl.js';
import { boundedName } from './compose.js';
import { KVM_RESOURCE, GPU_RUNTIME_CLASS } from './compose.js';
import { instance, podStorage, storageAffinity, imagePullSecrets, runtimeClass } from './instance.js';
import { prepareSandbox } from './sandbox.js';
import { buildkitAddr } from './buildkit.js';
import { applyPodResources, parseQuantity } from './resources.js';
import { CONTEXT_DIR, FRAGMENT, CONFIG } from '../../sandbox-image.js';

// Secret (in the work namespace, written by install.sh) holding the API keys
// agents may use. Referenced, not copied, so keys never appear in pod specs.
const AGENT_ENV_SECRET = 'loop-agent-env';
const SESSION_DIR = '/tmp/loop-sessions';

let caps = { kvm: false, gpu: false, gpuCount: 0, userns: false };
export function setCapabilities(c) { caps = c; }
export function capabilities() { return caps; }

export function sessionPodName(projectId, type) {
  return boundedName(`sbx-${type}`, projectId);
}

const sessionLabels = (projectId, type) => ({
  'loop.instance': instance.name,
  'loop.project': projectId,
  'loop.kind': 'session',
  'loop.session': type,
});

// The Secret holding a session's secretEnv (the sandbox API token), so the
// values never appear in the pod spec. Named after the pod, labelled like it,
// deleted with it (destroySessions).
export function sessionSecretName(projectId, type) {
  return `${sessionPodName(projectId, type)}-env`;
}

export function sessionSecret({ projectId, type, spec }) {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: sessionSecretName(projectId, type), labels: sessionLabels(projectId, type) },
    type: 'Opaque',
    stringData: Object.fromEntries(Object.entries(spec.secretEnv || {}).map(([k, v]) => [k, String(v)])),
  };
}

// The main container's process. It starts the session's companions, then
// becomes the session's own command ("$@"), keeping its pid, its TTY and the
// terminal's foreground. $1 is the watcher's command line (or empty).
//   - The workspace watcher, in this container rather than a sidecar: under
//     some sandboxed runtimes (gVisor) inotify doesn't see writes another
//     container makes to a shared volume. Restarted if it exits (an agent
//     may kill stray node processes); skipped if the image has no node.
//     Its output goes to /tmp/loop-watch.log, not the terminal. The memory
//     guard runs inside it and needs the command's pid (LOOP_MAIN_PID).
//   - Terminal resizes, as SIGWINCH to the terminal's foreground process
//     group: some runtimes (gVisor) change the TTY's size on attach without
//     signalling it, so full-screen programs keep drawing at the old size.
//     Where the kernel already signals, the extra signal changes nothing.
export const MAIN_SCRIPT = `
main=$$
watch=$1; shift
if [ -n "$watch" ] && command -v node >/dev/null 2>&1; then
  ( while kill -0 "$main" 2>/dev/null; do
      LOOP_MAIN_PID=$main sh -c "$watch" >>/tmp/loop-watch.log 2>&1
      sleep 2
    done ) </dev/null >/dev/null 2>&1 &
fi
# The resize relay, in a session of its own (setsid): in the terminal's
# session it would be a background process group once a job takes the
# foreground, and job control then refuses its stty.
relay='
  last=
  while kill -0 "$1" 2>/dev/null; do
    size=$(stty -F "/proc/$1/fd/0" size 2>/dev/null)
    if [ -n "$size" ] && [ "$size" != "$last" ]; then
      if [ -n "$last" ]; then
        # tpgid: the 6th field after the command name and its ") ".
        pg=$(sed "s/.*) //" "/proc/$1/stat" 2>/dev/null | cut -d" " -f6)
        # The kill program, not the builtin: the one in dash takes no process group.
        [ "\${pg:-0}" -gt 0 ] 2>/dev/null && env kill -WINCH -- "-$pg" 2>/dev/null
      fi
      last=$size
    fi
    sleep 0.5
  done'
if command -v setsid >/dev/null 2>&1; then
  setsid sh -c "$relay" loop-resize "$main" </dev/null >/dev/null 2>&1 &
else
  sh -c "$relay" loop-resize "$main" </dev/null >/dev/null 2>&1 &
fi
exec "$@"
`;

const shellQuote = argv => argv.map(a => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');

// The pod for a session spec (agent-cli.js sessionSpec), with `image` as given.
export function sessionPod({ projectId, type, spec, image }) {
  const env = [
    ...Object.entries(spec.env).map(([name, value]) => ({ name, value: String(value) })),
    ...spec.passEnv.map(name => ({
      name, valueFrom: { secretKeyRef: { name: AGENT_ENV_SECRET, key: name, optional: true } },
    })),
    ...Object.keys(spec.secretEnv || {}).map(name => ({
      name, valueFrom: { secretKeyRef: { name: sessionSecretName(projectId, type), key: name } },
    })),
  ];
  const { volumes, volumeMounts: mounts } = podStorage([
    { path: `/data/${projectId}/git`, name: 'project', mountPath: '/project' },
    { path: '/state/claudeconfig', name: 'claudeconfig', mountPath: '/claudeconfig' },
    { path: '/state/agents', name: 'agents', mountPath: '/opt/loop', readOnly: true },
  ]);
  const limits = {};
  if (caps.kvm) limits[KVM_RESOURCE] = 1;
  // Every sandbox sees every GPU, as with Docker's `--gpus all` (see
  // GPU_RUNTIME_CLASS in compose.js); they share them.
  if (caps.gpu) {
    env.push(
      { name: 'NVIDIA_VISIBLE_DEVICES', value: 'all' },
      { name: 'NVIDIA_DRIVER_CAPABILITIES', value: 'all' },
    );
  }
  // A user namespace when the node supports one, unless /dev/kvm can't be
  // opened from one (Ubuntu's default root:kvm 0660), or with a GPU (the
  // NVIDIA runtime's hook isn't known to work in one).
  const userns = caps.userns && (!caps.kvm || caps.kvmWorldRw) && !caps.gpu;
  const pod = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: sessionPodName(projectId, type),
      labels: sessionLabels(projectId, type),
      annotations: { 'loop.image': image },
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      terminationGracePeriodSeconds: 5,
      // The pause process is PID 1 and reaps orphans.
      shareProcessNamespace: true,
      ...(userns ? { hostUsers: false } : {}),
      ...(caps.gpu ? { runtimeClassName: GPU_RUNTIME_CLASS } : runtimeClass()),
      ...storageAffinity(),
      ...imagePullSecrets(),
      containers: [{
        name: 'main',
        image,
        // `$$` doubled: Kubernetes expands $(VAR) in a command and reads $$ as an
        // escaped $, so the script's own $$ would arrive as a bare $.
        command: ['sh', '-c', MAIN_SCRIPT.split('$').join('$$'), 'loop-session',
          spec.watcher ? shellQuote(spec.watcher.argv) : '', ...spec.argv],
        workingDir: '/project',
        tty: true,
        stdin: true,
        env,
        ...(Object.keys(limits).length ? { resources: { limits } } : {}),
        volumeMounts: mounts,
      }],
      volumes,
    },
  };
  applyPodResources(pod.spec, type);
  return pod;
}

// Whether the session's main process has ended. Asked of the container: the
// pod's phase can stay Running for some seconds after it.
const mainEnd = pod => pod?.status?.containerStatuses?.find(c => c.name === 'main')?.state?.terminated;

// If the session's sandbox was killed at its memory limit and hasn't been
// replaced yet: { at (ms), limit (bytes, or null) }; else null.
export function outOfMemory(pod) {
  const end = mainEnd(pod);
  if (end?.reason !== 'OOMKilled' || pod.metadata.deletionTimestamp) return null;
  const limit = pod.spec?.containers?.find(c => c.name === 'main')?.resources?.limits?.memory;
  return { at: Date.parse(end.finishedAt) || Date.now(), limit: parseQuantity(limit) };
}
export async function sessionOutOfMemory(projectId, type) {
  return outOfMemory(await getOrNull('pod', sessionPodName(projectId, type)));
}

// Runs in the session's PTY:
//   $1 warning  $2 tag  $3 dockerfile  $4 context  $5 base image  $6 pod  $7 manifest  $8 namespace
//   $9 BuildKit address
// Build the sandbox image if needed (output streams into the tab), then make
// sure the pod exists and runs, then attach. An existing running pod is reused
// as is: that's the reattach after a disconnect or a Loop restart. A finished
// one is replaced; a terminating one (just restarted) is waited out.
const SESSION_SCRIPT = `
warning=$1 tag=$2 dockerfile=$3 context=$4 img=$5 pod=$6 manifest=$7 ns=$8 buildkit=$9
kubectl() { command kubectl -n "$ns" "$@"; }
info() { printf '\\033[36m%s\\033[0m\\n' "$*"; }
if [ -n "$warning" ]; then
  printf '\\033[33m%s\\033[0m\\n' "$warning"
  sleep 3
fi
phase=$(kubectl get pod "$pod" -o 'jsonpath={.status.phase}{" "}{.metadata.deletionTimestamp}' 2>/dev/null)
# The main process has ended, but the phase doesn't say so yet.
if [ "$phase" = "Running " ] && [ -n "$(kubectl get pod "$pod" -o 'jsonpath={.status.containerStatuses[?(@.name=="main")].state.terminated.finishedAt}' 2>/dev/null)" ]; then
  phase="Failed "
fi
case "$phase" in
  *" "?*)
    info "Waiting for the previous sandbox to stop..."
    kubectl wait --for=delete "pod/$pod" --timeout=120s >/dev/null 2>&1
    phase= ;;
  Succeeded*|Failed*)
    kubectl delete pod "$pod" --wait=true >/dev/null 2>&1
    phase= ;;
esac
phase=\${phase% }
if [ -z "$phase" ]; then
  if [ -n "$tag" ]; then
    exec 9>"$dockerfile.lock"
    if ! flock -n 9; then
      echo 'Waiting for another session building this sandbox image...'
      flock 9
    fi
    # A session that waited on the lock finds the image fully cached: this
    # rebuild costs a cache check and a no-op push.
    info 'Building sandbox image from ${CONTEXT_DIR}/ ...'
    if buildctl --addr "$buildkit" build --progress=plain \\
        --frontend dockerfile.v0 --local context="$context" --local dockerfile="$(dirname "$dockerfile")" \\
        --opt filename="$(basename "$dockerfile")" --opt label:loop.sandbox=1 \\
        --output "type=image,name=$tag,push=true"; then
      img=$tag
    else
      printf '\\033[31mSandbox image build failed - starting on the base image. Fix ${FRAGMENT} or the layers in ${CONFIG}, then restart the sandbox.\\033[0m\\n'
      sleep 5
    fi
    exec 9>&-
  fi
  if ! err=$(sed "s|__LOOP_SANDBOX_IMAGE__|$img|g" "$manifest" | kubectl create -f - 2>&1 >/dev/null); then
    printf '%s\\n' "$err"
    case "$err" in *"exceeded quota"*)
      printf '\\033[33m%s\\033[0m\\n' "Not enough room left in this Loop's resource quota to start the sandbox. Stop something that's running (a stack, a release, another terminal or agent session), then reconnect." ;;
    esac
    exit 1
  fi
fi
if ! kubectl wait --for=condition=Ready "pod/$pod" --timeout=2s >/dev/null 2>&1; then
  info 'Starting sandbox...'
  # In slices, showing the pod's newest warning as it changes (can't be
  # scheduled, can't create the sandbox, can't pull the image), so a pod that
  # won't start says why at once rather than after the timeout.
  waited=0 last=
  until kubectl wait --for=condition=Ready "pod/$pod" --timeout=15s >/dev/null 2>&1; do
    kubectl get pod "$pod" >/dev/null 2>&1 || { echo 'The sandbox pod is gone.'; exit 1; }
    w=$(kubectl get events --field-selector "involvedObject.name=$pod,type=Warning" --sort-by=.lastTimestamp \\
          -o 'jsonpath={.items[-1:].reason}: {.items[-1:].message}' 2>/dev/null | cut -c1-500)
    if [ -n "$w" ] && [ "$w" != ": " ] && [ "$w" != "$last" ]; then
      printf '\\033[33m%s\\033[0m\\n' "$w"
      last=$w
    fi
    waited=$((waited + 15))
    if [ "$waited" -ge 600 ]; then
      kubectl get pod "$pod" -o 'jsonpath={range .status.containerStatuses[*]}{.state.waiting.reason}: {.state.waiting.message}{"\\n"}{end}'
      kubectl get events --field-selector "involvedObject.name=$pod" --sort-by=.lastTimestamp 2>/dev/null | tail -5
      exit 1
    fi
  done
fi
exec kubectl -n "$ns" attach -q -it "$pod" -c main
`;

// The argv for the session's PTY (see SESSION_SCRIPT) and the image the session
// runs on: the running pod's when there is one to reattach to.
export async function sessionCommand({ projectId, type, repoPath, spec, notice = '' }) {
  const name = sessionPodName(projectId, type);
  const existing = await getOrNull('pod', name);
  const running = existing && !existing.metadata.deletionTimestamp && !mainEnd(existing) && ['Pending', 'Running'].includes(existing.status?.phase);
  const sandbox = running ? { image: existing.metadata.annotations?.['loop.image'] } : await prepareSandbox(repoPath);

  // The token Secret must exist before the pod is created. Applying it again
  // for a running pod is a no-op: the token is derived, so it's the same.
  if (Object.keys(spec.secretEnv || {}).length) {
    await kubectl(['apply', '-f', '-'], { input: JSON.stringify(sessionSecret({ projectId, type, spec })) });
  }

  mkdirSync(SESSION_DIR, { recursive: true });
  const manifest = join(SESSION_DIR, `${name}.json`);
  writeFileSync(manifest, JSON.stringify(sessionPod({ projectId, type, spec, image: '__LOOP_SANDBOX_IMAGE__' })));
  let { tag = '', dockerfile = '', context = '' } = sandbox.build || {};
  let warning = [notice, sandbox.warning].filter(Boolean).join('\n');
  let addr = '';
  if (tag) {
    // Starts BuildKit if Loop runs it on demand. If it won't start, the
    // session starts on the base image, as after a failed build.
    try {
      addr = await buildkitAddr();
    } catch (err) {
      console.error('[sandbox] BuildKit did not start:', err.message);
      warning = [warning, `BuildKit did not start (${err.message}), so the sandbox image was not built: starting on the base image. Restart the sandbox to try again.`].filter(Boolean).join('\n');
      tag = '';
    }
  }
  return {
    command: [
      'sh', '-c', SESSION_SCRIPT, 'loop-session',
      warning, tag, dockerfile, context,
      sandbox.build ? instance.baseImage : sandbox.image,
      name, manifest, instance.namespace, addr,
    ],
    image: sandbox.image,
  };
}

// Delete session pods (all of this instance's, a project's, or one type). The
// PTYs attached to them were already destroyed by the caller.
// The session pods that exist: [{ projectId, type }], including ones no PTY
// is attached to (e.g. after a Loop restart).
export async function listSessions() {
  const pods = await listPods(selector({ 'loop.instance': instance.name, 'loop.kind': 'session' }));
  return pods
    .filter(p => !p.metadata.deletionTimestamp)
    .map(p => ({ projectId: p.metadata.labels['loop.project'], type: p.metadata.labels['loop.session'] }));
}

export async function destroySessions({ projectId, type } = {}) {
  const sel = selector({
    'loop.instance': instance.name,
    'loop.kind': 'session',
    ...(projectId ? { 'loop.project': projectId } : {}),
    ...(type ? { 'loop.session': type } : {}),
  });
  await deletePods(sel);
  // Their token Secrets. A session started again gets its Secret re-applied.
  await kubectl(['delete', 'secrets', '-l', sel, '--ignore-not-found', '--wait=false'])
    .catch(err => console.error('[sessions] deleting session secrets failed:', err.message));
}
