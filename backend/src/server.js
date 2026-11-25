import express from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { fileURLToPath } from 'url';
import { dirname, join, extname } from 'path';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { connect } from 'net';
import { TerminalSession, DirectSession } from './terminal-session.js';
import { agentCommand, installCodexConfig, EDITOR_ENV, KVM_DEVICE } from './agent-cli.js';
import { AGENTS_MOUNT, AGENTS_VOLUME, agentsReady, ensureAgents, updateAgents } from './agent-toolchain.js';
import {
  IMAGE_PLACEHOLDER, prepareSandbox, sandboxCommand, pruneSandboxImages, describeSandbox,
  readSandboxConfig, writeSandboxConfig, readSandboxFragment, removeSandboxFragment,
} from './sandbox-image.js';
import {
  listLayers, getLayer, createLayer, updateLayer, deleteLayer, isLayerId, layerFragmentError, writeAgentIndex,
} from './sandbox-layers.js';
import {
  getProjects,
  getProject,
  createProject,
  deleteProject,
  cloneRepo,
  initProject,
  getChanges,
  commitChanges,
  setProjectStatus,
  getProjectStatus,
  getHasCompose,
  toggleStage,
  revertFile,
  stageAll,
  getRemoteStatus,
  getDeletionImpact,
  syncProject,
  getConfig,
  getTimezone,
  updateConfig,
  setGithubPat,
  getFileTree,
  getFileContent,
  getMediaFilePath,
  saveFileContent,
  getFileDiff,
  uploadFiles,
  uploadFileStream,
  createFolder,
  getProjectFolders,
  createProjectFolder,
  renameProjectFolder,
  deleteProjectFolder,
  setProjectFolder,
  createFile,
  renameItem,
  deleteItem,
  searchFiles,
  createWorkstream,
  listWorkstreams,
  getWorkstreamIds,
  getProjectLabel,
  composeEnv,
  getHostPort,
  setProjectAgentCli,
  AGENT_CLIS,
} from './data.js';
import { listTemplates } from './templates.js';
import { getOrCreateWatcher, broadcastStatus, broadcastPorts, broadcastAgentDone, broadcastSharedFile, setAgentBusy, isAgentBusy, noteAgentOutput, notifyProjectStarted, notifyProjectStopped, isProjectStale, destroyWatcher } from './file-watcher.js';
import { startIpcServer } from './ipc-server.js';
import {
  installShareTool, recordSharedFile, listSharedFiles, getSharedFile,
  deleteSharedFile, clearSharedFiles, sharedImageMime,
} from './shared-files.js';
import { startCredentialBroker } from './git-credential-broker.js';
import { getGithubStatus, createRepo, listRepoTargets } from './git-auth.js';
import { startBuildCapture, startLogCapture, stopLogCapture, getOrCreateBuffer } from './log-manager.js';
import { pruneProjectStorage } from './storage-gc.js';

const execFileAsync = promisify(execFile);

