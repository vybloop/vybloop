// App stacks under k8s: the compose file, translated (compose.js) into images
// built on the cluster's BuildKit and one Pod per stack, behind the runtime
// interface (runtime/index.js) that server.js's Run, Stop, Restart and Logs use.
import { spawn } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { connect } from 'net';
import { getHostPort, getHostNetwork, getProjects, getAppAccess } from '../../data.js';
import { kubectl, getOrNull, spawnKubectl } from './kubectl.js';
import { fillImages, stackPodName, stackService, accessAnnotations, isTranslateError } from './compose.js';
import { stackPlan } from './stack-plan.js';
import { capabilities } from './sessions.js';
import { buildkitAddr, checkBuilderMemory, holdBuildkit } from './buildkit.js';
import { askForRoom, createWithRoom } from './room.js';
import { outOfCapacity, capacityError, CAPACITY_WAIT } from './resources.js';
import { pushedRepos } from './instance.js';
import { metrics, outcomeOf } from '../../metrics.js';
import { clearSleep } from './stack-sleep.js';

const secs = (ms) => `${Math.round(ms / 1000)}s`;
const HEARTBEAT_MS = 20_000;
const ROOM_MS = 90_000;
const START_TIMEOUT_MS = 15 * 60_000;

// In-flight `up` per project id: the build (or wait) process to kill on cancel.
const ups = new Map(); // id -> { proc, cancelled }
export const stacksStarting = () => ups.size > 0;
export const stackStarting = (id) => ups.has(id);

class Cancelled extends Error {
  constructor() { super('stack start cancelled'); this.cancelled = true; }
}

function lines(chunk, state, onLine) {
  state.pending += chunk.toString();
  let nl;
  while ((nl = state.pending.indexOf('\n')) !== -1) {
    onLine(state.pending.slice(0, nl));
    state.pending = state.pending.slice(nl + 1);
  }
}

// Run a build step, streaming its output into the Logs buffer. Resolves to the
// pushed image digest.
function runBuild(id, entry, addr, args, buf) {
  return new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), 'loop-stack-build-'));
    const meta = join(dir, 'metadata.json');
    const proc = spawn('buildctl', ['--addr', addr, 'build', '--progress=plain', ...args, '--metadata-file', meta], {
      detached: true,
    });
    entry.proc = proc;
    const started = Date.now();
    const state = { pending: '' };
    const seen = { lost: false, disk: false };
    const onLine = (l) => { noteBuildLine(seen, l); buf.add(l); };
    proc.stdout.on('data', c => lines(c, state, onLine));
    proc.stderr.on('data', c => lines(c, state, onLine));
    proc.on('error', reject);
    proc.on('close', async (code, signal) => {
      if (state.pending.trim()) onLine(state.pending);
      entry.proc = null;
      let digest = null;
      try { digest = JSON.parse(readFileSync(meta, 'utf8'))['containerimage.digest']; } catch {}
      rmSync(dir, { recursive: true, force: true });
      if (entry.cancelled) reject(new Cancelled());
      else if (code === 0 && digest) resolve(digest);
      else {
        const oom = seen.lost ? await checkBuilderMemory(started) : null;
        reject(entry.cancelled ? new Cancelled() : buildError({ code, signal, seen, oom }));
      }
    });
  });
}

// What a build's output says about running short: the builder went away or a
// step was killed (perhaps for memory), or the disk is full.
export function noteBuildLine(seen, line) {
  if (/exit code: 137|signal: killed|error reading from server|transport is closing|connection (refused|reset|error)|closing transport|\bEOF\b/.test(line)) seen.lost = true;
  if (/no space left on device/i.test(line)) seen.disk = true;
}

// cause: metrics.js
const because = (cause, message) => Object.assign(new Error(message), { cause });

export function buildError({ code, signal, seen = {}, oom = null }) {
  if (oom) {
    const limit = oom.limit ? ` (its limit is ${Number((oom.limit / 2 ** 30).toFixed(1))} GiB)` : '';
    return because('memory', `The image builder ran out of memory${limit}. Reduce the size of the build process and try again.`);
  }
  if (seen.disk) return because('disk', 'The build ran out of disk space. Delete volumes or projects you don\'t need, then try again.');
  return because('build', signal ? `The build was killed by ${signal}` : `The build failed (exit code ${code}); the output above says why`);
}

