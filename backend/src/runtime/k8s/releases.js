// A project's release under k8s: its compose stack, built from a release
// directory (an export of one commit; see ../../releases.js) and run as the
// pod release-<id>, with its own HOST_PORT, named volumes and Service. Run/Stop
// never touches it, and it survives Loop restarts like any pod.
import { getHostNetwork, getReleasePort, getAppAccess } from '../../data.js';
import { composeModel } from './compose-config.js';
import { translateStack, releasePodName, isTranslateError } from './compose.js';
import { instance, storageMount, storageAffinity, imagePullSecrets, runtimeClass } from './instance.js';
import { checkBindMounts } from './stack-plan.js';
import { capabilities } from './sessions.js';
import { kubectl, getOrNull } from './kubectl.js';
import { runStackPod, deletePodAndService, podPorts, podState, setPodAccess } from './stacks.js';

const ups = new Map(); // id -> { proc, cancelled }

// dir: the release directory (Loop's view, under /data), holding the commit's
// files and the release .env, which compose reads for interpolation like the
// dev stack's.
export async function releasePlan(id, dir, n) {
  const model = await composeModel(dir, id, { HOST_PORT: String(getReleasePort(id)) });
  // A commit can carry symlinks too.
  checkBindMounts(model, dir);
  return translateStack(model, {
    projectId: id,
    podName: releasePodName(id),
    stack: 'release',
    instance: instance.name,
    repoPath: dir,
    // Kept apart from the dev stack's, so a release never sees what the agent
    // did to the dev data.
    volumeDir: `/state/release-volumes/${id}`,
    mount: storageMount,
    ...storageAffinity(),
    ...imagePullSecrets(),
    runtimeClass: runtimeClass().runtimeClassName,
    registry: instance.registry,
    caps: capabilities(),
    hostNetwork: getHostNetwork(id),
    hostPorts: process.env.LOOP_HOST_PORTS !== '0',
    // Which release the running pod is (releaseState).
    annotations: { 'loop.release': String(n) },
  });
}

// Build and start the release, replacing the running one. The old pod keeps
// serving while the images build; it's replaced only once they're pushed.
export async function releaseUp(id, dir, n, buf) {
  const entry = { proc: null, cancelled: false };
  ups.set(id, entry);
  try {
    let plan;
    try {
      plan = await releasePlan(id, dir, n);
    } catch (err) {
      buf.add(`[loop] ${err.message}`);
      if (isTranslateError(err)) buf.add('[loop] (the Stack manifest view shows how the dev compose file translates)');
      throw err;
    }
    buf.add(`[loop] Release stack: ${plan.pod.spec.containers.map(c => c.name).join(', ')} (HOST_PORT=${getReleasePort(id)})`);
    await runStackPod({ id, plan, repoPath: dir, entry, buf, access: getAppAccess(id, 'release') });
  } finally {
    if (ups.get(id) === entry) ups.delete(id);
  }
}

export function cancelReleaseUp(id) {
  const entry = ups.get(id);
  if (!entry) return;
  entry.cancelled = true;
  if (entry.proc) try { process.kill(-entry.proc.pid, 'SIGTERM'); } catch {}
}

export async function releaseDown(id) {
  cancelReleaseUp(id);
  await deletePodAndService(releasePodName(id), `${id} release`);
}

// { state, release }: state is 'stopped' | 'starting' | 'running' |
// 'crashing' | 'failed' | 'stopping'; release the number of the release the
// pod runs, or null when there's no pod.
export async function releaseState(id) {
  const pod = await getOrNull('pod', releasePodName(id));
  const n = Number(pod?.metadata?.annotations?.['loop.release']);
  return { state: podState(pod), release: Number.isInteger(n) ? n : null };
}

export function releasePorts(id) {
  return podPorts(releasePodName(id), id, getReleasePort(id));
}

// The last `tail` lines of every container, as "<service> | <line>".
export async function releaseLogs(id, tail = 500) {
  try {
    const out = await kubectl(['logs', releasePodName(id), '--all-containers', '--prefix', `--tail=${tail}`, '--max-log-requests=20']);
    return out.split('\n').filter(Boolean).map(l => {
      const m = l.match(/^\[pod\/[^/]+\/([^\]]+)\] (.*)$/);
      return m ? `${m[1]} | ${m[2]}` : l;
    });
  } catch {
    return [];
  }
}

export function setReleaseAccess(id, access) {
  return setPodAccess(releasePodName(id), access);
}
