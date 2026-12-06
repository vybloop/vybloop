import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogHistory, logHistoryFromEnv, PAGE } from '../src/log-history.js';

const NOW = Date.parse('2026-12-06T10:00:00Z');
function client(answer = { status: 200, body: { lines: [{ time: 't', msg: 'm', kind: 'dev', service: 'web', extra: 1 }], more: true } }) {
  const asked = [];
  const h = createLogHistory({
    url: 'http://logs.test/x/', tokenFile: '/tok', readFile: () => 'secret\n', now: () => NOW,
    fetch: async (u, init) => { asked.push({ u: new URL(u), auth: init.headers.Authorization }); return new Response(JSON.stringify(answer.body), { status: answer.status }); },
  });
  return { h, asked };
}

test('log history: off without a URL', () => {
  assert.equal(logHistoryFromEnv({}), null);
  assert.ok(logHistoryFromEnv({ LOOP_LOGS_URL: 'http://x' }));
});

test('log history: asks the service with the range, kind, text and bearer; answers its lines', async () => {
  const { h, asked } = client();
  assert.deepEqual(await h.search('shop', { kind: 'release', q: 'error', range: '6h' }),
    { lines: [{ time: 't', msg: 'm', kind: 'dev', service: 'web' }], more: true });
  const { u, auth } = asked[0];
  assert.equal(u.pathname, '/x/search');
  assert.equal(auth, 'Bearer secret');
  assert.deepEqual(Object.fromEntries(u.searchParams), {
    project: 'shop', start: String(NOW - 6 * 3600_000), end: String(NOW), limit: String(PAGE), kind: 'release', q: 'error',
  });
  // Older: `before` within the range moves the end; outside it is ignored.
  await h.search('shop', { before: NOW - 1000 });
  assert.equal(asked[1].u.searchParams.get('end'), String(NOW - 1000));
  await h.search('shop', { before: NOW - 30 * 86400_000 });
  assert.equal(asked[2].u.searchParams.get('end'), String(NOW));
});

test('log history: notices, off, manage link (http only); refusals and failures', async () => {
  let { h } = client({ status: 200, body: { lines: [], more: false, off: true, notice: 'Off.', manageUrl: 'https://acct.example/logs' } });
  assert.deepEqual(await h.search('p'), { lines: [], more: false, notice: 'Off.', off: true, manageUrl: 'https://acct.example/logs' });
  ({ h } = client({ status: 200, body: { lines: [], manageUrl: 'javascript:alert(1)' } }));
  assert.deepEqual(await h.search('p'), { lines: [], more: false });
  await assert.rejects(h.search('p', { kind: 'agent' }), { status: 400 });
  await assert.rejects(h.search('p', { range: '30d' }), { status: 400 });
  ({ h } = client({ status: 429, body: { error: 'Too many searches.' } }));
  await assert.rejects(h.search('p'), { status: 400, message: 'Too many searches.' });
  ({ h } = client({ status: 503, body: { error: 'down' } }));
  await assert.rejects(h.search('p'), e => e.status === undefined && /down/.test(e.message));
});