function buildArgs(build, repoPath, built) {
  const context = build.context ? join(repoPath, build.context) : repoPath;
  const dockerfile = join(context, build.dockerfile);
  const args = [
    '--frontend', 'dockerfile.v0',
    '--local', `context=${context}`,
    '--local', `dockerfile=${dirname(dockerfile)}`,
    '--opt', `filename=${dockerfile.slice(dirname(dockerfile).length + 1)}`,
    '--output', `type=image,name=${build.ref}:latest,push=true`,
  ];
  for (const [k, v] of Object.entries(build.args)) args.push('--opt', `build-arg:${k}=${v}`);
  if (build.target) args.push('--opt', `target=${build.target}`);
  for (const [name, src] of Object.entries(build.contexts)) {
    if (src.local !== undefined) {
      args.push('--local', `ctx-${name}=${join(repoPath, src.local)}`, '--opt', `context:${name}=local:ctx-${name}`);
    } else if (src.service) {
      args.push('--opt', `context:${name}=docker-image://${built[src.service]}`);
    } else {
      args.push('--opt', `context:${name}=docker-image://${src.image}`);
    }
  }
  return args;
}

// The policy ConfigMap lists the projects allowed host networking (admission
// policy, k8s/instance/policy.yaml). Synced from projects.json before any stack
// that uses it starts.
async function syncHostNetworkPolicy() {
  const ids = (await getProjects()).map(p => p.id).filter(getHostNetwork);
  await kubectl(['patch', 'configmap', 'loop-policy', '--type', 'merge', '-p',
    JSON.stringify({ data: { hostNetworkProjects: ids.join(',') } })]);
}

async function pod(id) {
  return getOrNull('pod', stackPodName(id));
}

export function podState(p) {
  if (!p) return 'stopped';
  if (p.metadata.deletionTimestamp) return 'stopping';
  if (p.status?.phase === 'Failed') return 'failed';
  const statuses = p.status?.containerStatuses || [];
  if (statuses.some(s => s.restartCount > 0 && !s.state?.running)) return 'crashing';
  if (p.status?.phase === 'Running' && statuses.every(s => s.state?.running || s.state?.terminated)) return 'running';
  return 'starting';
}

function containerState(s) {
  if (s.state?.running) return s.ready === false ? 'running (not ready)' : 'running';
  if (s.state?.waiting) return `waiting: ${s.state.waiting.reason}${s.state.waiting.message ? ` (${s.state.waiting.message.slice(0, 160)})` : ''}`;
  if (s.state?.terminated) return `exited (${s.state.terminated.exitCode}${s.state.terminated.reason ? `, ${s.state.terminated.reason}` : ''})`;
  return 'unknown';
}

// One line per container; restarts and
// the last exit code show crash loops a restart policy would otherwise hide.
export function logStackState(id, buf) {
  return logPodState(stackPodName(id), buf);
}

// `pod`: a pod's name, or a function that finds the pod (null: none yet).
export async function logPodState(pod, buf) {
  try {
    const p = typeof pod === 'function' ? await pod() : await getOrNull('pod', pod);
    if (!p) {
      buf.add('[loop]   (no stack pod yet: still building)');
      return;
    }
    buf.add(`[loop]   pod ${p.metadata.name} · ${p.status?.phase || 'Pending'}`);
    const statuses = [...(p.status?.initContainerStatuses || []), ...(p.status?.containerStatuses || [])];
    if (statuses.length === 0) {
      const cond = (p.status?.conditions || []).find(c => c.status === 'False' && c.message);
      if (outOfCapacity(p)) buf.add('[loop]   waiting for a server with room');
      else if (cond) buf.add(`[loop]   ${cond.reason}: ${cond.message}`);
    }
    for (const s of statuses) {
      const last = s.lastState?.terminated;
      const extra = s.restartCount > 0 ? ` · restarted ${s.restartCount}× (last exit code ${last?.exitCode ?? '?'})` : '';
      buf.add(`[loop]   ${s.name} · ${containerState(s)} · ${s.image}${extra}`);
    }
  } catch (e) {
    buf.add(`[loop]   Could not read the stack pod: ${e.message}`);
  }
}