async function composeDown(projectId, repoPath) {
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

async function getContainerPorts(projectId, repoPath) {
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

// Publish a project's port mappings to connected clients. `podman compose up -d`
// returns before the containers' port mappings are necessarily visible, so a
// single immediate probe often comes back empty and the UI sits on "starting…"
// until the user reloads. Poll until a mapping shows up (or we give up), and
// broadcast every time the answer changes so the UI converges on its own.
async function publishPorts(projectId, repoPath, { attempts = 20, intervalMs = 1500 } = {}) {
  const buf = getOrCreateBuffer(projectId);
  let last = null;
  let reportedError = false;
  for (let i = 0; i < attempts; i++) {
    let ports = [];
    try {
      ports = await getContainerPorts(projectId, repoPath);
    } catch (e) {
      console.error(`[compose] port detection failed for ${projectId}:`, e.message);
      if (!reportedError) buf.add(`[loop] Port detection failed: ${e.message}`);
      reportedError = true;
    }
    const serialized = JSON.stringify(ports);
    if (serialized !== last) {
      last = serialized;
      broadcastPorts(projectId, ports);
    }
    if (ports.length > 0) {
      buf.add(`[loop] Published ports: ${ports.map((p) => `${p.hostPort}->${p.containerPort}/${p.protocol}`).join(', ')}`);
      return ports;
    }
    // Stop polling if the stack went away (stopped, or the build died).
    if (getProjectStatus(projectId) !== 'running') return ports;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  // Giving up leaves the UI on "starting…" with no other signal, so explain it here.
  buf.add(`[loop] No published host ports found after ${Math.round((attempts * intervalMs) / 1000)}s, so the UI will stay on "starting…". A service must publish "\${HOST_PORT}:<port>" (or, with network_mode: host, listen on port \${HOST_PORT} itself, currently ${getHostPort(projectId)}). Container states:`);
  await logContainerStates(projectId, buf);
  return [];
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
async function logContainerStates(projectId, buf) {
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
async function cancelComposeUp(id, buf) {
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
async function composeUp(id, repoPath, buf) {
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
        logContainerStates(id, buf);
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
    await logContainerStates(id, buf);
    throw err;
  }
  const logsSince = await containerLogs.stop();
  buf.add(`[loop] compose up finished in ${secs(Date.now() - started)}. Container states:`);
  await logContainerStates(id, buf);
  return logsSince;
}

// Stop everything live for a project id (a project or one of its workstreams)
// before its files are removed.
async function teardownProject(id, isRunning) {
  await destroyProjectSessions(id);
  stopLogCapture(id);
  destroyWatcher(id);
  notifyProjectStopped(id);
  clearSharedFiles(id);
  await cancelComposeUp(id, getOrCreateBuffer(id));
  if (isRunning) {
    await composeDown(id, `/data/${id}/git`).catch(() => {});
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Serve built frontend
app.use(express.static(join(__dirname, '../public')));

// API routes
app.get('/api/projects', async (req, res) => {
  res.json(await getProjects());
});

app.post('/api/projects', (req, res) => {
  const { name, repo, branch, template } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const project = createProject({ name, repo, branch, template });
  if (project.error) return res.status(409).json({ error: project.error });
  if (repo) {
    cloneRepo(project.id, repo);
    // cloneRepo runs in the background and sets the live status to 'cloning';
    // reflect that in the response so the client waits for the clone to finish
    // (and surfaces any failure) rather than navigating to a not-yet-cloned repo.
    project.status = 'cloning';
  } else {
    initProject(project.id, project.template);
  }
  res.status(201).json(project);
});

app.get('/api/projects/:id', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  res.json(project);
});

app.delete('/api/projects/:id', async (req, res) => {
  const id = req.params.id;
  const project = await getProject(id);
  if (!project) return res.status(404).json({ error: 'not found' });

  // Tear down everything live for this project before removing its files, so we
  // don't leave orphaned containers, watchers, or log tails behind. Workstreams
  // are separate ids with their own sessions/containers, so they need the same
  // teardown explicitly — deleting the project deletes them too.
  for (const wsId of getWorkstreamIds(id)) {
    const ws = await getProject(wsId);
    await teardownProject(wsId, ws?.hasCompose && ws.status === 'running');
  }
  await teardownProject(id, project.hasCompose && project.status === 'running');

  const result = deleteProject(id);
  if (!result) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

// Workstreams: isolated repo copies of a project, each with its own branch and
// sandbox. Addressed by the composite id `<projectId>--<workstream>`, so every
// other /api/projects/:id/* route works on them unchanged.
app.get('/api/projects/:id/workstreams', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const list = listWorkstreams(project.parentId ?? project.id);
  if (!list) return res.status(404).json({ error: 'not found' });
  res.json(list);
});

app.post('/api/projects/:id/workstreams', (req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'name is required' });
  const result = createWorkstream(req.params.id, name);
  if (result.error) return res.status(result.code || 400).json({ error: result.error });
  res.status(201).json(result);
});

// Project folders: a home-screen-only grouping of top-level projects.
app.get('/api/folders', (req, res) => {
  res.json(getProjectFolders());
});

app.post('/api/folders', (req, res) => {
  const result = createProjectFolder(req.body?.name);
  if (result.error) return res.status(result.code || 400).json({ error: result.error });
  res.status(201).json(result);
});

app.patch('/api/folders/:folderId', (req, res) => {
  const result = renameProjectFolder(req.params.folderId, req.body?.name);
  if (result.error) return res.status(result.code || 400).json({ error: result.error });
  res.json(result);
});

app.delete('/api/folders/:folderId', (req, res) => {
  if (!deleteProjectFolder(req.params.folderId)) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});

app.post('/api/projects/:id/folder', (req, res) => {
  const result = setProjectFolder(req.params.id, req.body?.folderId ?? null);
  if (result.error) return res.status(result.code || 400).json({ error: result.error });
  res.json(result);
});

app.get('/api/projects/:id/changes', async (req, res) => {
  const changes = await getChanges(req.params.id);
  if (changes === null) return res.status(404).json({ error: 'not found' });
  res.json(changes);
});

app.post('/api/projects/:id/commit', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const { message } = req.body;
  if (!message || !message.trim()) return res.status(400).json({ error: 'message is required' });
  const result = await commitChanges(req.params.id, { message });
  if (!result) return res.status(404).json({ error: 'not found' });
  if (!result.ok) return res.status(500).json({ error: result.error });
  res.json(result);
});

app.post('/api/projects/:id/run', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  if (!project.hasCompose) return res.status(400).json({ error: 'no compose file found' });

  const id = req.params.id;
  const repoPath = `/data/${id}/git`;
  const isRunning = project.status === 'running';

  if (project.status === 'stopping') {
    return res.status(409).json({ error: 'stop already in progress' });
  }

  if (isRunning) {
    setProjectStatus(id, 'stopping');
    broadcastStatus(id, 'stopping');
    notifyProjectStopped(id);
    res.json({ status: 'stopping' });
    stopLogCapture(id);
    // Kill a still-running `up` first: otherwise it outlives the stop (heartbeat
    // and all) and could recreate containers `down` just removed.
    cancelComposeUp(id, getOrCreateBuffer(id)).then(() => composeDown(id, repoPath)).then(() => {
      setProjectStatus(id, 'idle');
      broadcastStatus(id, 'idle');
    }).catch((err) => {
      console.error(`[compose] down failed for ${id}:`, err.message);
      setProjectStatus(id, 'error');
      broadcastStatus(id, 'error');
    });
  } else {
    setProjectStatus(id, 'running');
    broadcastStatus(id, 'running');
    notifyProjectStarted(id);
    res.json({ status: 'running' });
    const buf = startBuildCapture(id);
    (async () => {
      // Remove any leftover pod from a prior crashed shutdown — compose up will
      // fail if the pod already exists, even with --force-recreate.
      await execFileAsync('podman', ['pod', 'rm', '-f', `pod_${id}`], { timeout: 10_000 }).catch(() => {});
      // Stopped while the pod was being removed: don't start anything.
      if (getProjectStatus(id) !== 'running') return;
      try {
        const logsSince = await composeUp(id, repoPath, buf);
        startLogCapture(id, repoPath, logsSince);
        publishPorts(id, repoPath);
      } catch (err) {
        if (err.cancelled) return; // stopped by the user; the stop path owns status
        console.error(`[compose] up failed for ${id}:`, err.message);
        setProjectStatus(id, 'error');
        broadcastStatus(id, 'error', 'Build failed — check the Logs tab');
        notifyProjectStopped(id);
      }
    })();
  }
});

app.post('/api/projects/:id/restart', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  if (!project.hasCompose) return res.status(400).json({ error: 'no compose file found' });

  const id = req.params.id;
  const repoPath = `/data/${id}/git`;
  notifyProjectStarted(id);
  res.json({ status: 'running' });
  stopLogCapture(id);
  const buf = startBuildCapture(id);

  buf.add('[loop] Restart: stopping the existing stack');
  await cancelComposeUp(id, buf);
  try {
    await composeDown(id, repoPath);
  } catch (downErr) {
    console.error(`[compose] restart/down failed for ${id}:`, downErr.message);
    buf.add(`[loop] Stopping the existing stack failed: ${downErr.message}`);
  }

  (async () => {
    try {
      const logsSince = await composeUp(id, repoPath, buf);
      startLogCapture(id, repoPath, logsSince);
      // A restart leaves the row 'running', but re-broadcasting clears any build
      // error the UI is still showing from a previous failed run.
      setProjectStatus(id, 'running');
      broadcastStatus(id, 'running');
      publishPorts(id, repoPath);
    } catch (upErr) {
      if (upErr.cancelled) return; // superseded by a stop/restart; that path owns status
      console.error(`[compose] restart/up failed for ${id}:`, upErr.message);
      setProjectStatus(id, 'error');
      broadcastStatus(id, 'error', 'Build failed — check the Logs tab');
      notifyProjectStopped(id);
    }
  })();
});

app.get('/api/projects/:id/ports', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  try {
    res.json(await getContainerPorts(req.params.id, `/data/${req.params.id}/git`));
  } catch {
    res.json([]);
  }
});

app.get('/api/projects/:id/remote-status', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const status = await getRemoteStatus(req.params.id);
  res.json(status);
});

