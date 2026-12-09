import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findIdle, idleMinutes, attachedIdleMinutes, unattachedPods, noteActivity, lastActivity, forgetActivity } from '../src/idle-reaper.js';

const MIN = 60_000;

test('idle minutes: off unless set to a positive number', () => {
  assert.equal(idleMinutes({}), 0);
  assert.equal(idleMinutes({ LOOP_SANDBOX_IDLE_MINUTES: '0' }), 0);
  assert.equal(idleMinutes({ LOOP_SANDBOX_IDLE_MINUTES: 'soon' }), 0);
  assert.equal(idleMinutes({ LOOP_SANDBOX_IDLE_MINUTES: '30' }), 30);
  assert.equal(attachedIdleMinutes({}), 0);
  assert.equal(attachedIdleMinutes({ LOOP_SANDBOX_ATTACHED_IDLE_MINUTES: '120' }), 120);
});

test('a project is reaped only when every session is detached and quiet', () => {
  const now = 100 * MIN;
  const idleMs = 30 * MIN;
  const idle = findIdle([
    // quiet, nobody attached: reaped
    { projectId: 'a', attached: false, lastActivity: now - 31 * MIN },
    // attached shell keeps the project's agent too
    { projectId: 'b', type: 'agent', attached: false, lastActivity: now - 90 * MIN },
    { projectId: 'b', type: 'shell', attached: true, lastActivity: now - 90 * MIN },
    // recent output in one session keeps both
    { projectId: 'c', attached: false, lastActivity: now - 90 * MIN },
    { projectId: 'c', attached: false, lastActivity: now - 5 * MIN },
    // not quite long enough
    { projectId: 'd', attached: false, lastActivity: now - 29 * MIN },
  ], { now, idleMs });
  assert.deepEqual(idle, [{ projectId: 'a', attached: false }]);
});

test('with a page open, the longer limit applies, and only when it is set', () => {
  const now = 1000 * MIN;
  const sessions = [
    { projectId: 'open-quiet', attached: true, lastActivity: now - 121 * MIN },
    { projectId: 'open-recent', attached: true, lastActivity: now - 90 * MIN },
    { projectId: 'closed', attached: false, lastActivity: now - 31 * MIN },
  ];
  assert.deepEqual(findIdle(sessions, { now, idleMs: 30 * MIN }), [{ projectId: 'closed', attached: false }]);
  assert.deepEqual(findIdle(sessions, { now, idleMs: 30 * MIN, attachedIdleMs: 120 * MIN }),
    [{ projectId: 'open-quiet', attached: true }, { projectId: 'closed', attached: false }]);
  // Only the open-page limit set: closed pages are left to it alone.
  assert.deepEqual(findIdle(sessions, { now, idleMs: 0, attachedIdleMs: 120 * MIN }), [{ projectId: 'open-quiet', attached: true }]);
});

test('activity only moves forward', () => {
  noteActivity('p', 2000);
  noteActivity('p', 1000);
  assert.equal(lastActivity('p'), 2000);
  forgetActivity('p');
  assert.equal(lastActivity('p'), 0);
});

test('a resumed Claude Code agent gets --resume', async () => {
  const { sessionSpec } = await import('../src/agent-cli.js');
  const fresh = sessionSpec('agent', 'demo');
  assert.ok(!fresh.argv.includes('--resume'));
  const resumed = sessionSpec('agent', 'demo', {}, { resume: '0b9c-11aa' });
  assert.deepEqual(resumed.argv.slice(-2), ['--resume', '0b9c-11aa']);
});

test('pods without a terminal are listed only while one may exist', async () => {
  let pods = [{ projectId: 'a', type: 'agent' }, { projectId: 'b', type: 'agent' }];
  let lists = 0;
  const open = new Set(['b']); // b has a terminal
  const left = unattachedPods({ list: async () => { lists++; return pods; }, unattached: p => !open.has(p.projectId) });
  // At first: listed, and a is found (it stays worth listing while it's there).
  assert.deepEqual((await left.find()).map(p => p.projectId), ['a']);
  assert.deepEqual((await left.find()).map(p => p.projectId), ['a']);
  assert.equal(lists, 2);
  // a reaped: one listing finds none, then nothing is listed.
  pods = pods.filter(p => p.projectId !== 'a');
  assert.deepEqual(await left.find(), []);
  assert.deepEqual(await left.find(), []);
  assert.equal(lists, 3);
  // b's session ends with its pod still there: listed again, and found.
  open.delete('b');
  left.changed();
  assert.deepEqual((await left.find()).map(p => p.projectId), ['b']);
  assert.equal(lists, 4);
  // A session ending during a listing that finds none keeps the next one.
  pods = [];
  const slow = unattachedPods({ list: async () => { lists++; slow.changed(); return []; }, unattached: () => true });
  await slow.find();
  await slow.find();
  assert.equal(lists, 6, 'the change during the first listing counts');
});