export async function prepareStackUp(id) {
  await deletePod(stackPodName(id)).catch(() => {});
  // Run builds afresh, also for a sleeping stack.
  await clearSleep(id).catch(err => console.error(`[stack] ${id}: clearing sleep failed:`, err.message));
}

// Build every image, create the pod, and wait until its containers have
// started (what `compose up -d` waits for). Throws on failure, with the reason
// in the buffer; resolves to the time logs should be followed from.
export async function stackUp(id, repoPath, buf) {
  const started = Date.now();
  const entry = { proc: null, cancelled: false };
  ups.set(id, entry);
  try {
    let plan;
    try {
      plan = await stackPlan(id, repoPath, capabilities());
    } catch (err) {
      if (isTranslateError(err)) buf.add(`[loop] (GET /api/projects/${id}/stack-manifest shows how the compose file translates)`);
      throw err;
    }
    buf.add(`[loop] Starting stack: ${plan.pod.spec.containers.map(c => c.name).join(', ')} (HOST_PORT=${getHostPort(id)})`);
    return await runStackPod({ id, plan, repoPath, entry, buf, started, access: getAppAccess(id, 'dev') });
  } catch (err) {
    buf.add(err.cancelled ? `[loop] Stack start cancelled after ${secs(Date.now() - started)}` : `[loop] Failed to start: ${err.userMessage ?? err.message}`);
    throw err;
  } finally {
    if (ups.get(id) === entry) ups.delete(id);
  }
}

// The part of starting a stack pod that dev stacks and releases share: build
// the plan's images, replace the pod, publish its Service, and wait for its
// containers. `entry` ({ proc, cancelled }) lets a caller cancel it. The pod
// is created as a bare Pod unless `start` makes it some other way: it gets the
// pod (images filled in) and resolves to a function that finds the new pod.
export async function runStackPod(opts) {
  const kind = opts.start ? 'release' : 'dev';
  const begun = Date.now();
  try {
    const out = await startStackPod(opts);
    metrics.stackStart(kind, 'ok', (Date.now() - begun) / 1000);
    return out;
  } catch (err) {
    metrics.stackStart(kind, outcomeOf(err));
    throw err;
  }
}

