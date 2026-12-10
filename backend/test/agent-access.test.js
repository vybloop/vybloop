import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentAccess } from '../src/agent-access.js';

function setup({ always = false, waitMs = 1000 } = {}) {
  const projects = { shop: { id: 'shop' }, 'shop--feat': { id: 'shop--feat', parentId: 'shop' } };
  const access = { shop: always ? 'always' : 'ask', 'shop--feat': 'ask' };
  const sessions = { shop: 'conv-1' };
  const events = [];
  const searches = [];
  const metricCalls = [];
  const builds = [];
  const decisions = [];
  let n = 0;
  const a = createAgentAccess({
    logHistory: { search: async (project, o) => { searches.push({ project, ...o }); return { lines: [{ time: 't', msg: 'm', kind: o.kind, service: 'web' }], more: false }; } },
    latestBuild: (project, kind) => {
      builds.push([project, kind]);
      return { n: kind === 'release' ? 4 : null, running: false, lines: [{ time: 't1', msg: 'RUN npm ci' }, { time: 't2', msg: 'npm ERR! missing' }] };
    },
    resourceHistory: {
      project: async (id, range) => { metricCalls.push(['project', id, range]); return { kinds: [] }; },
      appMetrics: async id => { metricCalls.push(['appMetrics', id]); return { names: [] }; },
      appMetric: async (id, o) => { metricCalls.push(['appMetric', id, o.name, o.kind]); return { series: [] }; },
    },
    getProject: async id => projects[id] ?? null,
    getAgentAccess: id => ({ releaseLogs: access[id] }),
    setAgentAccess: (id, v) => { access[id] = v.releaseLogs; },
    agentSession: id => sessions[id],
    broadcast: (projectId, event, data) => events.push({ projectId, event, data }),
    waitMs, newId: () => `r${++n}`, onDecision: d => decisions.push(d),
  });
  return { a, events, searches, metricCalls, builds, access, sessions, decisions };
}
const waitFor = async (cond) => { for (let i = 0; i < 100 && !cond(); i++) await new Promise(r => setTimeout(r, 2)); };

test('dev logs and metrics: no question; a workstream reads its own dev logs, its parent\'s release metrics', async () => {
  const { a, events, searches, metricCalls } = setup();
  const r = await a.logs('shop--feat', { kind: 'dev', q: 'error', range: '6h' });
  assert.equal(r.lines.length, 1);
  assert.deepEqual(searches, [{ project: 'shop--feat', kind: 'dev', q: 'error', range: '6h', before: undefined }]);
  await a.metrics('shop--feat', { what: 'resources', range: '24h' });
  await a.metrics('shop--feat', { what: 'app-metric', name: 'http_requests_total', type: 'counter', kind: 'release' });
  await a.metrics('shop--feat', { what: 'app-metrics', kind: 'dev' });
  assert.deepEqual(metricCalls, [['project', 'shop--feat', '24h'], ['appMetric', 'shop', 'http_requests_total', 'release'], ['appMetrics', 'shop--feat']]);
  assert.ok(!events.some(e => e.event === 'agent-permission'));
  assert.deepEqual(events.filter(e => e.event === 'agent-read').map(e => e.data.what),
    ['dev server logs, last 6h, matching "error"', 'resource history, last 24h', 'app metric http_requests_total (release), last 1h', 'the list of app metrics']);
  await assert.rejects(a.logs('shop', { kind: 'agent' }), { status: 400 });
  await assert.rejects(a.logs('shop', { range: '30d' }), { status: 400 });
  await assert.rejects(a.metrics('shop', { what: 'promql' }), { status: 400 });
});

test('release logs: asked in the UI; once, then asked again; declined; nobody answers', async () => {
  const { a, events, searches, decisions } = setup();
  let p = a.logs('shop', { kind: 'release', range: '1h' });
  await waitFor(() => a.pendingFor('shop').length);
  assert.deepEqual(a.pendingFor('shop').map(x => [x.id, x.what]), [['r1', 'release logs, last 1h']]);
  assert.deepEqual(events.at(-1), { projectId: 'shop', event: 'agent-permission', data: { pending: a.pendingFor('shop') } });
  assert.equal(searches.length, 0, 'nothing read before the answer');
  assert.throws(() => a.answer('shop--feat', 'r1', 'once'), { status: 404 }, 'only from its own project');
  assert.throws(() => a.answer('shop', 'r1', 'yes'), { status: 400 });
  a.answer('shop', 'r1', 'once');
  assert.equal((await p).lines.length, 1);
  assert.deepEqual(searches.at(-1).project, 'shop');
  assert.deepEqual(events.at(-1).event, 'agent-read');

  p = a.logs('shop', { kind: 'release' });
  await waitFor(() => a.pendingFor('shop').length);
  a.answer('shop', 'r2', 'deny');
  await assert.rejects(p, { status: 403, message: /declined/, outcome: 'denied' });
  assert.deepEqual(decisions, ['once', 'deny']);

  const t = setup({ waitMs: 20 });
  await assert.rejects(t.a.logs('shop', { kind: 'release' }), { status: 403, message: /open this project in Loop/, outcome: 'unanswered' });
  assert.deepEqual(t.decisions, ['timeout']);
  assert.deepEqual(t.a.pendingFor('shop'), []);
  assert.deepEqual(t.events.at(-1), { projectId: 'shop', event: 'agent-permission', data: { pending: [] } });
});

