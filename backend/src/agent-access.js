// What a project's agent may read about its running apps, through the
// sandbox API (loop-api.js logs / metrics): their log history
// (log-history.js, with Loop's build lines among it), their latest build's
// log (build-logs.js, with or without a log history) and resource and app
// metrics (resource-history.js).
//
//   - Metrics and the dev server's logs and builds: answered at once. The dev
//     server is the agent's own work and private unless the user opened it up.
//   - The release's logs and builds: only with the user's say-so, asked in Loop's UI
//     (never in the sandbox, where the agent controls everything). Releases
//     serve real users, so their logs hold those users' data and text anyone
//     on the internet can put there (request paths, form fields), which an
//     agent reading it could take as instructions. Its builds run with the
//     release's .env, which no sandbox can read, and can print it. The user
//     answers once,
//     for this agent session, or always for this project (revocable).
//
// A project only ever reads its own: dev logs are the row's own, release
// logs and metrics those of the project it belongs to (a workstream's
// parent: workstreams don't deploy). Every read is announced to the UI
// (`agent-read`), so the user sees what the agent looked at.
import { randomBytes } from 'crypto';
import { RANGES as LOG_RANGES } from './log-history.js';
import { RANGES as METRIC_RANGES } from './resource-history.js';

export const APPROVAL_WAIT_MS = 120_000;
export const DECISIONS = ['once', 'session', 'always', 'deny'];

// outcome: what the sandbox API counts the call as (metrics.js), when not its status's.
const fail = (status, message, outcome) => Object.assign(new Error(message), { status, ...(outcome ? { outcome } : {}) });