// Work that deleting this project/workstream would destroy — commits on no
// remote, plus uncommitted files. Powers the delete confirmation's warning.
app.get('/api/projects/:id/deletion-impact', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const impact = await getDeletionImpact(req.params.id);
  if (!impact) return res.status(404).json({ error: 'not found' });
  res.json(impact);
});

app.post('/api/projects/:id/sync', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const result = await syncProject(req.params.id);
  if (!result) return res.status(404).json({ error: 'not found' });
  if (!result.ok) return res.status(500).json(result);
  res.json(result);
});

app.post('/api/projects/:id/changes/stage-all', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const files = await stageAll(req.params.id);
  if (!files) return res.status(404).json({ error: 'not found' });
  if (files.error) return res.status(500).json(files);
  res.json(files);
});

app.post('/api/projects/:id/changes/:fileId/toggle', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const result = await toggleStage(req.params.id, req.params.fileId);
  if (!result) return res.status(404).json({ error: 'file not found' });
  if (result.error) return res.status(500).json(result);
  res.json(result);
});

app.post('/api/projects/:id/changes/:fileId/revert', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const result = await revertFile(req.params.id, req.params.fileId);
  if (!result) return res.status(404).json({ error: 'file not found' });
  if (result.error) return res.status(400).json(result);
  res.json(result);
});

app.get('/api/projects/:id/diff', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path is required' });
  const staged = req.query.staged === 'true';
  const result = await getFileDiff(req.params.id, filePath, staged);
  if (!result) return res.status(404).json({ error: 'not found' });
  res.json(result);
});

app.get('/api/projects/:id/search', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const q = req.query.q;
  if (!q || q.trim() === '') return res.json({ results: [], total: 0 });
  const caseSensitive = req.query.caseSensitive === 'true';
  const result = searchFiles(req.params.id, q, caseSensitive, 100);
  if (!result) return res.status(404).json({ error: 'project not found' });
  res.json(result);
});

app.get('/api/projects/:id/files', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const tree = getFileTree(req.params.id);
  if (tree === null) return res.json([]);
  res.json(tree);
});

app.get('/api/projects/:id/file', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path is required' });
  const result = getFileContent(req.params.id, filePath);
  if (!result) return res.status(404).json({ error: 'file not found' });
  res.json(result);
});

const MEDIA_MIME_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
  '.opus': 'audio/ogg; codecs=opus', '.flac': 'audio/flac', '.m4a': 'audio/mp4',
  '.aac': 'audio/aac', '.weba': 'audio/webm',
};

