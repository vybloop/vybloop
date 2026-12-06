// A project's release under k8s: its compose stack, built from a release
// directory (an export of one commit; see ../../releases.js) and run as the
// single-replica Deployment release-<id>, with its own HOST_PORT, named
// volumes and Service. Run/Stop never touches it. Being a Deployment, its pod
// comes back when the node is drained or lost, not only across Loop restarts
// (a bare Pod would just be gone). Older Loop versions ran the bare Pod
// release-<id>; it's replaced on the next deploy.
import { getHostNetwork, getReleasePort, getAppAccess } from '../../data.js';
import { composeModel } from './compose-config.js';
import { translateStack, releasePodName, isTranslateError } from './compose.js';
import { instance, storageMount, storageAffinity, imagePullSecrets, runtimeClass } from './instance.js';
import { checkBindMounts } from './stack-plan.js';
import { capabilities } from './sessions.js';
import { kubectl, getOrNull, listPods, selector } from './kubectl.js';
import { runStackPod, deletePod, deletePodAndService, podPortsOf, podState, setPodAccess, parseLogLine } from './stacks.js';
import { TranslateError } from './compose.js';
import { quotaMessage } from './resources.js';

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
    // A release is meant to keep running: a service with no `restart` key
    // restarts like `restart: always` (in a Deployment, a pod whose
    // containers have all stopped is replaced at once, with no backoff).
    restartDefault: 'Always',
    // Which release the running pod is (releaseState).
    annotations: { 'loop.release': String(n) },
  });
}

// The Deployment running a release's pod. One replica, replaced by Recreate:
// the volumes are on a ReadWriteOnce claim or the node's disk, and two pods
// would share named volumes (and host ports). `stamp` marks this deploy's pod
// (a redeploy of the same spec still replaces the pod). Containers keep their
// own restart policy; the pod must say Always.
export function releaseDeployment(pod, stamp) {
  const podPolicy = pod.spec.restartPolicy;
  const containers = pod.spec.containers.map(c => (c.restartPolicy || podPolicy === 'Always' ? c : { ...c, restartPolicy: podPolicy }));
  if (!containers.some(c => (c.restartPolicy || 'Always') === 'Always')) {
    throw new TranslateError('a release needs a service that keeps running: every service has restart "no" or "on-failure"');
  }
  const labels = pod.metadata.labels;
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: pod.metadata.name, labels },
    spec: {
      replicas: 1,
      strategy: { type: 'Recreate' },
      // Loop keeps its own release history; old ReplicaSets would only pin images.
      revisionHistoryLimit: 0,
      selector: { matchLabels: labels },
      template: {
        metadata: { labels, annotations: { ...pod.metadata.annotations, 'loop.deployed': stamp } },
        spec: { ...pod.spec, restartPolicy: 'Always', containers },
      },
    },
  };
}

const podSelector = (id) => selector({ 'loop.instance': instance.name, 'loop.project': id, 'loop.stack': 'release' });

// The release's current pod: during a rollout the new one, not the one being
// deleted. null when there's none.
async function releasePod(id, stamp) {
  const pods = (await listPods(podSelector(id)))
    .filter(p => !stamp || p.metadata.annotations?.['loop.deployed'] === stamp)
    .sort((a, b) => Boolean(a.metadata.deletionTimestamp) - Boolean(b.metadata.deletionTimestamp)
      || b.metadata.creationTimestamp.localeCompare(a.metadata.creationTimestamp));
  return pods[0] || null;
}

// Apply the Deployment, after removing a bare release Pod an older Loop made.
async function startRelease(id, pod) {
  const stamp = new Date().toISOString();
  const deployment = releaseDeployment(pod, stamp);
  await deletePod(pod.metadata.name);
  await kubectl(['apply', '-f', '-'], { input: JSON.stringify(deployment) });
  // No pod yet: a quota refusal shows only on the Deployment (its ReplicaSet
  // can't create the pod), so look there rather than wait it out.
  return async () => {
    const pod = await releasePod(id, stamp);
    if (pod) return pod;
    const d = await getOrNull('deployment', releasePodName(id));
    const failure = d?.status?.conditions?.find(c => c.type === 'ReplicaFailure' && c.status === 'True');
    const quota = failure && quotaMessage(failure.message);
    if (quota) throw Object.assign(new Error(quota), { quota: true });
    return null;
  };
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
      if (isTranslateError(err)) buf.add(`[loop] (GET /api/projects/${id}/stack-manifest shows how the dev compose file translates)`);
      throw err;
    }
    buf.add(`[loop] Release stack: ${plan.pod.spec.containers.map(c => c.name).join(', ')} (HOST_PORT=${getReleasePort(id)})`);
    // Checked before the build, so a release that can't run fails early.
    try { releaseDeployment(plan.pod, ''); } catch (err) { buf.add(`[loop] ${err.message}`); throw err; }
    await runStackPod({ id, plan, repoPath: dir, entry, buf, access: getAppAccess(id, 'release'),
      start: pod => startRelease(id, pod) });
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
  // Foreground: returns once the pod is gone too (its volumes are free).
  await kubectl(['delete', 'deployment', releasePodName(id), '--ignore-not-found', '--cascade=foreground', '--wait=true'], { timeout: 120_000 });
  await deletePodAndService(releasePodName(id), `${id} release`);
}

// { state, release }: state is 'stopped' | 'starting' | 'running' |
// 'crashing' | 'failed' | 'stopping'; release the number of the release the
// pod runs, or null when there's no pod.
export async function releaseState(id) {
  const pod = await releasePod(id);
  if (!pod) {
    // Between pods (a node drained, a pod replaced): the Deployment is still there.
    const d = await getOrNull('deployment', releasePodName(id));
    if (!d || d.metadata.deletionTimestamp) return { state: d ? 'stopping' : 'stopped', release: null };
    const n = Number(d.spec.template.metadata?.annotations?.['loop.release']);
    return { state: 'starting', release: Number.isInteger(n) ? n : null };
  }
  const n = Number(pod.metadata?.annotations?.['loop.release']);
  return { state: podState(pod), release: Number.isInteger(n) ? n : null };
}

export async function releasePorts(id) {
  return podPortsOf(await releasePod(id), getReleasePort(id));
}

// The last `tail` lines of every container, oldest first: [{ time, service, msg }].
export async function releaseLogs(id, tail = 500) {
  try {
    const pod = await releasePod(id);
    if (!pod) return [];
    const out = await kubectl(['logs', pod.metadata.name, '--all-containers', '--prefix', '--timestamps', `--tail=${tail}`, '--max-log-requests=20']);
    // kubectl prints one container after another.
    return out.split('\n').map(parseLogLine).filter(Boolean)
      .map(l => ({ ...l, time: l.time ?? '' }))
      .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  } catch {
    return [];
  }
}

export function setReleaseAccess(id, access) {
  return setPodAccess(releasePodName(id), access);
}
