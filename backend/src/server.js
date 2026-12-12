import express from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { fileURLToPath } from 'url';
import { dirname, join, extname } from 'path';
import { existsSync, readFileSync } from 'fs';
import { TerminalSession, DirectSession } from './terminal-session.js';
import { sessionSpec, installAgentConfigs, setSandboxApi } from './agent-cli.js';
import { agentsReady, ensureAgents, updateAgents, updateAgentsWhenDue, agentsInstalling } from './agent-toolchain.js';
import { runtime } from './runtime/index.js';
import { stackPlan } from './runtime/k8s/stack-plan.js';
import { quietMs, MAX_QUIET_MINUTES } from './runtime/k8s/stack-sleep.js';
import { isTranslateError } from './runtime/k8s/compose.js';
import {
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
  discardChanges,
  getHistory,
  restoreVersion,
  getChangeSummary,
  setAgentSummary,
  setUserSummary,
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
  setKeepRunning,
  setProjectFolder,
  createFile,
  renameItem,
  deleteItem,
  searchFiles,
  createWorkstream,
  listWorkstreams,
  getWorkstreamIds,
  getProjectLabel,
  getHostPort,
  setProjectAgentCli,
  getAgentCli,
  getAppAccess,
  setAppAccess,
  setAgentSession,
  getAgentAccess,
  setAgentAccess,
  getAgentSession,
  markAgentResume,
  takeAgentResume,
  setHostNetwork,
  AGENT_CLIS,
  anyCloning,
} from './data.js';
import { listTemplates } from './templates.js';
import { getOrCreateWatcher, broadcastStatus, broadcastPorts, broadcastAgentDone, broadcastSharedFile, setAgentBusy, isAgentBusy, anyAgentBusy, noteAgentOutput, notifyProjectStarted, notifyProjectStopped, isProjectStale, destroyWatcher, notifyWorkspaceChanged, broadcastEvent } from './file-watcher.js';
import { installAgentHooks } from './agent-hooks.js';
import {
  installShareTool, storeSharedFile, listSharedFiles, getSharedFile,
  deleteSharedFile, clearSharedFiles, sharedMediaMime, recordShownView,
} from './shared-files.js';
import { storeUpload, deleteUploadBatch, clearUploads } from './uploads.js';
import { startCredentialBroker } from './git-credential-broker.js';
import { getGithubStatus, createRepo, listRepos, listRepoTargets, getCredentialForOwner, removeGithubInstallation } from './git-auth.js';
import { sandboxApiRouter, loadKey, tokenFor, API_PREFIX, MAX_SUMMARY_CHARS, MAX_UPLOAD_BYTES } from './sandbox-api.js';
import { authSettings, createAuth, sessionInfo } from './auth.js';
import { installSandboxClient } from './sandbox-client.js';
import { appUrls } from './app-urls.js';
import { appDomains } from './app-domains.js';
import { resourceHistoryFromEnv } from './resource-history.js';
import { logHistoryFromEnv } from './log-history.js';
import { openBuildLog, latestBuildLog, searchBuildLogs, hasToolsLog, noteBuildLog } from './build-logs.js';
import { mergeBuildLines } from './log-merge.js';
import { createAgentAccess } from './agent-access.js';
import { createMemoryNotices } from './memory-notices.js';
import { createStartStatus, followStart, CLOSE_STOPPED, CLOSE_FAILED, TOOLS_FAILED } from './session-start.js';
import { createMakeRoom, mayStop } from './make-room.js';
import { metrics, serveMetrics } from './metrics.js';
import { createActivity, noteUse, onUse, trackUse, typed } from './activity.js';
import {
  initReleases, deployRelease, stopRelease, releaseSummary, releaseLog, releaseBuild, getReleaseEnv, setReleaseEnv, anyDeploying } from './releases.js';
import { idleMinutes, attachedIdleMinutes, startIdleReaper, unattachedPods, noteActivity, lastActivity, forgetActivity } from './idle-reaper.js';
import { startBuildCapture, startLogCapture, stopLogCapture, getOrCreateBuffer, stripAnsi } from './log-manager.js';

// Publish a project's port mappings to connected clients. Starting a stack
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
      ports = appUrls(projectId, await runtime.stackPorts(projectId, repoPath));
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
      buf.add(`[loop] Published ports: ${ports.map((p) => `${p.url || p.hostPort || '-'}->${p.containerPort}/${p.protocol}`).join(', ')}`);
      return ports;
    }
    // Stop polling if the stack went away (stopped, or the build died).
    if (getProjectStatus(projectId) !== 'running') return ports;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  // Giving up leaves the UI on "starting…" with no other signal, so explain it here.
  buf.add(`[loop] No published ports found after ${Math.round((attempts * intervalMs) / 1000)}s, so the UI will stay on "starting…". A service must publish "\${HOST_PORT}:<port>" (or, with network_mode: host, listen on port \${HOST_PORT} itself, currently ${getHostPort(projectId)}). Container states:`);
  await runtime.logStackState(projectId, buf);
  return [];
}

// Stop everything live for a project id (a project or one of its workstreams)
// before its files are removed.
// Statuses in which a dev stack holds something in the cluster: Stop and
// deleting the project must take it down.
const STACK_UP = ['running', 'asleep'];

