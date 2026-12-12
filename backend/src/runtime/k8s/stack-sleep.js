// Putting a dev stack to sleep and waking it (LOOP_STACK_SLEEP). Asleep, the
// stack has no pod but keeps its Service, annotated `loop.app/state: asleep`
// so whatever routes to the app can tell, and the pod to recreate is kept in
// that Service's `loop.app/pod` annotation: the pod as it ran, images by
// digest, so waking doesn't build and runs the same version as before. A Loop
// restart finds it there. Run builds afresh; Stop and deleting the project
// remove the Service, and with it all of this.
import { connect } from 'net';
import { kubectl, getOrNull } from './kubectl.js';
import { stackPodName } from './compose.js';
import { createWithRoom } from './room.js';
import { podState, deletePod } from './stacks.js';
import { outOfCapacity, capacityError, GIVEN_RESOURCES } from './resources.js';

export const STATE = 'loop.app/state';
export const SAVED_POD = 'loop.app/pod';

const refuse = (reason) => Object.assign(new Error(reason), { status: 409, userMessage: reason });

// The pod to create on wake, from the running one: what Loop created, without
// what the cluster filled in (where it ran, its token volume, priority), and
// with the resources Loop gave each container (GIVEN_RESOURCES): a resize
// while it ran (lower CPU limits, say) isn't carried over.
export function wakeManifest(p) {
  const { nodeName, priority, serviceAccount, ...spec } = p.spec;
  const token = new Set((spec.volumes || []).filter(v => /^kube-api-access-/.test(v.name)).map(v => v.name));
  let given = {};
  try { given = JSON.parse(p.metadata.annotations?.[GIVEN_RESOURCES] || '{}'); } catch { /* as it runs */ }
  const unmount = c => ({
    ...c,
    volumeMounts: (c.volumeMounts || []).filter(m => !token.has(m.name)),
    ...(given[c.name] ? { resources: given[c.name] } : {}),
  });
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: p.metadata.name,
      ...(p.metadata.labels ? { labels: p.metadata.labels } : {}),
      ...(p.metadata.annotations ? { annotations: p.metadata.annotations } : {}),
    },
    spec: {
      ...spec,
      ...(spec.volumes ? { volumes: spec.volumes.filter(v => !token.has(v.name)) } : {}),
      containers: spec.containers.map(unmount),
      ...(spec.initContainers ? { initContainers: spec.initContainers.map(unmount) } : {}),
    },
  };
}

export function isAsleep(svc) {
  return svc?.metadata?.annotations?.[STATE] === 'asleep' && !!svc.metadata.annotations[SAVED_POD];
}

async function service(id) {
  return getOrNull('service', stackPodName(id));
}

export async function stackAsleep(id) {
  return isAsleep(await service(id));
}

// How long a project must have been quiet before its dev stack may sleep:
// what the caller asked (`quietMinutes` in the sleep request, it knows how
// long the app has gone unused), else what idle sandboxes are given
// (LOOP_SANDBOX_IDLE_MINUTES), else 30 minutes. null: not a valid request.
export const MAX_QUIET_MINUTES = 7 * 24 * 60;
export function quietMs(requested, idleMinutes) {
  if (requested === undefined || requested === null) return (idleMinutes || 30) * 60_000;
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0 || requested > MAX_QUIET_MINUTES) return null;
  return requested * 60_000;
}

// Throws with .status 409 when it can't: the pod isn't running, or nothing
// could wake it (it publishes no port through a Service).
// minAgeMs: refuse a pod younger than this.
export async function stackSleep(id, { minAgeMs = 0 } = {}) {
  const name = stackPodName(id);
  const [p, svc] = await Promise.all([getOrNull('pod', name), service(id)]);
  if (isAsleep(svc) && !p) return;
  if (podState(p) !== 'running') throw refuse('the app isn\'t running');
  if (!svc) throw refuse('the app publishes no port, so a visit couldn\'t wake it');
  const since = Date.parse(p.status?.startTime || p.metadata.creationTimestamp);
  if (Date.now() - since < minAgeMs) throw refuse('it started recently');
  await kubectl(['annotate', 'service', name, '--overwrite',
    `${STATE}=asleep`, `${SAVED_POD}=${JSON.stringify(wakeManifest(p))}`]);
  try {
    await deletePod(name);
  } catch (err) {
    await clearSleep(id).catch(() => {});
    throw err;
  }
}

// Forget that the stack was asleep (it's running again, or about to be built).
export async function clearSleep(id) {
  const name = stackPodName(id);
  if (!await service(id)) return;
  await kubectl(['annotate', 'service', name, `${STATE}-`, `${SAVED_POD}-`]);
}

function accepts(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

const waking = new Map(); // id -> promise

// Create the saved pod and resolve once its first published port accepts
// connections ({ ready: true }), or once its containers run and the port
// still doesn't after `readyMs` ({ ready: false }). Calls at the same time
// share one start. Throws when the pod can't start.
export function stackWake(id, opts = {}) {
  if (!waking.has(id)) {
    waking.set(id, wake(id, opts).finally(() => waking.delete(id)));
  }
  return waking.get(id);
}

async function wake(id, { readyMs = 60_000, startMs = 5 * 60_000, onCreated = () => {} } = {}) {
  const name = stackPodName(id);
  const svc = await service(id);
  let p = await getOrNull('pod', name);
  if (!p) {
    if (!isAsleep(svc)) throw refuse('the app isn\'t asleep');
    const pod = JSON.parse(svc.metadata.annotations[SAVED_POD]);
    try {
      await createWithRoom(pod, { projectId: id });
    } catch (err) {
      if (!/AlreadyExists/.test(err.stderr || err.message)) throw err;
    }
  }
  onCreated();
  const begun = Date.now();
  let runningAt = 0;
  while (true) {
    p = await getOrNull('pod', name);
    const state = podState(p);
    if (state === 'failed' || state === 'crashing' || state === 'stopped') {
      throw Object.assign(new Error(`the app's pod is ${state}`), { cause: 'app' });
    }
    const stuck = (p?.status?.containerStatuses || []).find(s =>
      /ErrImagePull|ImagePullBackOff|InvalidImageName|CreateContainer/.test(s.state?.waiting?.reason || ''));
    if (stuck) throw Object.assign(new Error(`a container didn't start (${stuck.state.waiting.reason})`), { cause: 'app' });
    if (state === 'running') {
      runningAt ||= Date.now();
      const port = p.spec.containers.flatMap(c => c.ports || []).find(x => (x.protocol || 'TCP') === 'TCP');
      if (!port || !p.status.podIP || await accepts(p.status.podIP, port.containerPort)) break;
      if (Date.now() - runningAt > readyMs) {
        await clearSleep(id);
        return { ready: false };
      }
    } else if (Date.now() - begun > startMs) {
      throw outOfCapacity(p) ? capacityError() : Object.assign(new Error('the app didn\'t start in time'), { cause: 'timeout' });
    }
    await new Promise(r => setTimeout(r, 250));
  }
  await clearSleep(id);
  return { ready: true };
}
