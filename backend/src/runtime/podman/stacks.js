// App stacks under podman: `podman compose -p <id>` on the repo's compose
// file, with HOST_PORT etc. from composeEnv (data.js) on every invocation.
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { connect } from 'net';
import { composeEnv, getHostPort } from '../../data.js';

const execFileAsync = promisify(execFile);

export async function stackDown(projectId, repoPath) {
  // Primary path: compose down handles stop + container removal + pod removal.
  // 3s SIGTERM timeout before SIGKILL keeps shutdown snappy.
  const ok = await execFileAsync('podman', ['compose', '-p', projectId, 'down', '--timeout', '3'], {
    cwd: repoPath, env: composeEnv(projectId), timeout: 30_000,
  }).then(() => true).catch(() => false);

  if (!ok) {
    // Fallback: explicitly remove containers then the pod. This handles the case
    // where compose down is blocked (e.g. a partially-removed pod from a prior crash).
    const { stdout } = await execFileAsync('podman', ['compose', '-p', projectId, 'ps', '-q'], {
      cwd: repoPath, env: composeEnv(projectId), timeout: 10_000,
    }).catch(() => ({ stdout: '' }));
    const ids = stdout.trim().split('\n').filter(Boolean);
    if (ids.length > 0) {
      await execFileAsync('podman', ['rm', '-f', ...ids], { timeout: 15_000 }).catch(() => {});
    }
    await execFileAsync('podman', ['pod', 'rm', '-f', `pod_${projectId}`], { timeout: 15_000 }).catch(() => {});
  }
}

export async function stackPorts(projectId, repoPath) {
  const { stdout: idsOut } = await execFileAsync('podman', ['compose', '-p', projectId, 'ps', '-q'], { cwd: repoPath, env: composeEnv(projectId) });
  const ids = idsOut.trim().split('\n').filter(Boolean);
  const ports = [];
  let hostNetwork = false;
  for (const containerId of ids) {
    // A `network_mode: host` service publishes nothing, so `podman port` is empty.
    // Loop's own container is host-networked too, so such a service shares our
    // network: look for it listening on HOST_PORT directly.
    const { stdout: mode } = await execFileAsync('podman', ['inspect', '--format', '{{.HostConfig.NetworkMode}}', containerId])
      .catch(() => ({ stdout: '' }));
    if (mode.trim() === 'host') {
      hostNetwork = true;
      continue;
    }
    try {
      const { stdout } = await execFileAsync('podman', ['port', containerId]);
      for (const line of stdout.trim().split('\n').filter(Boolean)) {
        const match = line.match(/^(\d+)\/(tcp|udp)\s+->\s+[\d.]+:(\d+)$/);
        if (match) ports.push({ containerPort: +match[1], protocol: match[2], hostPort: +match[3] });
      }
    } catch { /* container may have no exposed ports */ }
  }
  const hostPort = getHostPort(projectId);
  if (hostNetwork && hostPort && !ports.some((p) => p.hostPort === hostPort) && await isListening(hostPort)) {
    ports.unshift({ containerPort: hostPort, protocol: 'tcp', hostPort });
  }
  return ports;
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

const secs = (ms) => `${Math.round(ms / 1000)}s`;

async function listComposeContainers(projectId, format) {
  const { stdout } = await execFileAsync('podman', [
    'ps', '-a', '--filter', `label=io.podman.compose.project=${projectId}`, '--format', format,
  ], { timeout: 10_000 });
  return stdout.trim().split('\n').filter(Boolean);
}

// Append one line per compose container (name · status · image) to a log buffer.
// Status carries the useful bits: "Up 2 minutes (starting)" for a pending
// healthcheck, "Exited (1) 5 seconds ago" for a crash. A restart policy hides
// crashes behind a fresh "Up 3 seconds", so the restart count and last exit code
// are appended when a container has restarted.
export async function logStackState(projectId, buf) {
  try {
    const rows = (await listComposeContainers(projectId, '{{.ID}}\t{{.Names}} · {{.Status}} · {{.Image}}'))
      .map((row) => row.split('\t'));
    if (rows.length === 0) buf.add('[loop]   (no containers created yet: still pulling images or building)');
    let restarts = [];
    if (rows.length > 0) {
      const { stdout } = await execFileAsync('podman', [
        'inspect', '--format', '{{.RestartCount}} {{.State.ExitCode}}', ...rows.map(([cid]) => cid),
      ], { timeout: 10_000 }).catch(() => ({ stdout: '' }));
      restarts = stdout.trim().split('\n');
    }
    rows.forEach(([, desc], i) => {
      const [count, exitCode] = (restarts[i] || '').split(' ');
      const extra = +count > 0 ? ` · restarted ${count}× (last exit code ${exitCode})` : '';
      buf.add(`[loop]   ${desc}${extra}`);
    });
  } catch (e) {
    buf.add(`[loop]   Could not list containers: ${e.message}`);
  }
}

// Forward container output into the Logs buffer while `compose up` is still
// running. `compose logs -f` only starts once `up` returns, and `up` blocks for
// as long as a `depends_on: condition: service_healthy` dependency is unhealthy,
// which is exactly when that dependency's output matters. Polls consecutive
// --since/--until windows rather than following, because `podman logs -f` ends
// whenever a container stops, and a crash-looping one stops constantly.
// stop() does a final poll and resolves to the end of the covered window, so
// the `compose logs -f` that takes over can start exactly there.
function pollContainerLogs(projectId, buf, since, intervalMs = 3000) {
  const failed = new Set();
  let stopped = false;
  let timer = null;
  let current = null;

  const poll = async () => {
    const until = new Date().toISOString();
    let names;
    try {
      names = await listComposeContainers(projectId, '{{.Names}}');
    } catch {
      return; // leave `since` alone so the next poll covers this window
    }
    for (const name of names) {
      try {
        const { stdout, stderr } = await execFileAsync('podman', ['logs', '--since', since, '--until', until, name], {
          timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
        });
        for (const line of `${stdout}${stderr}`.split('\n')) {
          if (line.trim()) buf.add(`${name} | ${line}`);
        }
      } catch (e) {
        if (!failed.has(name)) buf.add(`[loop] Could not read logs for ${name}: ${e.message}`);
        failed.add(name);
      }
    }
    since = until;
  };

  const tick = async () => {
    await poll();
    if (!stopped) timer = setTimeout(() => { current = tick(); }, intervalMs);
  };
  current = tick();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await current;
      await poll();
      return since;
    },
  };
}