async function teardownProject(id, isRunning) {
  await destroyProjectSessions(id);
  stopLogCapture(id);
  destroyWatcher(id);
  notifyProjectStopped(id);
  clearSharedFiles(id);
  clearUploads(id);
  await runtime.cancelStackUp(id, getOrCreateBuffer(id));
  if (isRunning) {
    await runtime.stackDown(id, `/data/${id}/git`).catch(() => {});
  }
  await runtime.releaseDown(id).catch(() => {});
  // Its custom domains would point at a release that no longer exists.
  if (appDomains) {
    await appDomains.detachProject(id).catch(err => console.error(`[domains] detaching ${id}'s domains:`, err.message));
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();

// The sandbox API (sandbox-api.js): what sandboxes call, authenticated by
// their project's token. Mounted ahead of everything else; it parses its own
// bodies (shared files arrive as raw uploads).
const sandboxKey = loadKey(process.env.LOOP_SANDBOX_API_KEY_PATH || '/data/.sandbox-api.key');
setSandboxApi({
  url: runtime.sandboxApiUrl(process.env.PORT || 9876),
  tokenFor: projectId => tokenFor(sandboxKey, projectId),
});
// What ran out of memory, for the user (memory-notices.js).
const memoryNotices = createMemoryNotices({ broadcast: broadcastEvent });
app.use(API_PREFIX, sandboxApiRouter({
  key: sandboxKey,
  onRequest: projectId => noteActivity(projectId),
  onCall: metrics.sandboxCall,
  onEvent: (projectId, event, { session, cli }) => {
    if (session) setAgentSession(projectId, session, cli);
    if (event === 'agent-done') broadcastAgentDone(projectId);
    if (event === 'agent-start') setAgentBusy(projectId, true);
  },
  storeFile: async (projectId, body, meta) => {
    const entry = await storeSharedFile(projectId, body, meta);
    if (entry) broadcastSharedFile(projectId, entry);
    return entry;
  },
  // Nothing but the filters is stored, and nothing goes back to the sandbox.
  showView: (projectId, view) => { broadcastSharedFile(projectId, recordShownView(projectId, view)); },
  // Same answer as the socket broker gives: the instance's GitHub access for
  // that owner. The token only proves the caller is one of this instance's
  // sandboxes; an instance belongs to one user, whose repos they all work on.
  // A lookup that failed (not one that found nothing) throws, so it counts as
  // an error; the sandbox gets {} either way.
  getCredential: async (projectId, { owner }) => {
    let failed = null;
    const cred = await getCredentialForOwner(owner, { onError: (err) => { failed = err; } });
    if (!cred && failed) throw failed;
    return cred;
  },
  onWorkspaceChanged: (projectId, { git }) => notifyWorkspaceChanged(projectId, { git }),
  onSummary: async (projectId, text) => {
    const summary = await setAgentSummary(projectId, text);
    if (summary) broadcastEvent(projectId, 'summary', summary);
    return { applied: !!summary };
  },
  onMemoryKill: (projectId, kill) => {
    console.log(`[memory] ${projectId}/${kill.session}: stopped ${JSON.stringify(kill.name)} (${Math.round(kill.bytes / 2 ** 20)} MiB) near the sandbox's limit`);
    memoryNotices.program(projectId, { ...kill, agentTold: kill.session === 'agent' });
  },
  // The apps' logs and metrics, for the agent (agent-access.js; set up
  // further down, with the sources).
  appLogs: (projectId, o) => agentAccess.logs(projectId, o),
  appMetrics: (projectId, o) => agentAccess.metrics(projectId, o),
}));

// For probes: no login, says nothing.
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

// The optional login check (auth.js, LOOP_AUTH_*): everything below needs a
// valid token. Misconfigured settings stop Loop here rather than run it open.
const auth = createAuth(authSettings());
if (auth) {
  console.log('[auth] requests need a token from', process.env.LOOP_AUTH_ISSUER);
  app.use(auth.middleware);
} else {
  // Without it, any origin may call the API (as before).
  app.use(cors());
}
app.use(trackUse);
app.use(express.json({ limit: '50mb' }));

// Serve built frontend
app.use(express.static(join(__dirname, '../public')));

// Someone is using a page (activity.js; trackUse notes it).
app.post('/api/active', (req, res) => res.status(204).end());

// The script this Loop's pages load: a page running another one is from before
// an update (loop-update-notice.js).
app.get('/api/version', (req, res) => {
  let page = null;
  try { page = readFileSync(join(__dirname, '../public/index.html'), 'utf8').match(/<script[^>]+src="([^"]+)"/)?.[1] ?? null; } catch { /* not built */ }
  res.set('Cache-Control', 'no-store').json({ page });
});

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
    await teardownProject(wsId, ws?.hasCompose && STACK_UP.includes(ws.status));
  }
  await teardownProject(id, project.hasCompose && STACK_UP.includes(project.status));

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
  const { message, all } = req.body;
  if (!message || !message.trim()) return res.status(400).json({ error: 'message is required' });
  const result = await commitChanges(req.params.id, { message, all: all === true });
  if (!result) return res.status(404).json({ error: 'not found' });
  if (!result.ok) return res.status(500).json({ error: result.error });
  broadcastEvent(req.params.id, 'summary', getChangeSummary(req.params.id));
  res.json(result);
});

// The Description of the uncommitted work (docs/summary-view.md).
app.get('/api/projects/:id/summary', (req, res) => {
  const summary = getChangeSummary(req.params.id);
  if (!summary) return res.status(404).json({ error: 'not found' });
  res.json(summary);
});

app.put('/api/projects/:id/summary', (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text : null;
  if (text === null) return res.status(400).json({ error: 'text is required' });
  if (text.length > MAX_SUMMARY_CHARS) return res.status(400).json({ error: `at most ${MAX_SUMMARY_CHARS} characters` });
  const summary = setUserSummary(req.params.id, text);
  if (!summary) return res.status(404).json({ error: 'not found' });
  broadcastEvent(req.params.id, 'summary', summary);
  res.json(summary);
});

// Undo changes: everything since the last commit.
app.post('/api/projects/:id/discard', async (req, res) => {
  const result = await discardChanges(req.params.id);
  if (!result) return res.status(404).json({ error: 'not found' });
  if (!result.ok) return res.status(500).json({ error: result.error });
  broadcastEvent(req.params.id, 'summary', getChangeSummary(req.params.id));
  res.json(result);
});

// The saved versions: the branch's commits, newest first.
app.get('/api/projects/:id/history', async (req, res) => {
  const history = await getHistory(req.params.id, req.query.limit);
  if (!history) return res.status(404).json({ error: 'not found' });
  res.json(history);
});

// Go back to a version, as uncommitted changes.
app.post('/api/projects/:id/restore', async (req, res) => {
  const result = await restoreVersion(req.params.id, req.body?.sha);
  if (!result) return res.status(404).json({ error: 'not found' });
  if (!result.ok) return res.status(result.code || 500).json({ error: result.error });
  broadcastEvent(req.params.id, 'summary', getChangeSummary(req.params.id));
  res.json(result);
});

// Stop a project's dev stack; resolves once it's gone.
async function stopDev(id) {
  setProjectStatus(id, 'stopping');
  broadcastStatus(id, 'stopping');
  notifyProjectStopped(id);
  stopLogCapture(id);
  try {
    // Kill a still-running `up` first: otherwise it outlives the stop (heartbeat
    // and all) and could recreate containers `down` just removed.
    await runtime.cancelStackUp(id, getOrCreateBuffer(id));
    await runtime.stackDown(id, `/data/${id}/git`);
    setProjectStatus(id, 'idle');
    broadcastStatus(id, 'idle');
  } catch (err) {
    console.error(`[compose] down failed for ${id}:`, err.message);
    setProjectStatus(id, 'error');
    broadcastStatus(id, 'error');
    throw err;
  }
}

// A failed start in a few words; the log has the rest.
const startErrorDetail = err => (err.quota ? 'You\'ve reached your resource limit — see Logs'
  : err.capacity ? 'The Loop service is too busy — see Logs' : 'Build failed — see Logs');