async function startStackPod({ id, plan, repoPath, entry, buf, started = Date.now(), access, start = createPod }) {
  for (const w of plan.warnings) buf.add(`[loop] Note: ${w}`);

  const built = {};
  // For making room (make-room.js).
  const say = item => buf.add(`[loop] Making room: stopping ${item.kind === 'buildkit' ? 'the image builder' : `the idle ${item.kind} in ${item.label ?? item.projectId}`}`);
  async function buildAll() {
    const addr = plan.builds.length
      ? await buildkitAddr({ onStart: () => buf.add('[loop] Starting BuildKit...'), onWait: text => buf.add(`[loop] ${text}`), projectId: id, say })
      : null;
    for (const b of plan.builds) {
      if (entry.cancelled) throw new Cancelled();
      buf.add(`[loop] Building ${b.service} (${b.context || '.'}/${b.dockerfile})`);
      try { pushedRepos.add(b.ref); } catch (err) { console.error('[stack] could not record', b.ref, err.message); }
      const digest = await runBuild(id, entry, addr, buildArgs(b, repoPath, built), buf);
      built[b.service] = `${b.ref}@${digest}`;
    }
  }
  const release = plan.builds.length ? holdBuildkit() : () => {};
  try {
    await buildAll();
  } finally {
    release();
  }
  if (entry.cancelled) throw new Cancelled();

  if (plan.pod.spec.hostNetwork) await syncHostNetworkPolicy();
  // Why it failed, a quota refusal included, is the caller's to log.
  const findPod = await start(fillImages(plan.pod, built), {
    projectId: id, say, check: () => { if (entry.cancelled) throw new Cancelled(); },
  });
  const logsSince = new Date().toISOString();
  await publishPod(plan.pod, access, buf);

  // Wait for every container to have started (or the pod to fail), with a
  // heartbeat whenever that takes a while.
  let lastBeat = Date.now();
  let toldFull = false;
  // A release's pod is made by its Deployment, which is refused in our place
  // and tries again by itself, some time after there's room.
  let roomUntil = 0, rooms = 0;
  const orMakeRoom = async (err) => {
    if (!err.quota) throw err;
    if (Date.now() < roomUntil) return null;
    if (++rooms > 2 || !await askForRoom({ resources: err.resources, projectId: id, say })) throw err;
    roomUntil = Date.now() + ROOM_MS;
    return null;
  };
  while (true) {
    if (entry.cancelled) throw new Cancelled();
    const p = await findPod().catch(orMakeRoom);
    const full = outOfCapacity(p);
    if (full && !toldFull) {
      toldFull = true;
      buf.add(`[loop] ${CAPACITY_WAIT}...`);
    }
    const statuses = p?.status?.containerStatuses || [];
    const initFailed = (p?.status?.initContainerStatuses || []).find(s => s.state?.terminated?.exitCode);
    const stuck = [...(p?.status?.initContainerStatuses || []), ...statuses]
      .find(s => /ErrImagePull|ImagePullBackOff|InvalidImageName|CreateContainerConfigError|CreateContainerError|RunContainerError/.test(s.state?.waiting?.reason || ''));
    if (p?.status?.phase === 'Failed' || initFailed || stuck) {
      buf.add(`[loop] The stack failed to start after ${secs(Date.now() - started)}:`);
      await logPodState(findPod, buf);
      throw full ? capacityError() : because('app', 'a container didn\'t start; its state is above');
    }
    if (statuses.length && statuses.every(s => s.state?.running || s.state?.terminated)) break;
    if (Date.now() - started > START_TIMEOUT_MS) {
      await logPodState(findPod, buf);
      throw full ? capacityError() : because('timeout', 'it didn\'t start in time; its state is above');
    }
    if (Date.now() - lastBeat > HEARTBEAT_MS) {
      lastBeat = Date.now();
      buf.add(`[loop] Stack still starting: ${secs(Date.now() - started)} elapsed. State:`);
      await logPodState(findPod, buf);
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  buf.add(`[loop] Stack started in ${secs(Date.now() - started)}. State:`);
  await logPodState(findPod, buf);
  return logsSince;
}

async function createPod(pod, room) {
  await deletePod(pod.metadata.name);
  await createWithRoom(pod, room);
  return () => getOrNull('pod', pod.metadata.name);
}

export function deletePod(name) {
  return kubectl(['delete', 'pod', name, '--ignore-not-found', '--wait=true', '--grace-period=3'], { timeout: 120_000 });
}

export async function deletePodAndService(name, what) {
  await deletePod(name);
  await kubectl(['delete', 'service', name, '--ignore-not-found'])
    .catch(err => console.error(`[stack] ${what}: deleting the Service failed:`, err.message));
}

export async function cancelStackUp(id, buf) {
  const entry = ups.get(id);
  if (!entry) return;
  entry.cancelled = true;
  buf.add('[loop] Cancelling the in-progress stack start');
  if (entry.proc) {
    const exited = new Promise(r => entry.proc.once('close', r));
    try { process.kill(-entry.proc.pid, 'SIGTERM'); } catch {}
    await Promise.race([exited, new Promise(r => setTimeout(r, 5000))]);
  }
}

export async function stackDown(id) {
  await deletePodAndService(stackPodName(id), id);
}

// Create (or update) a stack pod's Service, or remove a stale one when it now
// publishes nothing. Not fatal: with host ports on, the app is reachable
// without it (and an instance whose RBAC predates Services can't create it).
async function publishPod(pod, access, buf) {
  const svc = stackService(pod, { access });
  try {
    if (svc) await kubectl(['apply', '-f', '-'], { input: JSON.stringify(svc) });
    else await kubectl(['delete', 'service', pod.metadata.name, '--ignore-not-found']);
  } catch (err) {
    buf.add(`[loop] Note: could not ${svc ? 'create' : 'remove'} the stack's Service (${err.message.split('\n')[0]})`);
  }
}

// Update who may reach a running stack's app (its Service's annotations).
export async function setPodAccess(name, access) {
  const svc = await getOrNull('service', name);
  if (!svc) return;
  await kubectl(['annotate', 'service', name, '--overwrite',
    ...Object.entries(accessAnnotations(access)).map(([k, v]) => `${k}=${v}`)]);
}

export function setStackAccess(id, access) {
  return setPodAccess(stackPodName(id), access);
}

function isListening(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const sock = connect({ host: '127.0.0.1', port });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

// Published ports once the pod runs. A host-network stack publishes nothing; it
// counts as published when something listens on HOST_PORT (Loop shares the
// host's network).
export function stackPorts(id) {
  return podPorts(stackPodName(id), id);
}

// A stack pod's published ports. `id` is its project (for HOST_PORT under
// host networking).
export async function podPorts(name, id, hostPort = getHostPort(id)) {
  return podPortsOf(await getOrNull('pod', name), hostPort);
}

export async function podPortsOf(p, hostPort) {
  if (!p || p.status?.phase !== 'Running') return [];
  if (p.spec.hostNetwork) {
    return hostPort && await isListening(hostPort) ? [{ containerPort: hostPort, protocol: 'tcp', hostPort }] : [];
  }
  return p.spec.containers.flatMap(c => (c.ports || [])
    .map(port => ({
      containerPort: port.containerPort,
      protocol: (port.protocol || 'TCP').toLowerCase(),
      ...(port.hostPort ? { hostPort: port.hostPort } : {}),
    })));
}

export async function stackRunning(id) {
  const phase = (await pod(id))?.status?.phase;
  return phase === 'Running' || phase === 'Pending';
}

// A line of `kubectl logs --prefix [--timestamps]`: { service, time, msg }
// (time undefined without a timestamp), or null when it isn't a container's.
export function parseLogLine(l) {
  const m = l.match(/^\[pod\/[^/]+\/([^\]]+)\] (?:(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)) ?)?(.*)$/);
  return m && { service: m[1], time: m[2] && new Date(m[2]).toISOString(), msg: m[3] };
}

// `kubectl logs -f` over every container, as "<service> | <line>" plus the
// parsed { service, time, msg }. The stream
// ends whenever a container stops (a crash-looping one does constantly), so
// it's restarted from where it ended while the pod exists.
export function followStackLogs(id, repoPath, since, handlers) {
  return followPodLogs(stackPodName(id), since, handlers);
}

export function followPodLogs(name, since, { onLine, onEnd }) {
  let stopped = false;
  let proc = null;
  let from = since;
  const start = () => {
    const args = ['logs', '-f', name, '--all-containers', '--prefix', '--timestamps', '--max-log-requests=20',
      ...(from ? [`--since-time=${from}`] : [])];
    proc = spawnKubectl(args);
    const state = { pending: '' };
    const onData = c => lines(c, state, (l) => {
      const p = parseLogLine(l);
      if (p) onLine(`${p.service} | ${p.msg}`, p); else onLine(l);
    });
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', err => onLine(`[loop] Could not follow container logs: ${err.message}`));
    proc.on('close', async (code, signal) => {
      if (state.pending.trim()) onLine(state.pending);
      if (stopped) return;
      from = new Date().toISOString();
      // Restart while the pod still exists and runs (a container restarted,
      // or the stream just dropped); otherwise the logs are over.
      const phase = (await getOrNull('pod', name).catch(() => null))?.status?.phase;
      if (phase === 'Running' || phase === 'Pending') {
        setTimeout(() => { if (!stopped) start(); }, 2000);
      } else {
        onEnd(signal ? `signal ${signal}` : `exit code ${code}`);
      }
    });
  };
  onLine('[loop] Following container logs (kubectl logs -f)');
  start();
  return { stop() { stopped = true; proc?.kill(); } };
}
