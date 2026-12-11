// The BuildKit daemon Loop's builds go to: sandbox images (in the session
// PTY), stack and release images (stacks.js).
//
// By default it's a daemon someone else runs, at LOOP_BUILDKIT_ADDR (install.sh:
// the shared rootless one, through a socket Loop's pod mounts).
//
// LOOP_BUILDKIT=pod: Loop runs its own, on demand. The first build starts a
// pod `buildkitd` in the work namespace (rootless, no process sandbox, so it
// needs no privileges; under a sandboxed runtime such as gVisor that's enough,
// while under runc rootless BuildKit also needs seccomp and AppArmor
// unconfined: LOOP_BUILDKIT_UNCONFINED=1, if the admission policy allows it); Loop reaches it over TCP on the pod network and deletes
// it once no build has run for LOOP_BUILDKIT_IDLE_MINUTES. Its cache lives in
// Loop's storage (/state/buildkit), so it survives the pod, capped by
// BuildKit's GC at LOOP_BUILDKIT_CACHE. The TCP port has no auth: the
// deployment should let only Loop's pod reach it (label loop.kind=buildkit,
// port 1234).
import { readdirSync, readFileSync } from 'fs';
import { createHash } from 'crypto';
import { kubectl, getOrNull } from './kubectl.js';
import { createWithRoom } from './room.js';
import { metrics, outcomeOf } from '../../metrics.js';
import { instance, podStorage, storageAffinity, imagePullSecrets, runtimeClass } from './instance.js';
import { registryUrl } from './registry.js';
import { applyPodResources, parseQuantity, outOfCapacity, capacityError, CAPACITY_WAIT } from './resources.js';

export const POD = 'buildkitd';
const PORT = 1234;
const READY_MS = 300_000;
const CACHE_DIR = '/home/user/.local/share/buildkit';

export function buildkitSettings(env = process.env) {
  return {
    pod: env.LOOP_BUILDKIT === 'pod',
    addr: env.LOOP_BUILDKIT_ADDR || 'unix:///run/buildkit/buildkitd.sock',
    image: env.LOOP_BUILDKIT_IMAGE || 'moby/buildkit:v0.35.2-rootless',
    idleMinutes: Number(env.LOOP_BUILDKIT_IDLE_MINUTES || 10),
    cache: env.LOOP_BUILDKIT_CACHE || '10GB',
    memory: env.LOOP_BUILDKIT_MEMORY || '',
    unconfined: env.LOOP_BUILDKIT_UNCONFINED === '1',
  };
}

const settings = buildkitSettings();

// buildkitd.toml: GC on, and plain HTTP for a registry Loop speaks HTTP to.
export function buildkitConfig({ cache, registryHost, env = process.env }) {
  const lines = ['[worker.oci]', '  gc = true', `  gckeepstorage = ${JSON.stringify(cache)}`];
  if (registryHost && registryUrl(registryHost, { env }).startsWith('http:')) {
    lines.push(`[registry.${JSON.stringify(registryHost)}]`, '  http = true');
  }
  return `${lines.join('\n')}\n`;
}