app.post('/api/projects/:id/run', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  if (!project.hasCompose) return res.status(400).json({ error: 'no compose file found' });

  const id = req.params.id;
  const repoPath = `/data/${id}/git`;
  // Asleep counts as up: the toggle stops it (Wake starts it).
  const isRunning = STACK_UP.includes(project.status);

  if (project.status === 'stopping') {
    return res.status(409).json({ error: 'stop already in progress' });
  }

  if (isRunning) {
    stopDev(id).catch(() => {});
    res.json({ status: 'stopping' });
  } else {
    setProjectStatus(id, 'running');
    broadcastStatus(id, 'running');
    notifyProjectStarted(id);
    res.json({ status: 'running' });
    const buf = startBuildCapture(id, openBuildLog(id, 'dev'));
    (async () => {
      // Clear anything left over from a prior crashed shutdown.
      await runtime.prepareStackUp(id);
      // Stopped meanwhile: don't start anything.
      if (getProjectStatus(id) !== 'running') return;
      try {
        const logsSince = await runtime.stackUp(id, repoPath, buf);
        startLogCapture(id, repoPath, logsSince);
        publishPorts(id, repoPath);
      } catch (err) {
        buf.endBuild();
        if (err.cancelled) return; // stopped by the user; the stop path owns status
        console.error(`[compose] up failed for ${id}:`, err.message);
        setProjectStatus(id, 'error');
        broadcastStatus(id, 'error', startErrorDetail(err));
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
  const buf = startBuildCapture(id, openBuildLog(id, 'dev'));

  buf.add('[loop] Restart: stopping the existing stack');
  await runtime.cancelStackUp(id, buf);
  try {
    await runtime.stackDown(id, repoPath);
  } catch (downErr) {
    console.error(`[compose] restart/down failed for ${id}:`, downErr.message);
    buf.add(`[loop] Stopping the existing stack failed: ${downErr.message}`);
  }

  (async () => {
    try {
      const logsSince = await runtime.stackUp(id, repoPath, buf);
      startLogCapture(id, repoPath, logsSince);
      // A restart leaves the row 'running', but re-broadcasting clears any build
      // error the UI is still showing from a previous failed run.
      setProjectStatus(id, 'running');
      broadcastStatus(id, 'running');
      publishPorts(id, repoPath);
    } catch (upErr) {
      buf.endBuild();
      if (upErr.cancelled) return; // superseded by a stop/restart; that path owns status
      console.error(`[compose] restart/up failed for ${id}:`, upErr.message);
      setProjectStatus(id, 'error');
      broadcastStatus(id, 'error', startErrorDetail(upErr));
      notifyProjectStopped(id);
    }
  })();
});

app.get('/api/projects/:id/ports', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  try {
    res.json(appUrls(req.params.id, await runtime.stackPorts(req.params.id, `/data/${req.params.id}/git`)));
  } catch {
    res.json([]);
  }
});

// Releases (releases.js): a project's deployed app, apart from Run/Stop.
// Workstreams don't deploy; they merge into their project first.
async function releaseProject(req, res) {
  const project = await getProject(req.params.id);
  if (!project) { res.status(404).json({ error: 'not found' }); return null; }
  if (project.parentId) { res.status(400).json({ error: 'workstreams are not deployed; merge into the project and deploy it' }); return null; }
  return project;
}

const releaseRoute = fn => async (req, res) => {
  if (!await releaseProject(req, res)) return;
  try {
    await fn(req, res);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
};

function notifyRelease(id) {
  releaseSummary(id).then(summary => broadcastEvent(id, 'release', summary)).catch(() => {});
}

app.get('/api/projects/:id/release', releaseRoute(async (req, res) => {
  res.json(await releaseSummary(req.params.id));
}));

// { from?: n } redeploys release n's commit (rollback, or start after a stop).
app.post('/api/projects/:id/release/deploy', releaseRoute(async (req, res) => {
  res.status(202).json(await deployRelease(req.params.id, { from: req.body?.from }));
}));

app.post('/api/projects/:id/release/stop', releaseRoute(async (req, res) => {
  await stopRelease(req.params.id);
  res.json({ ok: true });
}));

// Live output: the last deploy's and the running release's containers', oldest
// first, as [{ time, service, msg }] (service '': the deploy's own lines).
app.get('/api/projects/:id/release/logs', releaseRoute(async (req, res) => {
  const app = await runtime.releaseLogs(req.params.id, 500);
  res.json({ lines: [...releaseLog(req.params.id), ...app].sort((a, b) => Date.parse(a.time) - Date.parse(b.time)) });
}));

// The latest build of the project's tools: { lines: [{ time, service, msg }] }.
app.get('/api/projects/:id/tools-log', async (req, res) => {
  if (!await getProject(req.params.id)) return res.status(404).json({ error: 'not found' });
  res.json({ lines: (latestBuildLog(req.params.id, 'tools')?.lines ?? []).map(l => ({ ...l, service: '' })) });
});

// One release's build output: { lines: [{ time, msg }] }, null when not kept.
app.get('/api/projects/:id/release/:n(\\d+)/build', releaseRoute(async (req, res) => {
  res.json({ lines: releaseBuild(req.params.id, Number(req.params.n)) });
}));

app.get('/api/projects/:id/release/env', releaseRoute(async (req, res) => {
  res.json({ env: getReleaseEnv(req.params.id) });
}));

// Takes effect on the next deploy.
app.put('/api/projects/:id/release/env', releaseRoute(async (req, res) => {
  setReleaseEnv(req.params.id, req.body?.env);
  res.json({ ok: true });
}));

// A project's CPU, memory and network over time, and its apps' own metrics
// (resource-history.js), for the Metrics page. { enabled: false }
// without a metrics source.
const resourceHistory = resourceHistoryFromEnv();
const historyRoute = (path, tag, answer) => app.get(path, async (req, res) => {
  if (!resourceHistory) return res.json({ enabled: false });
  if (!await getProject(req.params.id)) return res.status(404).json({ error: 'no such project' });
  try {
    res.json({ enabled: true, ...await answer(req) });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error(`[${tag}]`, err.message);
    res.status(502).json({ error: 'The resource history isn\'t available right now. Try again in a moment.' });
  }
});
historyRoute('/api/projects/:id/resources', 'resources', req => resourceHistory.project(req.params.id, String(req.query.range || '24h')));
historyRoute('/api/projects/:id/app-metrics', 'app-metrics', req => resourceHistory.appMetrics(req.params.id));
historyRoute('/api/projects/:id/app-metrics/series', 'app-metrics', req => resourceHistory.appMetric(req.params.id, {
  name: String(req.query.name || ''), type: String(req.query.type || ''), kind: String(req.query.kind || ''), range: String(req.query.range || '24h'),
}));

// A project's log history (log-history.js), its apps' past output searched,
// with Loop's own build logs (build-logs.js) among the lines. ?services=a,b:
// those services only (empty: none); ?build=0: no build lines.
// { enabled: false } without a log history service.
const logHistory = logHistoryFromEnv();
const logHistoryRoute = (path, answer) => app.get(path, async (req, res) => {
  if (!logHistory) return res.json({ enabled: false });
  if (!await getProject(req.params.id)) return res.status(404).json({ error: 'no such project' });
  const services = typeof req.query.services === 'string' ? req.query.services.split(',').filter(Boolean) : null;
  const before = Number(req.query.before);
  try {
    res.json({ enabled: true, ...await answer(req.params.id, {
      kind: String(req.query.kind || ''), q: String(req.query.q || ''), range: String(req.query.range || '24h'), services,
      before: Number.isFinite(before) && before > 0 ? before : undefined,
    }, req.query.build !== '0') });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('[log-history]', err.message);
    res.status(502).json({ error: 'The log history isn\'t available right now. Try again in a moment.' });
  }
});
// The history with the build lines among it, as the Logs page and the agent
// (agent-access.js) read it.
async function searchWithBuilds(id, o) {
  const page = await logHistory.search(id, o);
  const { start, end } = logHistory.span(o.range, o.before);
  return mergeBuildLines(page, (from, to) => searchBuildLogs(id, { kind: o.kind, q: o.q, start: from, end: to }), { start, end });
}
logHistoryRoute('/api/projects/:id/log-history', (id, o, build) => (build ? searchWithBuilds(id, o) : logHistory.search(id, o)));
logHistoryRoute('/api/projects/:id/log-history/counts', async (id, o) => ({ chart: await logHistory.counts(id, o) }));

// What the agent may read about its apps (agent-access.js): the release's
// logs and builds only with the user's approval, asked here (agent-permission events) and
// answered with POST …/agent-access/requests/:requestId.
const agentAccess = createAgentAccess({
  logHistory: logHistory && { search: searchWithBuilds }, latestBuild: latestBuildLog,
  resourceHistory, getProject, getAgentAccess, setAgentAccess,
  agentSession: getAgentSession,
  broadcast: broadcastEvent,
  onDecision: metrics.accessDecision,
});
app.get('/api/projects/:id/agent-access', async (req, res) => {
  if (!await getProject(req.params.id)) return res.status(404).json({ error: 'no such project' });
  res.json({ ...getAgentAccess(req.params.id), logs: !!logHistory, metrics: !!resourceHistory, pending: agentAccess.pendingFor(req.params.id) });
});
app.put('/api/projects/:id/agent-access', async (req, res) => {
  if (!await getProject(req.params.id)) return res.status(404).json({ error: 'no such project' });
  const releaseLogs = req.body?.releaseLogs;
  if (releaseLogs !== 'ask' && releaseLogs !== 'always') return res.status(400).json({ error: 'releaseLogs is ask or always' });
  if (releaseLogs === 'ask') agentAccess.endSession(req.params.id);
  res.json(setAgentAccess(req.params.id, { releaseLogs }));
});
app.post('/api/projects/:id/agent-access/requests/:requestId', (req, res) => {
  try {
    agentAccess.answer(req.params.id, req.params.requestId, String(req.body?.decision || ''));
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/projects/:id/memory-notice', (req, res) => {
  memoryNotices.dismiss(req.params.id);
  res.json({ ok: true });
});

// Custom domains for releases (app-domains.js): the ones this Loop may use,
// and attaching one to a project's release. { enabled: false } without a
// domains service.
app.get('/api/domains', async (req, res) => {
  if (!appDomains) return res.json({ enabled: false });
  try {
    res.json({ enabled: true, ...await appDomains.list({ fresh: req.query.fresh === '1' }) });
  } catch (err) {
    console.error('[domains]', err.message);
    res.status(502).json({ error: 'The domains service isn\'t answering. Try again in a moment.' });
  }
});

// { release: projectId | null }
app.put('/api/domains/:name', async (req, res) => {
  if (!appDomains) return res.status(404).json({ error: 'custom domains aren\'t available on this Loop' });
  const release = req.body?.release ?? null;
  if (release !== null) {
    const project = typeof release === 'string' ? await getProject(release) : null;
    if (!project) return res.status(404).json({ error: 'no such project' });
    if (project.parentId) return res.status(400).json({ error: 'workstreams are not deployed; merge into the project and deploy it' });
  }
  try {
    const before = (await appDomains.list()).domains.find(d => d.name === req.params.name)?.release;
    const result = await appDomains.attach(req.params.name, release);
    if (result.error) return res.status(400).json(result);
    for (const id of new Set([before, release].filter(Boolean))) notifyRelease(id);
    res.json(result);
  } catch (err) {
    console.error('[domains]', err.message);
    res.status(502).json({ error: 'The domains service isn\'t answering. Try again in a moment.' });
  }
});

// Who may reach a project's apps: { dev, release }, each { public, allowed }.
app.get('/api/projects/:id/access', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  res.json({ dev: getAppAccess(req.params.id, 'dev'), release: getAppAccess(req.params.id, 'release') });
});

// Applies at once to a running app's Service.
app.put('/api/projects/:id/access/:kind', async (req, res) => {
  const { id, kind } = req.params;
  const result = setAppAccess(id, kind, req.body || {});
  if (result.error) return res.status(result.code).json({ error: result.error });
  const update = kind === 'release' ? runtime.setReleaseAccess(id, result) : runtime.setStackAccess(id, result);
  await update.catch(err => console.error(`[access] ${id}/${kind}: updating the Service failed:`, err.message));
  if (kind === 'release') notifyRelease(id);
  res.json(result);
});

// ── Sleep and wake (LOOP_STACK_SLEEP=1) ─────────────────────────────────────
// Something outside Loop that knows the dev app hasn't been used asks it to
// sleep: its pod goes, its Service stays, and a visit wakes it (that caller
// again, or Wake in the page). Loop refuses when it knows better (whyAwake).
const stackSleepOn = () => process.env.LOOP_STACK_SLEEP === '1';
const wakes = new Map(); // id -> promise of { ready }

// Why a project's dev stack should keep running now, or null. Its terminals
// and agent count, quiet for quietMs (stack-sleep.js quietMs), and so does
// its pod's age.
async function whyAwake(id, quietMs) {
  const project = await getProject(id);
  if (project.keepRunning) return 'Keep running is on';
  if (project.status !== 'running' || runtime.stackStarting(id)) return 'it isn\'t running, or is starting';
  if (isAgentBusy(id)) return 'the agent is working';
  let last = Math.max(lastActivity(id), loopStartedAt);
  for (const t of SANDBOX_TYPES) {
    const s = sessions.get(sessionKey(id, t));
    if (s?.clientCount > 0) return 'a terminal is open';
    if (s) last = Math.max(last, await s.lastActivity());
  }
  if (Date.now() - last < quietMs) return 'its agent or shell was used recently';
  return null;
}

app.post('/api/projects/:id/sleep', async (req, res) => {
  if (!stackSleepOn()) return res.status(404).json({ error: 'not found' });
  const id = req.params.id;
  const project = await getProject(id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const quiet = quietMs(req.body?.quietMinutes, idleMinutes());
  if (quiet === null) return res.status(400).json({ error: `quietMinutes must be a number of minutes, at most ${MAX_QUIET_MINUTES}` });
  if (project.status === 'asleep') return res.json({ status: 'asleep' });
  if (wakes.has(id)) return res.status(409).json({ error: 'it is waking' });
  const why = await whyAwake(id, quiet);
  if (why) return res.status(409).json({ error: why });
  try {
    await runtime.stackSleep(id, { minAgeMs: quiet });
  } catch (err) {
    if (err.status === 409) return res.status(409).json({ error: err.message });
    console.error(`[sleep] ${id}:`, err.message);
    return res.status(500).json({ error: 'Loop couldn\'t put the app to sleep.' });
  }
  // Stopped or restarted meanwhile: that wins (it removed or replaced the pod).
  if (getProjectStatus(id) !== 'running') return res.status(409).json({ error: 'it was stopped or restarted' });
  stopLogCapture(id);
  setProjectStatus(id, 'asleep');
  broadcastStatus(id, 'asleep');
  broadcastPorts(id, []);
  // Where the agent reads too (logs, logs --build), saying what's lost: an app
  // that kept data outside its volumes finds out why here.
  const asleep = '[loop] Asleep: nobody used the app for a while, so its containers were stopped. It starts again on the next visit, from the same images. Anything its containers wrote outside named volumes is lost.';
  getOrCreateBuffer(id).add(asleep);
  noteBuildLog(id, 'dev', asleep);
  console.log(`[sleep] ${id} is asleep`);
  res.json({ status: 'asleep' });
});

// Wake a sleeping dev stack; calls at the same time share one start.
function wakeStack(id) {
  if (wakes.has(id)) return wakes.get(id);
  const repoPath = `/data/${id}/git`;
  const buf = getOrCreateBuffer(id);
  const since = new Date().toISOString();
  const started = Date.now();
  const p = runtime.stackWake(id, {
    onCreated: () => {
      setProjectStatus(id, 'running');
      broadcastStatus(id, 'running');
    },
  }).then(({ ready }) => {
    const woke = `[loop] Woke up in ${Math.round((Date.now() - started) / 100) / 10}s${ready ? '' : ' (its port isn\'t open yet)'}: started again after sleeping, with new containers. What the old ones wrote outside named volumes is gone.`;
    buf.add(woke);
    noteBuildLog(id, 'dev', woke);
    startLogCapture(id, repoPath, since);
    publishPorts(id, repoPath);
    return { ready };
  }).catch((err) => {
    console.error(`[wake] ${id}:`, err.message);
    if (err.status === 409) throw err;
    buf.add(`[loop] Failed to wake: ${err.userMessage ?? err.message}`);
    noteBuildLog(id, 'dev', `[loop] Failed to wake: ${err.userMessage ?? err.message}`);
    setProjectStatus(id, 'error');
    broadcastStatus(id, 'error', startErrorDetail(err));
    throw err;
  }).finally(() => wakes.delete(id));
  wakes.set(id, p);
  return p;
}

app.post('/api/projects/:id/wake', async (req, res) => {
  if (!stackSleepOn()) return res.status(404).json({ error: 'not found' });
  const id = req.params.id;
  const project = await getProject(id);
  if (!project) return res.status(404).json({ error: 'not found' });
  // Running: answer at once, unless Loop went away halfway through a wake.
  if (project.status !== 'asleep' && !wakes.has(id) && !await runtime.stackAsleep(id).catch(() => false)) {
    return project.status === 'running' ? res.json({ status: 'running', ready: true })
      : res.status(409).json({ error: 'it isn\'t asleep' });
  }
  try {
    const { ready } = await wakeStack(id);
    res.json({ status: 'running', ready });
  } catch (err) {
    if (err.status === 409) return res.status(409).json({ error: err.message });
    res.status(err.quota || err.capacity ? 503 : 500).json({ error: startErrorDetail(err), ...(err.quota ? { reason: 'quota' } : err.capacity ? { reason: 'capacity' } : {}) });
  }
});

// Keep running: never put this project's dev stack to sleep. Body: { on }.
app.put('/api/projects/:id/keep-running', (req, res) => {
  const on = setKeepRunning(req.params.id, req.body?.on === true);
  if (on === null) return res.status(404).json({ error: 'not found' });
  res.json({ keepRunning: on });
});

// The stack as the runtime runs it: { ok: true, pod, builds, warnings } or
// { ok: false, error }.
app.get('/api/projects/:id/stack-manifest', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  if (!project.hasCompose) return res.status(400).json({ error: 'no compose file found' });
  const caps = runtime.capabilities();
  const hostNetworkAvailable = caps.hostAccess !== false;
  try {
    const plan = await stackPlan(req.params.id, `/data/${req.params.id}/git`, caps);
    res.json({ ok: true, hostNetworkAvailable, ...plan });
  } catch (err) {
    if (isTranslateError(err) || err.status === 422) return res.json({ ok: false, hostNetworkAvailable, error: err.message });
    sendError(res, err);
  }
});

// Allow (or stop allowing) `network_mode: host` in this project's stack under
// the k8s runtime. Body: { enabled }. Takes effect on the next Run.
app.post('/api/projects/:id/host-network', (req, res) => {
  if (req.body?.enabled === true && runtime.capabilities().hostAccess === false) {
    return res.status(409).json({ error: 'host networking is not available on this Loop' });
  }
  const enabled = setHostNetwork(req.params.id, req.body?.enabled === true);
  if (enabled === null) return res.status(404).json({ error: 'not found' });
  res.json({ hostNetwork: enabled });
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
  if (!result.ok) return res.status(result.conflict ? 409 : 500).json(result);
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
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.ogv': 'video/ogg',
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
  // sendFile serves Range requests, so an <audio> or <video> preview can seek.
  res.sendFile(abs, { dotfiles: 'allow' });
});

// What the agent showed the user (loop-api.js show): files, and Logs or
// Metrics views (`view`: their filters; no file behind them).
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
  const mediaMime = sharedMediaMime(req.params.file);
  if (!mediaMime || req.query.download) res.attachment(shared.name);
  res.setHeader('Content-Type', mediaMime ?? 'application/octet-stream');
  res.setHeader('Content-Security-Policy', 'sandbox');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  // sendFile serves Range requests, so audio and video can seek.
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

// Files the user gives the agent, outside the repo (uploads.js): one file per
// request, its body the file. `batch` from the first answer groups a drop's
// files; `path` is the file's place in the drop.
app.post('/api/projects/:id/attachments', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size < 0) return res.status(411).json({ error: 'Content-Length is required' });
  if (size > MAX_UPLOAD_BYTES) return res.status(413).json({ error: 'That file is larger than 2 GB.' });
  try {
    res.json(await storeUpload(req.params.id, req, { batch: req.query.batch, path: req.query.path, size }));
  } catch (err) {
    // A cancelled upload is the browser hanging up: nothing to report.
    if (!err.status && !req.destroyed) console.error(`[uploads] ${req.params.id}:`, err.message);
    if (!res.headersSent) res.status(err.status || 500).json({ error: err.status ? err.message : 'The upload failed.' });
  }
});

app.delete('/api/projects/:id/attachments/:batch', async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'not found' });
  if (!deleteUploadBatch(req.params.id, req.params.batch)) return res.status(400).json({ error: 'unknown upload' });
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

