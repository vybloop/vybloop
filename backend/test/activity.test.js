import './setup.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { _reset, createActivity, noteUse, trackUse, typed } from '../src/activity.js';
import { createMetrics, serveMetrics } from '../src/metrics.js';

const T = 1e12;
beforeEach(_reset);

test('what counts as typing: keys, pastes and the mouse, not what a terminal answers by itself', () => {
  for (const s of ['a', '\r', '\x1b', '\x1b[A', '\x1b[200~hi\x1b[201~', '\x03', '\x1b[<0;3;4M', '\x0cx']) assert.equal(typed(s), true, JSON.stringify(s));
  for (const s of ['', '\x0c', '\x1b[I', '\x1b[O', '\x1b[12;40R', '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[?2026;2$y', '\x1b]11;rgb:0000/0000/0000\x1b\\', '\x1b]10;rgb:ff/ff/ff\x07', '\x1bP>|xterm.js(5.5.0)\x1b\\']) {
    assert.equal(typed(s), false, JSON.stringify(s));
  }
});

test('quiet since the last use, agent output or start, whichever is latest; busy with what is under way', async () => {
  let out = 0, now = T + 600_000;
  const on = new Set();
  const activity = createActivity({ startedAt: T, now: () => now, lastOutput: async () => out, checks: { agent: () => on.has('agent'), build: () => on.has('build') } });
  assert.deepEqual(await activity(), { busy: [], quietSeconds: 600 });
  noteUse(T + 100_000);
  assert.equal((await activity()).quietSeconds, 500);
  noteUse(T + 50_000); // older: no change
  out = T + 400_000;
  on.add('build');
  assert.deepEqual(await activity(), { busy: ['build'], quietSeconds: 200 });
});

test('requests that change something count as use, and as busy until they end; reads never', async () => {
  const activity = createActivity({ startedAt: 0, lastOutput: async () => 0, checks: {} });
  const call = (method, path) => { const res = new EventEmitter(); trackUse({ method, path }, res, () => {}); return res; };
  call('GET', '/api/projects');
  assert.ok((await activity()).quietSeconds > 1e6);
  call('POST', '/api/active');
  assert.deepEqual(await activity(), { busy: [], quietSeconds: 0 });
  const upload = call('POST', '/api/projects/x/files');
  assert.deepEqual((await activity()).busy, ['request']);
  upload.emit('close');
  assert.deepEqual((await activity()).busy, []);
});

test('asking a dev stack to sleep or wake is busy while under way, but not use', async () => {
  _reset();
  const activity = createActivity({ startedAt: 0, lastOutput: async () => 0, checks: {} });
  const call = (method, path) => { const res = new EventEmitter(); trackUse({ method, path }, res, () => {}); return res; };
  for (const what of ['sleep', 'wake']) {
    const req = call('POST', `/api/projects/x/${what}`);
    assert.deepEqual((await activity()).busy, ['request']);
    req.emit('close');
    const a = await activity();
    assert.deepEqual(a.busy, []);
    assert.ok(a.quietSeconds > 1e6, `${what}: still quiet`);
  }
  // Other requests about a project still are.
  call('POST', '/api/projects/x/run').emit('close');
  assert.equal((await activity()).quietSeconds, 0);
});

test('served on the metrics port; no answer rather than a wrong one', async () => {
  let fail = false;
  const server = serveMetrics({ port: '0', m: createMetrics(), activity: async () => { if (fail) throw new Error('kubectl'); return { busy: [], quietSeconds: 3 }; } });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/activity`;
  assert.deepEqual(await (await fetch(url)).json(), { busy: [], quietSeconds: 3 });
  fail = true;
  assert.equal((await fetch(url)).status, 503);
  server.close();
});