test('release logs: "session" lasts for this agent conversation and sandbox; "always" until revoked; a workstream reads its parent\'s', async () => {
  const s = setup();
  const p1 = s.a.logs('shop', { kind: 'release' });
  const p2 = s.a.logs('shop', { kind: 'release', q: 'x' });
  await waitFor(() => s.a.pendingFor('shop').length === 2);
  s.a.answer('shop', 'r1', 'session');
  await Promise.all([p1, p2]); // both through
  await s.a.logs('shop', { kind: 'release' });
  assert.equal(s.a.pendingFor('shop').length, 0);
  // A new conversation: asked again.
  s.sessions.shop = 'conv-2';
  assert.equal(s.a.allowed('shop'), false);
  s.sessions.shop = 'conv-1';
  assert.equal(s.a.allowed('shop'), true);
  s.a.endSession('shop');
  assert.equal(s.a.allowed('shop'), false, 'the sandbox stopped');

  const w = setup();
  const p = w.a.logs('shop--feat', { kind: 'release' });
  await waitFor(() => w.a.pendingFor('shop--feat').length);
  w.a.answer('shop--feat', 'r1', 'always');
  await p;
  assert.equal(w.access['shop--feat'], 'always');
  assert.equal(w.searches.at(-1).project, 'shop', 'the release is the parent\'s');
  assert.equal(w.a.allowed('shop--feat'), true);
  assert.equal(w.a.allowed('shop'), false, 'per row');

  const al = setup({ always: true });
  await al.a.logs('shop', { kind: 'release' });
  assert.ok(!al.events.some(e => e.event === 'agent-permission'));
});

test('the latest build: dev at once, the release\'s asked like its logs, from the parent', async () => {
  const s = setup();
  const dev = await s.a.logs('shop--feat', { build: true });
  assert.deepEqual(dev, { kind: 'dev', q: '', build: { n: null, running: false }, lines: [
    { time: 't1', msg: 'RUN npm ci', kind: 'dev', service: '' }, { time: 't2', msg: 'npm ERR! missing', kind: 'dev', service: '' }] });
  assert.deepEqual(s.builds, [['shop--feat', 'dev']]);
  assert.deepEqual((await s.a.logs('shop', { build: true, q: 'err!' })).lines.map(l => l.msg), ['npm ERR! missing']);
  assert.equal(s.events.at(-1).data.what, 'the latest dev server build\'s log, matching "err!"');
  assert.ok(!s.events.some(e => e.event === 'agent-permission'));

  s.builds.length = 0;
  let p = s.a.logs('shop--feat', { kind: 'release', build: true });
  await waitFor(() => s.a.pendingFor('shop--feat').length);
  assert.equal(s.a.pendingFor('shop--feat')[0].what, 'the latest release build\'s log');
  assert.deepEqual(s.builds, [], 'nothing read before the answer');
  s.a.answer('shop--feat', 'r1', 'once');
  assert.equal((await p).build.n, 4);
  assert.deepEqual(s.builds, [['shop', 'release']]);

  p = s.a.logs('shop', { kind: 'release', build: true });
  await waitFor(() => s.a.pendingFor('shop').length);
  s.a.answer('shop', 'r2', 'deny');
  await assert.rejects(p, { status: 403 });
  assert.equal(s.builds.length, 1);
  assert.equal(s.searches.length, 0);
  await assert.rejects(s.a.logs('shop', { kind: 'agent', build: true }), { status: 400 });
  await assert.rejects(s.a.logs('nope', { build: true }), { status: 404 });
});

test('not configured: a plain 404', async () => {
  const a = createAgentAccess({ logHistory: null, resourceHistory: null, getProject: async () => ({}), getAgentAccess: () => ({}), setAgentAccess: () => {}, broadcast: () => {} });
  await assert.rejects(a.logs('p', {}), { status: 404, message: /--build/ });
  assert.deepEqual(await a.logs('p', { build: true }), { kind: 'dev', q: '', build: null, lines: [] }, 'builds need no log history');
  await assert.rejects(a.metrics('p', {}), { status: 404 });
});
