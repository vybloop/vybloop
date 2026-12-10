// The sandbox API: how processes inside a sandbox (hook scripts, the
// agent's loop-api.js, the git credential helper, the workspace watcher) talk to Loop. Plain
// HTTP to Loop's own server under /sandbox-api/v1, so it works wherever the
// sandbox runs: another pod, another node, under a sandboxed runtime such as
// gVisor (where Unix sockets on a shared volume don't connect across pods and
// inotify doesn't see other pods' writes), or on another machine.
//
// Every request carries a bearer token that names one project. The project an
// event, file or credential request is about is taken from the token, never
// from the request, so a sandbox can only act for its own project.
//
// Tokens are an HMAC of the project id under a key kept in Loop's state
// directory, so they survive Loop restarts (sandbox pods do too) without
// being stored anywhere. Sandboxes get theirs through a Secret (see
// runtime/k8s/sessions.js), never inline in a pod spec.
//
//   POST /sandbox-api/v1/events             { event: "agent-start" | "agent-done", session?, cli? }
//                                           session: the agent's conversation id, if it has one
//   POST /sandbox-api/v1/files?name=&caption=   body: the file (octet-stream)
//   POST /sandbox-api/v1/show               { what: "logs" | "metrics", kind, range, q, name, caption }
//                                           open that view for the user (nothing in it comes back)
//   POST /sandbox-api/v1/git-credential     { host, owner } -> { username, password } | {}
//   POST /sandbox-api/v1/workspace-changed  { git: bool }   something under /project changed
//   POST /sandbox-api/v1/summary            { text }   the agent's description of the uncommitted
//                                           work (docs/summary-view.md)
//   POST /sandbox-api/v1/memory-kill        { session, name, processes, bytes, used, limit }
//                                           the memory guard stopped a program (sandbox/loop-memory.cjs)
//   POST /sandbox-api/v1/app-logs           { kind, q, range, before } -> the apps' log history,
//                                           or { kind, q, build: true } -> the latest build's log
//                                           (agent-access.js: the release's only once the user allows it)
//   POST /sandbox-api/v1/app-metrics        { what, range, name, type, kind } -> resource and app metrics
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import express from 'express';

export const API_PREFIX = '/sandbox-api/v1';

// Largest file `show` may upload. Matches the shared-files store's
// per-project cap: anything bigger would evict everything else anyway.
export const MAX_UPLOAD_BYTES = 2 * 1024 ** 3;

const EVENTS = new Set(['agent-start', 'agent-done']);
export const MAX_SUMMARY_CHARS = 4000;
const SESSION_ID = /^[A-Za-z0-9-]{1,100}$/;
const CLI_ID = /^[a-z]{1,20}$/;

// The signing key: LOOP_SANDBOX_API_KEY if set (base64), else a random key
// generated once and kept at `path`.
export function loadKey(path) {
  if (process.env.LOOP_SANDBOX_API_KEY) return Buffer.from(process.env.LOOP_SANDBOX_API_KEY, 'base64');
  if (existsSync(path)) return Buffer.from(readFileSync(path, 'utf8').trim(), 'base64');
  const key = randomBytes(32);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, key.toString('base64'), { mode: 0o600 });
  return key;
}

function mac(key, projectId) {
  return createHmac('sha256', key).update(`sandbox-api:${projectId}`).digest('base64url');
}

// `<projectId>.<mac>`. Project ids are slugs ([a-z0-9-]), so the first '.'
// splits them unambiguously.
export function tokenFor(key, projectId) {
  return `${projectId}.${mac(key, projectId)}`;
}