// The daemon's pod. The spec hash on it tells a pod made from older settings.
export function buildkitPod({ s = settings, env = process.env, mount } = {}) {
  const config = buildkitConfig({ cache: s.cache, registryHost: instance.registry.split('/')[0], env });
  const storage = podStorage([{ path: '/state/buildkit', name: 'buildkit-cache', mountPath: CACHE_DIR, create: true }], mount);
  const pod = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: POD, labels: { 'loop.instance': instance.name, 'loop.kind': 'buildkit' }, annotations: {} },
    spec: {
      restartPolicy: 'Always',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      terminationGracePeriodSeconds: 10,
      ...storageAffinity(),
      ...imagePullSecrets(env),
      ...runtimeClass(env),
      // The cache directory is created root-owned; buildkitd runs as uid 1000.
      initContainers: [{
        name: 'cache-owner',
        image: s.image,
        command: ['sh', '-c', `chown 1000:1000 ${CACHE_DIR}`],
        securityContext: { runAsUser: 0, runAsGroup: 0 },
        volumeMounts: storage.volumeMounts,
      }],
      containers: [{
        name: 'buildkitd',
        image: s.image,
        command: ['sh', '-c', 'printf %s "$BUILDKITD_TOML" > /tmp/buildkitd.toml && exec rootlesskit buildkitd'
          + ' --config=/tmp/buildkitd.toml --oci-worker-no-process-sandbox'
          + ` --addr=tcp://0.0.0.0:${PORT} --addr=unix:///run/user/1000/buildkit/buildkitd.sock`],
        env: [{ name: 'BUILDKITD_TOML', value: config }],
        ports: [{ name: 'buildkit', containerPort: PORT }],
        securityContext: {
          runAsUser: 1000,
          runAsGroup: 1000,
          ...(s.unconfined ? { seccompProfile: { type: 'Unconfined' }, appArmorProfile: { type: 'Unconfined' } } : {}),
        },
        readinessProbe: { exec: { command: ['buildctl', 'debug', 'workers'] }, periodSeconds: 2, failureThreshold: 150 },
        ...(s.memory ? { resources: { requests: { memory: '256Mi' }, limits: { memory: s.memory } } } : {}),
        volumeMounts: storage.volumeMounts,
      }],
      volumes: storage.volumes,
    },
  };
  applyPodResources(pod.spec, 'buildkit');
  pod.metadata.annotations['loop.spec'] = createHash('sha256').update(JSON.stringify(pod.spec)).digest('hex').slice(0, 16);
  return pod;
}

// Whether a build is running: every build is a buildctl process Loop started
// (the session PTYs are Loop's children too).
export function buildsRunning(proc = '/proc') {
  for (const pid of readdirSync(proc)) {
    if (!/^\d+$/.test(pid)) continue;
    let argv;
    try { argv = readFileSync(`${proc}/${pid}/cmdline`, 'utf8').split('\0'); } catch { continue; }
    if ((argv[0] || '').split('/').pop() === 'buildctl' && argv.includes('build')) return true;
  }
  return false;
}

let lastUse = Date.now();
let starting = null;
// Known to be gone (the reaper deleted it or found none), so the reaper
// needn't ask again until a build starts one: an idle Loop runs no kubectl.
let gone = false;

// Someone is about to build, or between two builds: not idle until the
// returned function is called.
const holds = new Set();
export function holdBuildkit() {
  const hold = {};
  holds.add(hold);
  return () => { holds.delete(hold); };
}
export const buildkitIdle = () => !starting && !holds.size && !buildsRunning();

async function deletePod() {
  await kubectl(['delete', 'pod', POD, '--ignore-not-found', '--wait=true'], { timeout: 120_000 });
}

async function ensurePod(opts) {
  const begun = Date.now();
  let cold = false;
  try {
    const addr = await startPod({ ...opts, onStart: () => { cold = true; opts.onStart?.(); } });
    if (cold) metrics.builderStart('ok', (Date.now() - begun) / 1000);
    return addr;
  } catch (err) {
    metrics.builderStart(outcomeOf(err));
    throw err;
  }
}