app.get('/api/projects/:id/image', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path is required' });
  const abs = getMediaFilePath(req.params.id, filePath);
  if (!abs) return res.status(404).json({ error: 'file not found' });
  const mime = MEDIA_MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'no-cache');
  // sendFile serves Range requests, so an <audio> preview can seek.
  res.sendFile(abs, { dotfiles: 'allow' });
});

// Files an inner agent shared with the UI via /claudeconfig/loop-share.sh.
app.get('/api/projects/:id/shared-files', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  res.json(listSharedFiles(req.params.id));
});

// Images are served inline for thumbnails unless `?download=1`; everything
// else is always an attachment, so a shared .html can't run on our origin.
app.get('/api/projects/:id/shared-files/:file', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const shared = getSharedFile(req.params.id, req.params.file);
  if (!shared) return res.status(404).json({ error: 'file not found' });
  const imageMime = sharedImageMime(req.params.file);
  if (!imageMime || req.query.download) res.attachment(shared.name);
  res.setHeader('Content-Type', imageMime ?? 'application/octet-stream');
  res.setHeader('Content-Security-Policy', 'sandbox');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.sendFile(shared.path);
});

app.delete('/api/projects/:id/shared-files/:file', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  if (!deleteSharedFile(req.params.id, req.params.file)) {
    return res.status(400).json({ error: 'bad file name' });
  }
  res.json({ ok: true });
});

app.delete('/api/projects/:id/shared-files', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  clearSharedFiles(req.params.id);
  res.json({ ok: true });
});

app.post('/api/projects/:id/upload', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const { dir = '', files } = req.body;
  if (!Array.isArray(files) || files.length === 0) return res.status(400).json({ error: 'files required' });
  const result = uploadFiles(req.params.id, dir, files);
  if (!result) return res.status(404).json({ error: 'project not found' });
  if (result.error) return res.status(400).json(result);
  res.json(result);
});

// Raw binary upload of a single file: the body is the file itself, streamed
// straight to disk, so there is no size limit beyond free space and large
// uploads avoid base64 expansion and a multi-megabyte JSON body.
app.post('/api/projects/:id/upload-raw', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const name = req.query.name;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const result = await uploadFileStream(req.params.id, req.query.dir ?? '', name, req);
  if (!result) return res.status(404).json({ error: 'project not found' });
  if (result.error) return res.status(400).json(result);
  res.json(result);
});

app.put('/api/projects/:id/file', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path is required' });
  const { content, mtime, force } = req.body;
  if (content === undefined) return res.status(400).json({ error: 'content is required' });
  const result = saveFileContent(req.params.id, filePath, content, mtime ?? 0, force ?? false);
  if (!result) return res.status(404).json({ error: 'project not found' });
  if (result.conflict) return res.status(409).json(result);
  if (result.error) return res.status(500).json(result);
  res.json(result);
});

app.post('/api/projects/:id/fs/mkdir', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const { path } = req.body;
  if (!path) return res.status(400).json({ error: 'path is required' });
  const result = createFolder(req.params.id, path);
  if (!result) return res.status(404).json({ error: 'project not found' });
  if (result.error) return res.status(400).json(result);
  res.json(result);
});

app.post('/api/projects/:id/fs/touch', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const { path } = req.body;
  if (!path) return res.status(400).json({ error: 'path is required' });
  const result = createFile(req.params.id, path);
  if (!result) return res.status(404).json({ error: 'project not found' });
  if (result.error) return res.status(400).json(result);
  res.json(result);
});

app.post('/api/projects/:id/fs/rename', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const { oldPath, newPath } = req.body;
  if (!oldPath || !newPath) return res.status(400).json({ error: 'oldPath and newPath are required' });
  const result = renameItem(req.params.id, oldPath, newPath);
  if (!result) return res.status(404).json({ error: 'project not found' });
  if (result.error) return res.status(400).json(result);
  res.json(result);
});

app.post('/api/projects/:id/fs/delete', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const { path } = req.body;
  if (!path) return res.status(400).json({ error: 'path is required' });
  const result = deleteItem(req.params.id, path);
  if (!result) return res.status(404).json({ error: 'project not found' });
  if (result.error) return res.status(400).json(result);
  res.json(result);
});

app.get('/api/templates', (req, res) => {
  res.json(listTemplates());
});

// Drives the new-project "create a repo" flow: which accounts we can create
// under (owners), plus context for a helpful message when we can't.
app.get('/api/github/status', async (req, res) => {
  try {
    const status = await getGithubStatus();
    const owners = await listRepoTargets();
    res.json({
      available: owners.length > 0,
      mode: status.mode,
      owners,
      // Accounts the app is installed on (App mode) — used to explain why
      // creation may be unavailable even though the app is connected.
      installedAccounts: status.installations?.map(i => i.account) ?? [],
      installUrl: status.installUrl,
    });
  } catch {
    res.json({ available: false, owners: [] });
  }
});

app.post('/api/github/repos', async (req, res) => {
  const { name, private: isPrivate = false, owner } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const result = await createRepo({ name, isPrivate, owner });
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/config', (req, res) => {
  res.json(getConfig());
});

app.patch('/api/config', async (req, res) => {
  // `agentCli` here is only the default for projects that have not picked one
  // of their own; live sessions are deliberately left running, so a switch made
  // elsewhere never yanks the CLI out from under a working agent. Per-project
  // switching (with a restart) is POST /api/projects/:id/agent-cli below.
  res.json(updateConfig(req.body));
});

