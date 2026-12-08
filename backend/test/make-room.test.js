import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMakeRoom, choose, mayStop, shortBy, QUIET_MS, QUIET_UNSEEN_MS } from '../src/make-room.js';

const M = 'limits.memory';
const item = (kind, projectId, mem, state = 'running') => ({ kind, projectId, state, uses: { [M]: mem } });

test('who may be stopped: quiet, not at work, and a shell only with no page open', () => {
  const now = 1e12;
  const s = over => ({ kind: 'agent', busy: false, attached: true, seen: true, last: now - QUIET_MS, ...over });
  assert.equal(mayStop(s(), now), true);
  assert.equal(mayStop(s({ busy: true }), now), false);
  assert.equal(mayStop(s({ last: now - QUIET_MS + 1 }), now), false);
  assert.equal(mayStop(s({ kind: 'shell' }), now), false);
  assert.equal(mayStop(s({ kind: 'shell', attached: false }), now), true);
  assert.equal(mayStop(s({ seen: false }), now), false);
  assert.equal(mayStop(s({ seen: false, last: now - QUIET_UNSEEN_MS }), now), true);
});

test('as few as it takes, in order; none if all of them are not enough', () => {
  const b = item('buildkit', null, 4), x = item('agent', 'x', 6), y = item('agent', 'y', 6);
  assert.deepEqual(choose([b, x, y], { [M]: 3 }), [b]);
  assert.deepEqual(choose([b, x, y], { [M]: 5 }), [x], 'the builder is spared when the agent alone will do');
  assert.deepEqual(choose([b, x, y], { [M]: 10 }), [b, x]);
  assert.equal(choose([b, x], { [M]: 11 }), null);
  assert.deepEqual(choose([], {}), []);
  assert.equal(choose([x], { services: 1 }), null);
});

test('what is short: by the limits now, less what is already stopping', () => {
  const r = [{ resource: M, used: 30, limit: 32, needed: 6 }];
  assert.deepEqual(shortBy(r, { items: [], limits: [] }), { [M]: 4 });
  assert.deepEqual(shortBy(r, { items: [], limits: [{ resource: M, used: 28, limit: 32 }] }), { [M]: 2 });
  assert.deepEqual(shortBy(r, { items: [item('agent', 'x', 6, 'stopping')], limits: [] }), {});
});

function cluster(items, { limit = 32, lag = 0, back = [] } = {}) {
  const stopped = [];
  let used = items.reduce((n, i) => n + i.uses[M], 0);
  return {
    stopped, items,
    make: createMakeRoom({
      pollMs: 5, waitMs: 300,
      list: async () => ({ items: [...items], limits: [{ resource: M, used, limit }] }),
      candidates: async list => list.filter(i => ['agent', 'shell', 'buildkit'].includes(i.kind) && !i.active),
      stop: async (i) => {
        if (back.includes(i.projectId)) { i.active = true; return false; }
        stopped.push(i.projectId);
        items.splice(items.indexOf(i), 1);
        setTimeout(() => { used -= i.uses[M]; }, lag);
        return true;
      },
    }),
    start: (i) => { items.push(i); used += i.uses[M]; },
  };
}
const need = n => [{ resource: M, used: 0, limit: 32, needed: n }];

test('makes room, waits for the quota to notice, and leaves apps and the same project alone', async () => {
  const c = cluster([item('agent', 'me', 6), item('dev', 'a', 6), item('release', 'a', 6), item('agent', 'b', 6), item('agent', 'c', 6)], { lag: 40 });
  const said = [];
  assert.equal(await c.make({ resources: need(6), projectId: 'me', say: i => said.push(i.projectId) }), true);
  assert.deepEqual([c.stopped, said], [['b'], ['b']]);
  const full = cluster([item('agent', 'me', 10), item('dev', 'a', 12), item('release', 'a', 10)]);
  assert.equal(await full.make({ resources: need(6), projectId: 'me' }), false);
  assert.deepEqual(full.stopped, []);
});

test('someone came back to the one chosen: the next is taken', async () => {
  const c = cluster([item('agent', 'a', 16), item('agent', 'b', 16)], { back: ['a'] });
  assert.equal(await c.make({ resources: need(6), projectId: 'x' }), true);
  assert.deepEqual(c.stopped, ['b']);
});

test('two starts at once do not count on the same room', async () => {
  const c = cluster([item('agent', 'a', 16), item('agent', 'b', 16)]);
  const one = c.make({ resources: need(16), projectId: 'x' }).then((ok) => { c.start(item('agent', 'x', 16)); return ok; });
  const two = c.make({ resources: need(16), projectId: 'y' });
  assert.deepEqual(await Promise.all([one, two]), [true, true]);
  assert.deepEqual(c.stopped, ['a', 'b']);
});

test('a failure to look is no room, not an error', async () => {
  const make = createMakeRoom({ list: async () => { throw new Error('down'); } });
  assert.equal(await make({ resources: need(1) }), false);
  assert.equal(await make({ resources: [] }), false);
});

test('what happened is reported, for the metrics', async () => {
  const seen = [];
  const report = { onRefused: r => seen.push(r), onStop: k => seen.push(`stop ${k}`), onEnd: o => seen.push(o) };
  let used = 32;
  const a = item('agent', 'a', 16);
  const make = createMakeRoom({
    pollMs: 1, ...report, candidates: async l => l,
    list: async () => ({ items: used > 16 ? [a] : [], limits: [{ resource: M, used, limit: 32 }] }),
    stop: async () => { used -= 16; return true; },
  });
  await make({ resources: need(6) });
  await make({ resources: need(60) });
  await createMakeRoom({ ...report, list: async () => { throw new Error('down'); } })({ resources: need(1) });
  assert.deepEqual(seen, [M, 'stop agent', 'made', M, 'not_enough', M, 'error']);
});