async function startPod({ onStart, onWait, projectId, say }) {
  const want = buildkitPod();
  let pod = await getOrNull('pod', POD);
  const stale = pod && pod.metadata.annotations?.['loop.spec'] !== want.metadata.annotations['loop.spec'] && !buildsRunning();
  if (pod && (pod.metadata.deletionTimestamp || ['Succeeded', 'Failed'].includes(pod.status?.phase) || stale)) {
    await deletePod();
    pod = null;
  }
  if (!pod) {
    onStart?.();
    try {
      await createWithRoom(want, { projectId, say });
    } catch (err) {
      if (err.quota) throw Object.assign(new Error(`The image builder couldn't start. ${err.message}`), { quota: true, resources: err.resources });
      if (!/AlreadyExists/.test(err.message)) throw err;
    }
  }
  // In slices, to say so when it's waiting for room in the cluster.
  const until = Date.now() + READY_MS;
  let told = false;
  while (true) {
    const ready = await kubectl(['wait', '--for=condition=Ready', `pod/${POD}`, '--timeout=10s'], { timeout: 20_000 }).then(() => true, () => false);
    pod = await getOrNull('pod', POD);
    if (ready) break;
    if (!pod) throw new Error('The image builder stopped while it was starting. Try again.');
    const full = outOfCapacity(pod);
    if (full && !told) { told = true; onWait?.(`${CAPACITY_WAIT} for the image builder...`); }
    if (Date.now() > until) {
      throw full ? capacityError('The image builder couldn\'t start. ') : Object.assign(new Error('The image builder didn\'t start in 5 minutes. Try again.'), { cause: 'timeout' });
    }
  }
  if (!pod?.status?.podIP) throw new Error('BuildKit started, but its pod has no address');
  return `tcp://${pod.status.podIP}:${PORT}`;
}

// The address to give buildctl, starting the daemon first if Loop runs it.
// onStart() is called when a pod is being created (a cold start), onWait(text)
// when the cluster has no room for it yet. projectId, say: for making room
// (room.js).
export async function buildkitAddr(opts = {}) {
  if (!settings.pod) return settings.addr;
  lastUse = Date.now();
  gone = false;
  starting ??= ensurePod(opts).finally(() => { starting = null; });
  const addr = await starting;
  lastUse = Date.now();
  return addr;
}

// If Loop's BuildKit was killed at its memory limit since `since` (ms): {
// limit (bytes, or null) }; else null.
export function builderOutOfMemory(pod, since) {
  const s = pod?.status?.containerStatuses?.find(c => c.name === 'buildkitd');
  const end = [s?.state?.terminated, s?.lastState?.terminated].find(t => t?.reason === 'OOMKilled' && Date.parse(t.finishedAt) >= Math.floor(since / 1000) * 1000);
  return end ? { limit: parseQuantity(pod.spec.containers.find(c => c.name === 'buildkitd')?.resources?.limits?.memory) } : null;
}
// Asked a few times: the pod's status lags the kill.
export async function checkBuilderMemory(since, { tries = 4, waitMs = 1000 } = {}) {
  if (!settings.pod) return null;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise(r => setTimeout(r, waitMs));
    const oom = builderOutOfMemory(await getOrNull('pod', POD).catch(() => null), since);
    if (oom) return oom;
  }
  return null;
}

// Stop it now, for the user. Refused (409) while it's needed.
export async function stopBuildkit() {
  if (!buildkitIdle()) throw Object.assign(new Error('An image is being built. Wait a few minutes and try again.'), { status: 409 });
  await deletePod();
}

// One check of the idle stop. Exported for tests.
export async function reapBuildkit({ now = Date.now(), idleMs = settings.idleMinutes * 60_000, running = buildsRunning } = {}) {
  if (starting) return false;
  if (holds.size || running()) {
    lastUse = now;
    return false;
  }
  if (now - lastUse < idleMs || gone) return false;
  if (!(await getOrNull('pod', POD))) {
    if (!starting) gone = true;
    return false;
  }
  console.log(`[buildkit] stopping the idle BuildKit pod (no build for ${Math.round((now - lastUse) / 60_000)} min)`);
  await deletePod();
  if (!starting) gone = true;
  return true;
}

export function startBuildkitReaper() {
  if (!settings.pod || !(settings.idleMinutes > 0)) return;
  setInterval(() => reapBuildkit().catch(err => console.error('[buildkit] idle check failed:', err.message)), 60_000).unref();
}

// For tests.
export function _setLastUse(t) { lastUse = t; gone = false; }