// Repositories this Loop can clone in an account (?owner=; PAT mode: all
// the token's, or that owner's): { repos: [{ name, fullName, owner, private,
// description, pushedAt, cloneUrl, defaultBranch }] }, newest push first.
app.get('/api/github/repos', async (req, res) => {
  try {
    const result = await listRepos(typeof req.query.owner === 'string' ? req.query.owner : '');
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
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
  const sandbox = await runtime.describeSandbox(repoPath);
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

// Who is signed in (the login token's name and email; user is null without
// a login check) and the account menu's links.
app.get('/api/session', (req, res) => {
  res.json(sessionInfo(req.user ?? null));
});

// GitHub auth status for the settings UI: GitHub App ("app") mode with its
// installations, or PAT fallback ("pat"/"none") mode.
app.get('/api/config/github', async (req, res) => {
  res.json(await getGithubStatus());
});

// Broker mode: stop using an installation the broker lists as removable;
// answers the new status.
app.delete('/api/config/github/installations/:id', async (req, res) => {
  try {
    await removeGithubInstallation(req.params.id);
    res.json(await getGithubStatus());
  } catch (err) {
    res.status(err.status || 502).json({ error: err.status ? err.message : 'GitHub isn\'t reachable right now. Try again in a moment.' });
  }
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
  res.write(`event: tools-log\ndata: ${JSON.stringify({ kept: hasToolsLog(req.params.id) })}\n\n`);
  res.write(`event: agent-busy\ndata: ${JSON.stringify({ busy: isAgentBusy(req.params.id) })}\n\n`);
  res.write(`event: summary\ndata: ${JSON.stringify(getChangeSummary(req.params.id))}\n\n`);
  res.write(`event: memory\ndata: ${JSON.stringify({ notice: memoryNotices.get(req.params.id) })}\n\n`);
  const waiting = agentAccess.pendingFor(req.params.id);
  if (waiting.length) res.write(`event: agent-permission\ndata: ${JSON.stringify({ pending: waiting })}\n\n`);

  getOrCreateWatcher(req.params.id).addClient(res);
});

// Per-project terminal sessions: Map<`${projectId}:${type}`, TerminalSession>
// type is 'agent' | 'shell' | 'logs'
const sessions = new Map();
const SANDBOX_TYPES = ['agent', 'shell'];

function sessionKey(projectId, type) {
  return `${projectId}:${type}`;
}

// tmux session names must not contain colons; use hyphens
function tmuxName(projectId, type) {
  return `loop-${projectId}-${type}`;
}

// How far each sandbox's start is, for its pages (session-start.js).
const startStatus = createStartStatus();
const creating = new Map(); // key -> promise of getOrCreateSession

// The session, started if there isn't one; null if it can't be. Its sandbox may
// still be starting (startStatus).
async function getOrCreateSession(projectId, type, repoPath) {
  const key = sessionKey(projectId, type);
  const existing = sessions.get(key);
  if (existing?.alive) return existing;
  if (existing) { sessions.delete(key); leftPods.changed(); }
  // Several pages connecting at once share one start.
  if (!creating.has(key)) creating.set(key, createSession(projectId, type, repoPath).finally(() => creating.delete(key)));
  return creating.get(key);
}

// A build of the project's tools, for the Logs page.
function openToolsLog(projectId) {
  const log = openBuildLog(projectId, 'tools');
  broadcastEvent(projectId, 'tools-log', { kept: true });
  return { add: (line) => { const msg = stripAnsi(line); if (msg) log.add(msg); }, close: log.close };
}

async function createSession(projectId, type, repoPath) {
  const key = sessionKey(projectId, type);
  if (!SANDBOX_TYPES.includes(type)) return null;
  const counted = metrics.sandboxStart(type);
  const step = (name) => {
    counted.step(name);
    startStatus.set(key, { state: 'starting', step: name, detail: '' });
  };
  step('prepare');
  let resume = null;
  // Why it failed, to the pages. The conversation to resume is kept for the
  // next try.
  const failed = ({ cause, ...status }) => {
    counted.end(cause ?? status.reason);
    if (resume) markAgentResume(projectId);
    startStatus.set(key, { state: 'failed', ...status });
    return null;
  };
  const internal = { reason: 'error', message: 'Loop couldn\'t start the sandbox. Try again in a few minutes.' };

  let command, image, warning, start;
  try {
    await agentsReady(type === 'agent' ? getAgentCli(projectId) : null, () => step('agents'));
    step('prepare');
    // The previous sandbox was killed at its memory limit: the agent's
    // conversation goes on in the new one, and everyone is told.
    const outOfMemory = await runtime.sessionOutOfMemory(projectId, type).catch(() => null);
    if (outOfMemory && type === 'agent') markAgentResume(projectId);
    // After that, or after the agent was stopped (idle, or by the user), pick
    // its conversation back up.
    resume = type === 'agent' ? takeAgentResume(projectId) : null;
    const spec = sessionSpec(type, projectId, runtime.capabilities(), { resume, outOfMemory: !!outOfMemory });
    if (outOfMemory) {
      console.log(`[memory] ${projectId}/${type}: the sandbox was killed at its memory limit; starting a new one`);
      memoryNotices.sandbox(projectId, { session: type, ...outOfMemory, resumed: !!resume });
    }
    // The project's own image when its repo has a .loop/ setup — built first,
    // inside this terminal, if it isn't cached yet.
    ({ command, image, warning, start } = await runtime.sessionCommand({
      projectId, type, repoPath, spec, onStep: step,
      onToolsFailed: (why) => {
        metrics.toolsBuild('no_builder');
        const log = openToolsLog(projectId);
        log.add(`[loop] ${why}`);
        log.add(`[loop] ${TOOLS_FAILED}`);
        log.close();
      },
      notice: outOfMemory ? 'The previous sandbox ran out of memory, so this is a new one. Files in /project are intact.' : '',
    }));
    // The page's memory card already says it.
    if (outOfMemory) warning = warning.split('\n').slice(1).join('\n');
  } catch (err) {
    console.error(`Failed to prepare session for ${projectId}/${type}:`, err.message);
    return failed(internal);
  }

  const cwd = process.env.HOME || '/home/poduser';
  const session = getConfig().terminalMode === 'direct'
    ? new DirectSession({ command, cwd })
    : new TerminalSession({ sessionKey: tmuxName(projectId, type), command, cwd });

  // A destroyed session exits asynchronously, possibly after its replacement
  // was created under the same key — leave the replacement alone.
  // What the session was started on — compared against the current resolution
  // to tell the UI the sandbox is out of date.
  session.sandboxImage = image;
  session.onExit = () => {
    if (sessions.get(key) !== session) return;
    sessions.delete(key); leftPods.changed();
    counted.end('ended'); // unless it was ready
    startStatus.forget(key);
    if (type === 'agent') setAgentBusy(projectId, false);
  };
  if (type === 'agent') session.onOutput = () => noteAgentOutput(projectId);
  session.onInput = (data) => { if (typed(data)) noteUse(); };

  try {
    await session.start();
  } catch (err) {
    console.error(`Failed to start session for ${projectId}/${type}:`, err.message);
    start.done();
    return failed(internal);
  }

  sessions.set(key, session);
  followStart({
    start, warning,
    hasContent: () => session.hasContent(),
    current: () => session.alive && sessions.get(key) === session,
    onStatus: (status) => { counted.step(status.step); startStatus.set(key, status); },
    onBuilt: ok => metrics.toolsBuild(ok ? 'ok' : 'failed'),
    openLog: () => openToolsLog(projectId),
    makeRoom: resources => makeRoom({ resources, projectId }),
  }).then(async (end) => {
    if (!end || sessions.get(key) !== session) return counted.end('cancelled');
    const { attached, ...status } = end;
    if (status.state !== 'failed') {
      counted.end(attached ? 'attached' : 'ready');
      return startStatus.set(key, status);
    }
    const { state, ...why } = status;
    failed(why);
    sessions.delete(key); leftPods.changed();
    await session.destroy({ code: CLOSE_FAILED, reason: 'sandbox did not start' });
  }).catch((err) => {
    console.error(`[sandbox] following ${key}:`, err.message);
    metrics.internalError('start');
    counted.end('error');
    // Better an uncovered terminal than one hidden for good.
    if (sessions.get(key) === session) startStatus.set(key, { state: 'ready', warning: '' });
  });
  return session;
}

// Tear down all live agent/shell sessions (the per-project `claude-inner`
// containers) so they respawn fresh on the next WebSocket reconnect. Used by the
// sandbox restart/rebuild endpoints to pick up image or config changes.
// Pass a session type ('agent' | 'shell' | 'logs') to tear down only those.
async function destroyAllSessions(type) {
  const matches = [...sessions.entries()].filter(([key]) => !type || key.endsWith(`:${type}`));
  for (const [key] of matches) {
    sessions.delete(key); leftPods.changed();
    startStatus.forget(key);
    if (key.endsWith(':agent')) { setAgentBusy(key.slice(0, -':agent'.length), false); agentAccess.endSession(key.slice(0, -':agent'.length)); }
  }
  await Promise.all(matches.map(([, s]) => s.destroy().catch(() => {})));
  await runtime.destroySessions({ type }).catch(err => console.error('[sessions] cleanup failed:', err.message));
}

// Destroy the sessions belonging to one project (agent/shell/logs), or just one
// type of them. The `${projectId}:` prefix (with the colon) ensures e.g. "miner"
// doesn't match "miner-4:agent".
// `stopped`: the user stopped them, so their pages mustn't start them again;
// returns once they're gone, and throws if they can't be removed.
async function destroyProjectSessions(projectId, type, { stopped = false, forRoom = false, idle = false } = {}) {
  const matches = [...sessions.entries()].filter(([key]) =>
    key.startsWith(`${projectId}:`) && (!type || key.endsWith(`:${type}`)));
  for (const [key, session] of matches) {
    sessions.delete(key); leftPods.changed();
    if (stopped) startStatus.set(key, { state: 'stopped', forRoom, idle }); else startStatus.forget(key);
    if (key.endsWith(':agent')) { setAgentBusy(projectId, false); agentAccess.endSession(projectId); }
    await session.destroy(stopped ? { code: CLOSE_STOPPED, reason: 'stopped' } : {}).catch(() => {});
  }
  await runtime.destroySessions({ projectId, type, wait: stopped }).catch((err) => {
    console.error(`[sessions] cleanup failed for ${projectId}:`, err.message);
    if (stopped) throw err;
  });
}

// ── What's running ───────────────────────────────────────────────────────────
// Everything that holds resources, across projects, and the namespace's limits
// if it has any (loop-running-dialog.js).
app.get('/api/running', async (req, res) => {
  try {
    const { items, limits } = await runtime.listRunning();
    res.json({
      limits,
      items: items.map(i => ({
        ...i,
        label: i.projectId && (getProjectLabel(i.projectId) ?? i.projectId),
        ...(i.kind === 'agent' ? { busy: isAgentBusy(i.projectId) } : {}),
      })),
    });
  } catch (err) {
    console.error('[running] list failed:', err.message);
    res.status(500).json({ error: 'Loop couldn\'t list what\'s running. Try again.' });
  }
});

// Stop one of them: { kind, projectId }. Answers once it's gone, so what it
// held is free. An agent resumes its conversation the next time it starts.
app.post('/api/running/stop', async (req, res) => {
  const { kind, projectId } = req.body || {};
  if (!['agent', 'shell', 'dev', 'release', 'buildkit'].includes(kind)) return res.status(400).json({ error: 'unknown kind' });
  try {
    if (kind === 'buildkit') {
      await runtime.stopBuildkit();
      return res.json({ ok: true });
    }
    if (typeof projectId !== 'string' || !(await getProject(projectId))) return res.status(404).json({ error: 'not found' });
    if (kind === 'dev') await stopDev(projectId);
    else if (kind === 'release') await stopRelease(projectId);
    else {
      if (kind === 'agent') markAgentResume(projectId);
      await destroyProjectSessions(projectId, kind, { stopped: true });
    }
    res.json({ ok: true });
  } catch (err) {
    if (!err.status) console.error(`[running] stopping ${projectId ?? ''} ${kind} failed:`, err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'It couldn\'t be stopped. Try again.' });
  }
});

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
// Named volumes of project compose stacks, so the UI can wipe one back to a
// clean slate. A missing named volume is recreated (and reseeded from the
// image) on the next Run, so "delete" doubles as "reset".

const VOLUME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

app.get('/api/volumes', async (req, res) => {
  try {
    res.json(await runtime.listVolumes());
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
  try {
    await runtime.removeVolume(name);
    res.json({ ok: true });
  } catch (err) {
    if (!err.status) console.error(`Volume delete failed (${name}):`, err.message);
    res.status(err.status || 500).json({ error: err.message });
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
  if (!match) return socket.destroy();
  const upgrade = () => wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, match[1], match[2]));
  if (!auth) return upgrade();
  auth.checkUpgrade(req).then(upgrade, err => {
    const status = err.status === 403 ? '403 Forbidden' : '401 Unauthorized';
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
});

wss.on('connection', async (ws, req, projectId, sessionType) => {
  // Starting a session takes a moment (sandbox image check, pod lookup). Keep
  // what the client sends meanwhile — its first resize above all — and replay
  // it once the session is attached, instead of dropping it.
  const early = [];
  const keepEarly = (msg) => early.push(msg);
  ws.on('message', keepEarly);
  const project = await getProject(projectId);
  if (!project) {
    ws.close(1008, 'project not found');
    return;
  }

  const repoPath = `/data/${projectId}/git`;
  const key = sessionKey(projectId, sessionType);
  if (SANDBOX_TYPES.includes(sessionType)) startStatus.join(key, ws);

  // The agent/shell sandbox mounts repoPath at /project. If the repo dir
  // doesn't exist (e.g. the clone failed or hasn't finished), the pod would sit
  // in ContainerCreating with a mount error the user never sees. Catch it here
  // so we log it and tell the user.
  if ((sessionType === 'agent' || sessionType === 'shell') && !existsSync(repoPath)) {
    console.error(`[ws] ${projectId}/${sessionType}: repo path ${repoPath} does not exist (clone failed or incomplete); refusing to start session`);
    // The page tries again on its own: the clone may still be running.
    ws.send(JSON.stringify({ type: 'sandbox', state: 'starting', step: 'repo', detail: '' }));
    ws.close(1011, 'repo not available');
    return;
  }

  const session = await getOrCreateSession(projectId, sessionType, repoPath);

  if (!session) {
    if (startStatus.get(key)?.state === 'failed') ws.close(CLOSE_FAILED, 'sandbox did not start');
    else ws.close(1008, 'unknown session type');
    return;
  }

  const ok = await session.attach(ws);
  ws.off('message', keepEarly);
  noteActivity(projectId);
  ws.on('close', () => noteActivity(projectId));
  if (!ok) {
    ws.close(1011, 'session not available');
    return;
  }
  for (const msg of early) ws.emit('message', msg);
});

async function restoreComposeStates() {
  const allProjects = await getProjects();
  for (const p of allProjects) {
    if (!p.hasCompose) continue;
    const repoPath = `/data/${p.id}/git`;
    try {
      if (await runtime.stackRunning(p.id, repoPath)) {
        setProjectStatus(p.id, 'running');
        notifyProjectStarted(p.id);
        startLogCapture(p.id, repoPath);
        console.log(`[compose] restored running state for ${p.id}`);
      } else if (await runtime.stackAsleep(p.id)) {
        setProjectStatus(p.id, 'asleep');
        notifyProjectStarted(p.id);
        console.log(`[compose] ${p.id} is asleep`);
      }
    } catch {
      // compose not available or no containers running
    }
  }
}

try {
  installSandboxClient();
  installAgentHooks();
  installShareTool();
} catch (err) {
  console.error('[sandbox-api] failed to install the sandbox scripts:', err.message);
}

try {
  installAgentConfigs(runtime.capabilities());
} catch (err) {
  console.error('[agent-cli] failed to install the agent configs:', err.message);
}

startCredentialBroker();
writeAgentIndex();

// First start (or the volume was removed): install the agent CLIs in the
// background; sessions opened meanwhile wait for it in getOrCreateSession.
ensureAgents();
// And keep them up to date, when Loop is used (agent-toolchain.js).
onUse(() => { updateAgentsWhenDue(); });

// Reclaim runtime storage, at startup and then daily: sandbox images no project
// uses any more (edited fragments, deleted projects), then deleted projects'
// images and volumes and superseded builds.
async function pruneStorage() {
  const projects = await getProjects();
  await runtime.pruneStorage({
    repoPaths: projects.map(p => `/data/${p.id}/git`),
    // A project counts as deleted only when its row AND its data dir are gone,
    // so an unreadable projects.json (which loads as an empty list) deletes nothing.
    isLiveProject: id => getProjectLabel(id) !== null || existsSync(`/data/${id}`),
  }).catch(err => console.error('[gc] storage prune failed:', err.message));
}
pruneStorage();
setInterval(pruneStorage, 24 * 60 * 60 * 1000).unref();

const PORT = process.env.PORT || 9876;
// With Loop's pod on the host network (as install.sh runs it), the port can
// already be taken on the host.
server.on('error', err => {
  if (err.code !== 'EADDRINUSE') throw err;
  console.error(`[loop] ERROR: port ${PORT} is already in use. Loop binds it on the host (host networking); ` +
    `find the listener with: ss -ltnp 'sport = :${PORT}', then stop it or set PORT in .env.`);
  process.exit(1);
});
serveMetrics({
  activity: createActivity({
    checks: {
      agent: anyAgentBusy,
      build: () => !runtime.buildkitIdle(),
      app: () => runtime.stacksStarting() || wakes.size > 0,
      deploy: anyDeploying,
      start: () => creating.size > 0 || startStatus.anyStarting(),
      clone: anyCloning,
      agents: agentsInstalling,
    },
    // An agent Loop has no terminal of (nobody opened it since Loop started)
    // shows only in its sandbox's API calls. Those pods are listed only while
    // there may be one (leftPods), so asking runs no kubectl when idle.
    async lastOutput() {
      const times = await Promise.all([...sessions].filter(([key]) => key.endsWith(':agent')).map(([, s]) => s.lastActivity()));
      for (const { projectId, type } of await leftPods.find()) if (type === 'agent') times.push(lastActivity(projectId));
      return Math.max(0, ...times);
    },
  }),
});
server.listen(PORT, () => {
  console.log(`Loop server running on port ${PORT}`);
  // Stacks keep running while Loop restarts; pick their state back up.
  restoreComposeStates().catch(console.error);
  getProjects().then(ps => initReleases({ projectIds: ps.map(p => p.id), notify: notifyRelease })).catch(console.error);
  if (idleMinutes() || attachedIdleMinutes()) {
    startIdleReaper({ minutes: idleMinutes(), attachedMinutes: attachedIdleMinutes(), candidates: idleCandidates, reap: reapSandboxes });
  }
});

// Idle reaping (idle-reaper.js). Sandboxes Loop has a PTY for report attached
// clients and terminal output; pods without one (e.g. after a Loop restart)
// only sandbox API calls. Nothing counts as idle from before Loop started.
const loopStartedAt = Date.now();

// Sandbox pods Loop has no terminal of (idle-reaper.js).
const leftPods = unattachedPods({
  list: () => runtime.listSessions(),
  unattached: ({ projectId, type }) => SANDBOX_TYPES.includes(type) && !sessions.has(sessionKey(projectId, type)),
});

async function idleCandidates() {
  const out = [];
  for (const [key, session] of sessions) {
    const i = key.lastIndexOf(':');
    const projectId = key.slice(0, i);
    if (!SANDBOX_TYPES.includes(key.slice(i + 1))) continue;
    out.push({
      projectId,
      attached: session.clientCount > 0,
      lastActivity: Math.max(await session.lastActivity(), lastActivity(projectId), loopStartedAt),
    });
  }
  for (const { projectId } of await leftPods.find()) {
    out.push({ projectId, attached: false, lastActivity: Math.max(lastActivity(projectId), loopStartedAt) });
  }
  return out;
}

// Making room (make-room.js) when the quota refuses something.
async function activityOf({ kind, projectId }) {
  const session = sessions.get(sessionKey(projectId, kind));
  return {
    kind,
    busy: kind === 'agent' && isAgentBusy(projectId),
    attached: session?.clientCount > 0,
    seen: !!session,
    last: Math.max(session ? await session.lastActivity() : 0, lastActivity(projectId), loopStartedAt),
  };
}

const makeRoom = createMakeRoom({
  onRefused: metrics.quotaRefused,
  onStop: metrics.roomStop,
  onEnd: (outcome) => { metrics.room(outcome); if (outcome === 'error') metrics.internalError('room'); },
  list: () => runtime.listRunning(),
  async candidates(items) {
    const idle = [];
    for (const item of items.filter(i => SANDBOX_TYPES.includes(i.kind))) {
      const a = await activityOf(item);
      if (mayStop(a, Date.now())) idle.push({ ...item, label: getProjectLabel(item.projectId), last: a.last });
    }
    return [
      ...items.filter(i => i.kind === 'buildkit' && runtime.buildkitIdle()),
      ...idle.sort((a, b) => a.last - b.last),
    ];
  },
  async stop(item) {
    if (item.kind === 'buildkit') {
      if (!runtime.buildkitIdle()) return false;
      console.log('[room] stopping the idle image builder');
      await runtime.stopBuildkit();
      return true;
    }
    // Someone may have come back to it since.
    const a = await activityOf(item);
    if (!mayStop(a, Date.now())) return false;
    console.log(`[room] stopping ${item.projectId}'s ${item.kind}, idle for ${Math.round((Date.now() - a.last) / 60_000)} min`);
    if (item.kind === 'agent') markAgentResume(item.projectId);
    await destroyProjectSessions(item.projectId, item.kind, { stopped: true, forRoom: true });
    return true;
  },
});
runtime.setMakeRoom(makeRoom);

// attached: a page is open on it (LOOP_SANDBOX_ATTACHED_IDLE_MINUTES). Its
// terminals then close as stopped, and the page says why and waits for Start
// (reconnecting would start it again).
async function reapSandboxes(projectId, { attached = false } = {}) {
  // Someone may have connected, or typed, since the check.
  const open = SANDBOX_TYPES.some(t => sessions.get(sessionKey(projectId, t))?.clientCount > 0);
  if (open && !attached) return;
  if (attached) {
    if (isAgentBusy(projectId)) return;
    let last = lastActivity(projectId);
    for (const t of SANDBOX_TYPES) {
      const s = sessions.get(sessionKey(projectId, t));
      if (s) last = Math.max(last, await s.lastActivity());
    }
    if (Date.now() - last < attachedIdleMinutes() * 60_000) return;
  }
  const pods = await runtime.listSessions();
  if (sessions.has(sessionKey(projectId, 'agent')) || pods.some(p => p.projectId === projectId && p.type === 'agent')) {
    markAgentResume(projectId);
  }
  for (const type of SANDBOX_TYPES) await destroyProjectSessions(projectId, type, attached ? { stopped: true, idle: true } : {});
  forgetActivity(projectId);
}