// deps:
//   logHistory, resourceHistory     null when not configured
//   latestBuild(id, kind)           latestBuildLog()
//   getProject(id), getAgentAccess(id), setAgentAccess(id, access)
//   agentSession(id)                the agent's conversation id, if any
//   broadcast(projectId, event, data)   to the project's open pages
//   onDecision(decision)            optional; how each request asked about ended
//                                   (DECISIONS or 'timeout')
export function createAgentAccess({
  logHistory, resourceHistory, latestBuild = () => null, getProject, getAgentAccess, setAgentAccess, agentSession = () => undefined,
  broadcast, onDecision = () => {}, waitMs = APPROVAL_WAIT_MS, newId = () => randomBytes(8).toString('hex'),
}) {
  // projectId -> the agent session a "session" grant was given in.
  const grants = new Map();
  // id -> { id, projectId, what, at, resolve, timer }
  const pending = new Map();

  const sessionOf = id => agentSession(id) ?? '';
  const allowed = id => getAgentAccess(id).releaseLogs === 'always'
    || (grants.has(id) && grants.get(id) === sessionOf(id));

  function view(p) {
    return { id: p.id, what: p.what, at: p.at, expiresAt: p.at + waitMs };
  }

  // Ask the user; resolves with their decision, or 'timeout'.
  function ask(projectId, what) {
    return new Promise(resolve => {
      const id = newId();
      const p = { id, projectId, what, at: Date.now(), resolve };
      p.timer = setTimeout(() => settle(p, 'timeout'), waitMs);
      pending.set(id, p);
      broadcast(projectId, 'agent-permission', { pending: pendingFor(projectId) });
    });
  }

  function settle(p, decision) {
    if (!pending.delete(p.id)) return;
    clearTimeout(p.timer);
    onDecision(decision);
    p.resolve(decision);
    broadcast(p.projectId, 'agent-permission', { pending: pendingFor(p.projectId) });
  }

  function pendingFor(projectId) {
    return [...pending.values()].filter(p => p.projectId === projectId).map(view);
  }

  // The user's answer from Loop's UI. "session" and "always" also let every
  // other request of this project that's waiting through.
  function answer(projectId, requestId, decision) {
    if (!DECISIONS.includes(decision)) throw fail(400, `decision is one of ${DECISIONS.join(', ')}`);
    const p = pending.get(requestId);
    if (!p || p.projectId !== projectId) throw fail(404, 'That request is no longer waiting.');
    if (decision === 'always') setAgentAccess(projectId, { releaseLogs: 'always' });
    if (decision === 'session') grants.set(projectId, sessionOf(projectId));
    settle(p, decision);
    if (decision === 'session' || decision === 'always') {
      for (const other of [...pending.values()]) if (other.projectId === projectId) settle(other, decision);
    }
  }

  // The agent's sandbox stopped: a session grant ends with it.
  function endSession(projectId) {
    grants.delete(projectId);
  }

  function describe(o) {
    return `${o.kind === 'release' ? 'release' : 'dev server'} logs, last ${o.range}${o.q ? `, matching "${o.q}"` : ''}`;
  }

  // Nothing of the release's is read before this returns.
  async function approve(projectId, what) {
    if (allowed(projectId)) return;
    const decision = await ask(projectId, what);
    if (decision === 'deny') throw fail(403, 'The user declined access to the release logs. Don\'t ask again unless they tell you to.', 'denied');
    if (decision === 'timeout') throw fail(403, 'Nobody approved access to the release logs in Loop in time. Ask the user to open this project in Loop and approve the request there, then try again.', 'unanswered');
  }

  // The latest build's log, whole and oldest first (it's at most 1 MB):
  // { kind, build: { n, running } | null, lines }.
  async function buildLog(projectId, { kind, q }) {
    const project = await getProject(projectId);
    if (!project) throw fail(404, 'no such project');
    const what = `the latest ${kind === 'release' ? 'release' : 'dev server'} build's log${q ? `, matching "${q}"` : ''}`;
    if (kind === 'release') await approve(projectId, what);
    const found = latestBuild(kind === 'release' ? project.parentId || projectId : projectId, kind);
    if (!found) return { kind, q, build: null, lines: [] };
    const want = q.toLowerCase();
    const lines = found.lines.filter(l => l.msg.toLowerCase().includes(want)).map(l => ({ ...l, kind, service: '' }));
    broadcast(projectId, 'agent-read', { what, lines: lines.length, at: Date.now() });
    return { kind, q, build: { n: found.n, running: found.running }, lines };
  }

  // build: the latest build's log instead of the history.
  async function logs(projectId, { kind = 'dev', q = '', range = '1h', before, build = false } = {}) {
    if (kind !== 'dev' && kind !== 'release') throw fail(400, 'kind is dev or release');
    if (build) return buildLog(projectId, { kind, q });
    if (!logHistory) throw fail(404, 'This Loop has no log history; only builds can be read (logs --build).');
    if (!LOG_RANGES[range]) throw fail(400, `range is one of ${Object.keys(LOG_RANGES).join(', ')}`);
    const project = await getProject(projectId);
    if (!project) throw fail(404, 'no such project');
    const what = describe({ kind, q, range });
    if (kind === 'release') await approve(projectId, what);
    const target = kind === 'release' ? project.parentId || projectId : projectId;
    const out = await logHistory.search(target, { kind, q, range, before });
    broadcast(projectId, 'agent-read', { what, lines: out.lines.length, at: Date.now() });
    return { kind, range, q, ...out };
  }

  async function metrics(projectId, { what = 'resources', range = '1h', name = '', type = '', kind = 'release' } = {}) {
    if (!resourceHistory) throw fail(404, 'This Loop has no metrics.');
    if (!METRIC_RANGES[range]) throw fail(400, `range is one of ${Object.keys(METRIC_RANGES).join(', ')}`);
    const project = await getProject(projectId);
    if (!project) throw fail(404, 'no such project');
    let out;
    if (what === 'resources') {
      // Resources are per row (a workstream's own sandbox and dev server).
      out = await resourceHistory.project(projectId, range);
    } else if (what === 'app-metrics') {
      out = await resourceHistory.appMetrics(kind === 'release' ? project.parentId || projectId : projectId);
    } else if (what === 'app-metric') {
      out = await resourceHistory.appMetric(kind === 'release' ? project.parentId || projectId : projectId, { name, type, kind, range });
    } else {
      throw fail(400, 'what is resources, app-metrics or app-metric');
    }
    broadcast(projectId, 'agent-read', { what: what === 'resources' ? `resource history, last ${range}` : what === 'app-metric' ? `app metric ${name} (${kind}), last ${range}` : 'the list of app metrics', at: Date.now() });
    return out;
  }

  return { logs, metrics, answer, endSession, pendingFor, allowed };
}