// Switch one project (or workstream) to an agent CLI. Only that project's agent
// session is torn down — it reconnects on the new CLI — so other workstreams
// keep running whatever they were started with. The pick also becomes the
// default for projects that have not chosen one.
app.post('/api/projects/:id/agent-cli', async (req, res) => {
  const { agentCli } = req.body;
  if (!AGENT_CLIS.includes(agentCli)) return res.status(400).json({ error: 'unknown agentCli' });
  if (!setProjectAgentCli(req.params.id, agentCli)) return res.status(404).json({ error: 'not found' });
  // Which CLI runs is baked into the container's argv, so the switch only takes
  // effect once this project's agent session is gone and respawns. The shell is
  // left alone — it runs bash either way.
  await destroyProjectSessions(req.params.id, 'agent').catch(() => {});
  res.json({ agentCli });
});

// Restart just this project/workstream's agent and shell containers — e.g. to
// pick up an edited .loop/sandbox.Dockerfile, which is rebuilt as they respawn.
// Every other sandbox keeps running.
app.post('/api/projects/:id/sandbox/restart', async (req, res) => {
  if (!(await getProject(req.params.id))) return res.status(404).json({ error: 'not found' });
  await destroyProjectSessions(req.params.id, 'agent').catch(() => {});
  await destroyProjectSessions(req.params.id, 'shell').catch(() => {});
  res.json({ ok: true });
});

// ── Sandbox images & layer library ───────────────────────────────────────────
// See sandbox-image.js / sandbox-layers.js. A project's choice of library layers
// lives in its repo (.loop/sandbox.json), so it is versioned, follows workstream
// branches, and shows up in the changes panel like any other edit.

function sendError(res, err) {
  res.status(err.status || 500).json({ error: err.message });
}