// The project a token is valid for, or null.
export function verifyToken(key, token) {
  if (typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const projectId = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(mac(key, projectId));
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  return projectId;
}

// What each path is called in onCall's reports.
const CALL_OF = {
  '/events': 'event', '/files': 'show_file', '/show': 'show_view', '/git-credential': 'git_credential',
  '/workspace-changed': 'workspace_changed', '/summary': 'summary', '/memory-kill': 'memory_kill',
  '/app-logs': 'logs', '/app-metrics': 'metrics',
};
// How a call ended, from its status when the handler didn't say.
const outcomeOfStatus = status => (status < 400 ? 'ok' : status === 401 ? 'unauthorized' : status === 403 ? 'denied'
  : status === 404 ? 'off' : status < 500 ? 'usage' : status === 502 ? 'unavailable' : 'error');

// The Express router. Handlers (all may be async):
//   onRequest(projectId)                        optional; on every authenticated request
//   onCall(call, outcome, seconds)              optional; every request once answered (or
//                                               'gone', when the caller hung up first): which
//                                               call (CALL_OF, logs_build, other) and how it
//                                               ended (outcomeOfStatus, or what the handler set)
//   onEvent(projectId, event, { session, cli })   the conversation's id and whose it is
//   storeFile(projectId, readable, { name, caption, size }) -> entry | null
//   showView(projectId, { what, kind, range, q, name, caption })   throws with .status 400
//   getCredential(projectId, { host, owner }) -> { username, password } | null
//   onWorkspaceChanged(projectId, { git })
//   onSummary(projectId, text) -> { applied }   optional
//   onMemoryKill(projectId, { session: agent | shell, name, processes, bytes, used, limit })
//   appLogs(projectId, body), appMetrics(projectId, body)   optional; errors
//                                               with .status are answered with it, and their
//                                               .outcome, if any, is what onCall gets
export function sandboxApiRouter({ key, onRequest, onCall, onEvent, storeFile, showView, getCredential, onWorkspaceChanged, onSummary, onMemoryKill, appLogs, appMetrics }) {
  const router = express.Router();

  if (onCall) {
    router.use((req, res, next) => {
      const begun = Date.now();
      const path = req.path;
      res.on('close', () => {
        const call = path === '/app-logs' && req.body?.build === true ? 'logs_build' : CALL_OF[path] ?? 'other';
        const outcome = res.writableFinished ? res.locals.outcome ?? outcomeOfStatus(res.statusCode) : 'gone';
        try { onCall(call, outcome, (Date.now() - begun) / 1000); } catch (err) { console.error('[sandbox-api] onCall:', err.message); }
      });
      next();
    });
  }

  router.use((req, res, next) => {
    const auth = req.get('authorization') || '';
    const projectId = auth.startsWith('Bearer ') ? verifyToken(key, auth.slice(7).trim()) : null;
    if (!projectId) return res.status(401).json({ error: 'invalid sandbox token' });
    req.sandboxProject = projectId;
    onRequest?.(projectId);
    next();
  });

  const json = express.json({ limit: '64kb' });
  // Express 4 doesn't catch rejected promises from handlers.
  const safe = fn => (req, res) => Promise.resolve(fn(req, res)).catch(err => {
    console.error(`[sandbox-api] ${req.path}:`, err.message);
    if (!res.headersSent) res.status(500).json({ error: 'internal error' });
  });

  router.post('/events', json, safe(async (req, res) => {
    const event = req.body?.event;
    if (!EVENTS.has(event)) return res.status(400).json({ error: `unknown event: ${event}` });
    const session = typeof req.body?.session === 'string' && SESSION_ID.test(req.body.session)
      ? req.body.session : undefined;
    const cli = typeof req.body?.cli === 'string' && CLI_ID.test(req.body.cli) ? req.body.cli : undefined;
    await onEvent(req.sandboxProject, event, { session, cli });
    res.status(204).end();
  }));

  router.post('/files', safe(async (req, res) => {
    const size = Number(req.get('content-length'));
    if (!Number.isFinite(size)) return res.status(411).json({ error: 'Content-Length required' });
    if (size > MAX_UPLOAD_BYTES) return res.status(413).json({ error: 'file too large' });
    const name = String(req.query.name || '').slice(0, 255);
    const caption = String(req.query.caption || '').slice(0, 500);
    if (!name) return res.status(400).json({ error: 'name required' });
    const entry = await storeFile(req.sandboxProject, req, { name, caption, size });
    if (!entry) return res.status(400).json({ error: 'file not stored' });
    res.status(201).json(entry);
  }));

  router.post('/show', json, safe(async (req, res) => {
    const str = k => (typeof req.body?.[k] === 'string' ? req.body[k].slice(0, 500) : undefined);
    try {
      await showView(req.sandboxProject, { what: str('what'), kind: str('kind'), range: str('range'), q: str('q'), name: str('name'), caption: str('caption') });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      throw err;
    }
    res.status(204).end();
  }));

  router.post('/git-credential', json, safe(async (req, res) => {
    const host = String(req.body?.host || '');
    const owner = String(req.body?.owner || '');
    let cred = null;
    res.locals.outcome = 'none';
    try {
      cred = await getCredential(req.sandboxProject, { host, owner });
    } catch (err) {
      console.error('[sandbox-api] credential lookup failed:', err.message);
      res.locals.outcome = 'error';
    }
    if (cred) res.locals.outcome = 'ok';
    res.json(cred || {});
  }));

  router.post('/workspace-changed', json, safe(async (req, res) => {
    await onWorkspaceChanged(req.sandboxProject, { git: !!req.body?.git });
    res.status(204).end();
  }));

  router.post('/summary', json, safe(async (req, res) => {
    if (!onSummary) return res.status(404).json({ error: 'not available on this Loop' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'text is required' });
    if (text.length > MAX_SUMMARY_CHARS) return res.status(400).json({ error: `at most ${MAX_SUMMARY_CHARS} characters` });
    const answer = await onSummary(req.sandboxProject, text);
    if (!answer?.applied) res.locals.outcome = 'not_applied';
    res.json(answer);
  }));

  router.post('/memory-kill', json, safe(async (req, res) => {
    const b = req.body || {};
    const n = k => (Number.isFinite(b[k]) && b[k] >= 0 ? b[k] : 0);
    const name = String(b.name || '').replace(/[^\x20-\x7e]/g, '').slice(0, 60) || 'a program';
    await onMemoryKill?.(req.sandboxProject, { session: b.session === 'shell' ? 'shell' : 'agent', name, processes: n('processes'), bytes: n('bytes'), used: n('used'), limit: n('limit') });
    res.status(204).end();
  }));

  // Reads for the agent: a 4xx error's message is for it to act on.
  const read = fn => safe(async (req, res) => {
    if (!fn) return res.status(404).json({ error: 'not available on this Loop' });
    const b = req.body || {};
    const str = (k, max = 200) => (typeof b[k] === 'string' ? b[k].slice(0, max) : undefined);
    try {
      res.json(await fn(req.sandboxProject, {
        kind: str('kind'), q: str('q'), range: str('range'), what: str('what'), name: str('name'), type: str('type'),
        before: Number.isFinite(b.before) ? b.before : undefined,
        ...(b.build === true ? { build: true } : {}),
      }));
    } catch (err) {
      if (err.outcome) res.locals.outcome = err.outcome;
      if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: err.message });
      console.error(`[sandbox-api] ${req.path}:`, err.message);
      res.status(502).json({ error: 'not available right now; try again in a moment' });
    }
  });
  router.post('/app-logs', json, read(appLogs));
  router.post('/app-metrics', json, read(appMetrics));

  return router;
}