const COMPOSE_HEARTBEAT_MS = 20_000;

// In-flight `compose up` per project id. `up` can block indefinitely on an
// unhealthy dependency, and `compose down` removes the containers without ending
// it, so stop/restart/delete must kill it (and its heartbeat) explicitly.
const composeUps = new Map(); // id -> { proc, cancelled }

// Kill a project's in-flight `compose up`, if any, and wait for it to exit.
// The composeUp it belongs to then throws an error with `cancelled: true`.
export async function cancelStackUp(id, buf) {
  const entry = composeUps.get(id);
  if (!entry) return;
  entry.cancelled = true;
  buf.add('[loop] Cancelling the in-progress compose up');
  const exited = new Promise((r) => entry.proc.once('close', r));
  // podman-compose runs its own `podman` children; signal the whole group.
  const killGroup = (signal) => { try { process.kill(-entry.proc.pid, signal); } catch {} };
  killGroup('SIGTERM');
  const timedOut = await Promise.race([exited.then(() => false), new Promise((r) => setTimeout(() => r(true), 5000))]);
  if (timedOut) {
    killGroup('SIGKILL');
    await exited;
  }
}

// Run `podman compose up` for a project, streaming its output into the Logs
// buffer. `up -d` can sit silent for minutes (pulling a multi-GB image, waiting
// on a `depends_on: condition: service_healthy` healthcheck), which from the UI
// is indistinguishable from a hang, so narrate the outcome and emit a heartbeat
// with container states whenever the command goes quiet. Container output is
// forwarded as it happens (see pollContainerLogs). Throws on failure; on success
// resolves to the timestamp `compose logs -f` should resume from.
export async function stackUp(id, repoPath, buf) {
  const args = ['compose', '-p', id, 'up', '--build', '--force-recreate', '-d'];
  const env = composeEnv(id);
  buf.add(`[loop] Running: podman ${args.join(' ')} (HOST_PORT=${env.HOST_PORT})`);
  const started = Date.now();
  let lastOutput = started;
  const containerLogs = pollContainerLogs(id, buf, new Date(started).toISOString());
  try {
    await new Promise((resolve, reject) => {
      // detached: own process group, so cancelComposeUp can kill its children too.
      const proc = spawn('podman', args, { cwd: repoPath, env, detached: true });
      const entry = { proc, cancelled: false };
      composeUps.set(id, entry);
      let pending = '';
      const onData = (chunk) => {
        lastOutput = Date.now();
        pending += chunk.toString();
        let nl;
        while ((nl = pending.indexOf('\n')) !== -1) {
          buf.add(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
        }
      };
      const heartbeat = setInterval(() => {
        const quiet = Date.now() - lastOutput;
        if (quiet < COMPOSE_HEARTBEAT_MS) return;
        buf.add(`[loop] compose up still running: ${secs(Date.now() - started)} elapsed, no compose output for ${secs(quiet)}. Container states:`);
        logStackState(id, buf);
      }, COMPOSE_HEARTBEAT_MS);
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      const done = () => {
        clearInterval(heartbeat);
        if (composeUps.get(id) === entry) composeUps.delete(id);
      };
      proc.on('error', (err) => { done(); reject(err); });
      // 'close' (not 'exit') so every buffered line is in before we report.
      proc.on('close', (code, signal) => {
        done();
        if (pending.trim()) buf.add(pending);
        if (entry.cancelled) reject(Object.assign(new Error('compose up cancelled'), { cancelled: true }));
        else if (code === 0) resolve();
        else reject(new Error(signal ? `compose up killed by ${signal}` : `compose up exited with code ${code}`));
      });
    });
  } catch (err) {
    await containerLogs.stop();
    if (err.cancelled) {
      buf.add(`[loop] compose up cancelled after ${secs(Date.now() - started)}`);
      throw err;
    }
    buf.add(`[loop] ${err.message} after ${secs(Date.now() - started)}. Container states:`);
    await logStackState(id, buf);
    throw err;
  }
  const logsSince = await containerLogs.stop();
  buf.add(`[loop] compose up finished in ${secs(Date.now() - started)}. Container states:`);
  await logStackState(id, buf);
  return logsSince;
}


// Before an `up`: remove any leftover pod from a prior crashed shutdown —
// compose up fails if the pod already exists, even with --force-recreate.
export async function prepareStackUp(id) {
  await execFileAsync('podman', ['pod', 'rm', '-f', `pod_${id}`], { timeout: 10_000 }).catch(() => {});
}

// Whether any of the project's containers exist (for restoring state at startup).
export async function stackRunning(id, repoPath) {
  const { stdout } = await execFileAsync('podman', ['compose', '-p', id, 'ps', '-q'], { cwd: repoPath, env: composeEnv(id) });
  return !!stdout.trim();
}

// Follow the stack's container output (`compose logs -f`), from `since` (an RFC
// 3339 timestamp) when given. Calls onLine per line and onEnd once the stream
// ends on its own; stop() ends it without calling onEnd.
export function followStackLogs(id, repoPath, since, { onLine, onEnd }) {
  const args = ['compose', '-p', id, 'logs', '-f', ...(since ? ['--since', since] : [])];
  const proc = spawn('podman', args, { cwd: repoPath, env: composeEnv(id) });
  let stopped = false;
  let pending = '';
  const onData = (chunk) => {
    pending += chunk.toString();
    let nl;
    while ((nl = pending.indexOf('\n')) !== -1) {
      onLine(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
    }
  };
  onLine('[loop] Following container logs (podman compose logs -f)');
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', (err) => onLine(`[loop] Could not follow container logs: ${err.message}`));
  proc.on('close', (code, signal) => {
    if (pending.trim()) onLine(pending);
    // A capture we stopped ourselves is expected to end; any other exit means
    // the containers went away or compose failed, so say so.
    if (!stopped) onEnd(signal ? `signal ${signal}` : `exit code ${code}`);
  });
  return { stop() { stopped = true; proc.kill(); } };
}