// Every library layer, with the projects/workstreams whose .loop/sandbox.json
// uses it.
app.get('/api/sandbox-layers', async (req, res) => {
  try {
    const projects = await getProjects();
    const usedBy = new Map();
    for (const p of projects) {
      let use = [];
      try { use = readSandboxConfig(`/data/${p.id}/git`).use; } catch {}
      for (const id of use) {
        if (!usedBy.has(id)) usedBy.set(id, []);
        usedBy.get(id).push({ id: p.id, label: getProjectLabel(p.id) });
      }
    }
    res.json(listLayers().map(l => ({ ...l, usedBy: usedBy.get(l.id) || [] })));
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/sandbox-layers', (req, res) => {
  try {
    res.status(201).json(createLayer(req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
});

app.put('/api/sandbox-layers/:layerId', (req, res) => {
  try {
    res.json(updateLayer(req.params.layerId, req.body || {}));
  } catch (err) {
    sendError(res, err);
  }
});

// Deletes a user layer, or reverts a modified built-in. Projects still listing a
// deleted layer skip it with a warning in their terminal.
app.delete('/api/sandbox-layers/:layerId', (req, res) => {
  try {
    deleteLayer(req.params.layerId);
    res.json({ ok: true, layer: getLayer(req.params.layerId) });
  } catch (err) {
    sendError(res, err);
  }
});

// The image a sessions starting now would use vs. the one running, so the UI
// can offer a restart when they differ.
async function projectSandboxState(id) {
  const repoPath = `/data/${id}/git`;
  let use = [];
  let configError = null;
  try { use = readSandboxConfig(repoPath).use; } catch (err) { configError = err.message; }
  const running = ['agent', 'shell']
    .map(type => sessions.get(sessionKey(id, type)))
    .find(s => s?.alive)?.sandboxImage || null;
  const sandbox = await describeSandbox(repoPath);
  return {
    use,
    configError,
    fragment: readSandboxFragment(repoPath),
    ...sandbox,
    running,
    stale: !!running && running !== sandbox.image,
  };
}

app.get('/api/projects/:id/sandbox', async (req, res) => {
  if (!(await getProject(req.params.id))) return res.status(404).json({ error: 'not found' });
  try {
    res.json(await projectSandboxState(req.params.id));
  } catch (err) {
    sendError(res, err);
  }
});

// Set which library layers the project uses (writes .loop/sandbox.json). Takes
// effect when its sandbox next starts.
app.put('/api/projects/:id/sandbox', async (req, res) => {
  if (!(await getProject(req.params.id))) return res.status(404).json({ error: 'not found' });
  const { use } = req.body || {};
  if (!Array.isArray(use) || !use.every(isLayerId)) return res.status(400).json({ error: 'use must be an array of layer ids' });
  const unknown = use.filter(id => !getLayer(id));
  if (unknown.length) return res.status(400).json({ error: `Unknown layer${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}` });
  try {
    writeSandboxConfig(`/data/${req.params.id}/git`, use);
    res.json(await projectSandboxState(req.params.id));
  } catch (err) {
    sendError(res, err);
  }
});

// Promote the project's .loop/sandbox.Dockerfile to a library layer. With
// `replace`, the project then uses the new layer instead of its own file — the
// generated Dockerfile is unchanged, so the rebuild is fully cached.
app.post('/api/projects/:id/sandbox/promote', async (req, res) => {
  if (!(await getProject(req.params.id))) return res.status(404).json({ error: 'not found' });
  const repoPath = `/data/${req.params.id}/git`;
  const fragment = readSandboxFragment(repoPath);
  if (fragment === null) return res.status(400).json({ error: 'This project has no .loop/sandbox.Dockerfile.' });
  const { name, description, replace } = req.body || {};
  const problem = layerFragmentError(fragment);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const layer = createLayer({ name, description, fragment });
    if (replace) {
      writeSandboxConfig(repoPath, [...readSandboxConfig(repoPath).use, layer.id]);
      removeSandboxFragment(repoPath);
    }
    res.status(201).json({ layer, sandbox: await projectSandboxState(req.params.id) });
  } catch (err) {
    sendError(res, err);
  }
});

// GitHub auth status for the settings UI: GitHub App ("app") mode with its
// installations, or PAT fallback ("pat"/"none") mode.
app.get('/api/config/github', async (req, res) => {
  res.json(await getGithubStatus());
});

// Set the PAT (only meaningful in PAT/none mode; ignored when a GitHub App is configured).
app.post('/api/config/github/pat', async (req, res) => {
  const { pat } = req.body;
  if (typeof pat !== 'string') return res.status(400).json({ error: 'pat must be a string' });
  setGithubPat(pat);
  res.json(await getGithubStatus());
});

app.get('/api/projects/:id/logs', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  getOrCreateBuffer(req.params.id).addClient(res);
});

app.get('/api/projects/:id/events', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Send initial snapshot immediately
  const [changes, tree, remote] = await Promise.all([
    getChanges(req.params.id),
    Promise.resolve(getFileTree(req.params.id)),
    getRemoteStatus(req.params.id).catch(() => null),
  ]);
  if (changes !== null) res.write(`event: changes\ndata: ${JSON.stringify(changes)}\n\n`);
  res.write(`event: remote-status\ndata: ${JSON.stringify(remote)}\n\n`);
  res.write(`event: files\ndata: ${JSON.stringify(tree ?? [])}\n\n`);
  if (isProjectStale(req.params.id)) res.write(`event: stale\ndata: ${JSON.stringify({ stale: true })}\n\n`);
  res.write(`event: agent-busy\ndata: ${JSON.stringify({ busy: isAgentBusy(req.params.id) })}\n\n`);

  getOrCreateWatcher(req.params.id).addClient(res);
});

// Per-project terminal sessions: Map<`${projectId}:${type}`, TerminalSession>
// type is 'agent' | 'shell' | 'logs'
const sessions = new Map();

function sessionKey(projectId, type) {
  return `${projectId}:${type}`;
}

// tmux session names must not contain colons; use hyphens
function tmuxName(projectId, type) {
  return `loop-${projectId}-${type}`;
}

const SESSION_COMMANDS = {
  // The agent command depends on the selected CLI (Claude Code or Codex), so it
  // is built in agent-cli.js rather than being a fixed argv here.
  agent: agentCommand,
  shell: (repoPath) => [
    // --init: catatonit reaps orphaned processes (see AGENT_COMMANDS).
    'podman', 'run', '--rm', '-it', '--init',
    '-v', `${repoPath}:/project`,
    '-v', '/claudeconfig:/claudeconfig',
    // So `claude` / `codex` also work from the shell tab.
    ...AGENTS_MOUNT,
    '--env', 'GIT_CONFIG_GLOBAL=/claudeconfig/gitconfig',
    '--env', `TZ=${getTimezone()}`,
    ...EDITOR_ENV,
    ...KVM_DEVICE,
    '-w', '/project',
    IMAGE_PLACEHOLDER,
    'bash',
  ],
};

async function getOrCreateSession(projectId, type, repoPath) {
  await agentsReady();
  const key = sessionKey(projectId, type);
  const existing = sessions.get(key);
  if (existing?.alive) return existing;
  if (existing) sessions.delete(key);

  const makeCommand = SESSION_COMMANDS[type];
  if (!makeCommand) return null;

  const { terminalMode } = getConfig();
  const cwd = process.env.HOME || '/home/poduser';
  // The project's own image when its repo has a .loop/sandbox.Dockerfile — built
  // first, inside this terminal, if it isn't cached yet.
  const sandbox = await prepareSandbox(repoPath);
  const command = sandboxCommand(sandbox, makeCommand(repoPath, projectId));

  const session = terminalMode === 'direct'
    ? new DirectSession({ command, cwd })
    : new TerminalSession({ sessionKey: tmuxName(projectId, type), command, cwd });

  // A destroyed session exits asynchronously, possibly after its replacement
  // was created under the same key — leave the replacement alone.
  // What the session was started on — compared against the current resolution
  // to tell the UI the sandbox is out of date.
  session.sandboxImage = sandbox.image;
  session.onExit = () => {
    if (sessions.get(key) !== session) return;
    sessions.delete(key);
    if (type === 'agent') setAgentBusy(projectId, false);
  };
  if (type === 'agent') session.onOutput = () => noteAgentOutput(projectId);

  try {
    await session.start();
  } catch (err) {
    console.error(`Failed to start session for ${projectId}/${type}:`, err.message);
    return null;
  }

  sessions.set(key, session);
  return session;
}

// Tear down all live agent/shell sessions (the per-project `claude-inner`
// containers) so they respawn fresh on the next WebSocket reconnect. Used by the
// sandbox restart/rebuild endpoints to pick up image or config changes.
// Pass a session type ('agent' | 'shell' | 'logs') to tear down only those.
async function destroyAllSessions(type) {
  const matches = [...sessions.entries()].filter(([key]) => !type || key.endsWith(`:${type}`));
  for (const [key] of matches) {
    sessions.delete(key);
    if (key.endsWith(':agent')) setAgentBusy(key.slice(0, -':agent'.length), false);
  }
  await Promise.all(matches.map(([, s]) => s.destroy().catch(() => {})));
}

// Destroy the sessions belonging to one project (agent/shell/logs), or just one
// type of them. The `${projectId}:` prefix (with the colon) ensures e.g. "miner"
// doesn't match "miner-4:agent".
async function destroyProjectSessions(projectId, type) {
  const matches = [...sessions.entries()].filter(([key]) =>
    key.startsWith(`${projectId}:`) && (!type || key.endsWith(`:${type}`)));
  for (const [key, session] of matches) {
    sessions.delete(key);
    if (key.endsWith(':agent')) setAgentBusy(projectId, false);
    await session.destroy().catch(() => {});
  }
}

// Restart the sandbox: kill running sessions so they reconnect with the current
// image. Does not rebuild — use /api/sandbox/rebuild for that.
app.post('/api/sandbox/restart', async (req, res) => {
  try {
    await destroyAllSessions();
    res.json({ ok: true });
  } catch (err) {
    console.error('Sandbox restart failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Install the latest agent CLIs into the shared volume (agent-toolchain.js),
// then restart sessions so they pick them up. The image isn't touched, so
// nothing layered on it has to rebuild.
app.post('/api/sandbox/update-agents', async (req, res) => {
  try {
    // Install BEFORE tearing down sessions: the frontend reconnects a terminal
    // the instant its session dies, and those reconnects must land on the new
    // install rather than the one being replaced.
    const versions = await updateAgents();
    await destroyAllSessions();
    res.json({ ok: true, versions });
  } catch (err) {
    console.error('Agent CLI update failed:', (err.stderr || err.message).trim());
    res.status(500).json({ error: (err.stderr || err.message).trim().split('\n').pop() });
  }
});

// ── Volumes ──────────────────────────────────────────────────────────────────
// Podman volumes created by project compose stacks, so the UI can wipe one back
// to a clean slate. Compose recreates a missing named volume (empty) on the
// next `up`, so "delete" doubles as "reset".

const ACTIVE_CONTAINER_STATES = new Set(['running', 'paused', 'restarting', 'stopping']);
const VOLUME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

// volume name -> [{ name, state }] of every container (any state) mounting it.
async function volumeUsers() {
  const users = new Map();
  const { stdout: idsOut } = await execFileAsync('podman', ['ps', '-aq'], { timeout: 30_000 });
  const ids = idsOut.trim().split('\n').filter(Boolean);
  if (ids.length === 0) return users;
  const { stdout } = await execFileAsync('podman', [
    'inspect', '--format',
    '{{.Name}}|{{.State.Status}}|{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}},{{end}}{{end}}',
    ...ids,
  ], { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 }).catch(err => ({ stdout: err.stdout || '' }));
  for (const line of stdout.trim().split('\n').filter(Boolean)) {
    const [name, state, mounts = ''] = line.split('|');
    for (const vol of mounts.split(',').filter(Boolean)) {
      if (!users.has(vol)) users.set(vol, []);
      users.get(vol).push({ name, state });
    }
  }
  return users;
}

async function listVolumes() {
  const { stdout } = await execFileAsync('podman', ['volume', 'ls', '--format', 'json'], { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 });
  // The agent CLI volume is Loop's own, not project data — keep it out of reach.
  const volumes = JSON.parse(stdout.trim() || '[]').filter(v => v.Name !== AGENTS_VOLUME);
  const users = await volumeUsers();
  return volumes.map(v => {
    const project = v.Labels?.['io.podman.compose.project'] || v.Labels?.['com.docker.compose.project'] || null;
    const containers = users.get(v.Name) || [];
    return {
      name: v.Name,
      createdAt: v.CreatedAt,
      project,
      // null when the volume has no compose label, or its project was deleted.
      projectLabel: project ? getProjectLabel(project) : null,
      containers,
      inUse: containers.some(c => ACTIVE_CONTAINER_STATES.has(c.state)),
    };
  }).sort((a, b) => (a.project || '￿').localeCompare(b.project || '￿') || a.name.localeCompare(b.name));
}

app.get('/api/volumes', async (req, res) => {
  try {
    res.json(await listVolumes());
  } catch (err) {
    console.error('Volume list failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Delete one volume. Refused while a running container mounts it (stop the
// project first); stopped containers still referencing it are removed along
// with it (`-f`) — compose recreates them on the next Run anyway.
app.delete('/api/volumes/:name', async (req, res) => {
  const { name } = req.params;
  if (!VOLUME_NAME_RE.test(name)) return res.status(400).json({ error: 'invalid volume name' });
  if (name === AGENTS_VOLUME) return res.status(400).json({ error: 'the agent CLI volume cannot be deleted' });
  try {
    const active = ((await volumeUsers()).get(name) || []).filter(c => ACTIVE_CONTAINER_STATES.has(c.state));
    if (active.length) {
      return res.status(409).json({
        error: `In use by running container${active.length > 1 ? 's' : ''} ${active.map(c => c.name).join(', ')} — stop the project first.`,
      });
    }
    await execFileAsync('podman', ['volume', 'rm', '-f', name], { timeout: 60_000 });
    res.json({ ok: true });
  } catch (err) {
    console.error(`Volume delete failed (${name}):`, err.message);
    res.status(500).json({ error: (err.stderr || err.message).trim() });
  }
});

// SPA fallback. Must stay the last route registered: a GET route added after
// it is never reached and gets index.html instead.
app.get('*', (req, res) => {
  res.sendFile(join(__dirname, '../public/index.html'));
});

const server = createServer(app);
// Node's default 5-minute cap on a whole request would cut off multi-gigabyte
// uploads over a slow link. headersTimeout still guards against stalled clients.
server.requestTimeout = 0;
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  // /api/projects/:id/ws/:type  (type = agent | shell | logs)
  const match = req.url.match(/^\/api\/projects\/([^/]+)\/ws\/([^/]+)$/);
  if (match) {
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, match[1], match[2]));
  } else {
    socket.destroy();
  }
});

wss.on('connection', async (ws, req, projectId, sessionType) => {
  const project = await getProject(projectId);
  if (!project) {
    ws.close(1008, 'project not found');
    return;
  }

  const repoPath = `/data/${projectId}/git`;

  // The agent/shell container bind-mounts repoPath into /project. If the repo
  // dir doesn't exist (e.g. the clone failed or hasn't finished), podman fails
  // with a cryptic "statfs <path>: no such file or directory" that only shows
  // up in the terminal stream. Catch it here so we log it and tell the user.
  if ((sessionType === 'agent' || sessionType === 'shell') && !existsSync(repoPath)) {
    console.error(`[ws] ${projectId}/${sessionType}: repo path ${repoPath} does not exist (clone failed or incomplete); refusing to start session`);
    ws.send(Buffer.from(`\r\n\x1b[31mProject repository is not available at ${repoPath}.\r\nThe clone may have failed or is still in progress — check the server logs.\x1b[0m\r\n`));
    ws.close(1011, 'repo not available');
    return;
  }

  const session = await getOrCreateSession(projectId, sessionType, repoPath);

  if (!session) {
    ws.close(1008, 'unknown session type');
    return;
  }

  const ok = await session.attach(ws);
  if (!ok) {
    ws.close(1011, 'session not available');
  }
});

async function restoreComposeStates() {
  const allProjects = await getProjects();
  for (const p of allProjects) {
    if (!p.hasCompose) continue;
    const repoPath = `/data/${p.id}/git`;
    try {
      const { stdout } = await execFileAsync('podman', ['compose', '-p', p.id, 'ps', '-q'], { cwd: repoPath, env: composeEnv(p.id) });
      if (stdout.trim()) {
        setProjectStatus(p.id, 'running');
        notifyProjectStarted(p.id);
        startLogCapture(p.id, repoPath);
        console.log(`[compose] restored running state for ${p.id}`);
      }
    } catch {
      // compose not available or no containers running
    }
  }
}

startIpcServer((msg) => {
  if (msg.event === 'agent-done' && msg.projectId) {
    broadcastAgentDone(msg.projectId);
  }
  if (msg.event === 'agent-start' && msg.projectId) {
    setAgentBusy(msg.projectId, true);
  }
  // 'image-shared' is the pre-files event name, from a share already in flight.
  if ((msg.event === 'file-shared' || msg.event === 'image-shared') && msg.projectId) {
    const entry = recordSharedFile(msg);
    if (entry) broadcastSharedFile(msg.projectId, entry);
  }
});

try {
  installShareTool();
} catch (err) {
  console.error('[shared-files] failed to install share tool:', err.message);
}

try {
  installCodexConfig();
} catch (err) {
  console.error('[agent-cli] failed to install codex config:', err.message);
}

startCredentialBroker();
writeAgentIndex();

// First start (or the volume was removed): install the agent CLIs in the
// background; sessions opened meanwhile wait for it in getOrCreateSession.
ensureAgents();

// Reclaim podman storage, at startup and then daily: sandbox images no project
// uses any more (edited fragments, deleted projects), then deleted projects'
// compose images and volumes and superseded builds (storage-gc.js).
async function pruneStorage() {
  try {
    const projects = await getProjects();
    await pruneSandboxImages(projects.map(p => `/data/${p.id}/git`));
  } catch (err) {
    console.error('[sandbox] image prune failed:', err.message);
  }
  try {
    // A project counts as deleted only when its row AND its data dir are gone,
    // so an unreadable projects.json (which loads as an empty list) deletes nothing.
    await pruneProjectStorage(id => getProjectLabel(id) !== null || existsSync(`/data/${id}`));
  } catch (err) {
    console.error('[gc] storage prune failed:', err.message);
  }
}
pruneStorage();
setInterval(pruneStorage, 24 * 60 * 60 * 1000).unref();

const PORT = process.env.PORT || 9876;
// In the container, app-entrypoint.sh has already checked the port (via
// init-server.js), but something could grab it during the handover, and running
// the server directly skips that check.
server.on('error', err => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(`[loop] ERROR: port ${PORT} is already in use. Loop binds it on the host (host networking); ` +
    `find the listener with: ss -ltnp 'sport = :${PORT}', then stop it or set PORT in .env.`);
  process.exit(1);
});
server.listen(PORT, () => {
  console.log(`Loop server running on port ${PORT}`);
  //restoreComposeStates().catch(console.error);
});
