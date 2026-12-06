import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createResourceHistory, promString, resourceHistoryFromEnv } from '../src/resource-history.js';

// A Prometheus-compatible API, faked: answers each query_range by its metric.
function fakeApi(answer) {
  const calls = [];
  const f = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ u, headers: opts.headers });
    const r = answer(u);
    return { ok: (r.status ?? 200) < 300, status: r.status ?? 200, json: async () => r.body };
  };
  f.calls = calls;
  return f;
}
const NOW = 1_700_000_000_000; // a multiple of 600 s
const series = (metric, start, values) => ({ metric, values: values.map(([i, v]) => [start + i * 600, String(v)]) });

test('off unless a URL is set', () => {
  assert.equal(resourceHistoryFromEnv({}), null);
  assert.ok(resourceHistoryFromEnv({ LOOP_METRICS_URL: 'http://m/' }));
});

test('a project\'s history: per kind, gaps as null, network totals, the token as bearer', async () => {
  const fetch = fakeApi(u => {
    const q = u.searchParams.get('query');
    const start = Number(u.searchParams.get('start'));
    const result = q.includes('cpu') ? [series({ kind: 'release' }, start, [[140, 0.25], [144, 0.5]]), series({ kind: 'agent' }, start, [[144, 1]]), series({ kind: 'buildkit' }, start, [[144, 9]])]
      : q.includes('memory') ? [series({ kind: 'release' }, start, [[144, 2 ** 20]])]
      : q.includes('receive') ? [series({}, start, [[144, 100]])]
      : q.includes('restarts') ? [series({ kind: 'release' }, start, [[141, 3]])]
      : q.includes('oom') ? [series({ kind: 'release' }, start, [[141, 1]])]
      : [];
    return { body: { status: 'success', data: { resultType: 'matrix', result } } };
  });
  const h = createResourceHistory({ url: 'http://m/base/', tokenFile: '/tok', fetch, readFile: () => 'tok-1\n', now: () => NOW });
  const r = await h.project('shop--feat', '24h');
  assert.equal(fetch.calls.length, 6);
  const u = fetch.calls[0].u;
  assert.equal(u.origin + u.pathname, 'http://m/base/api/v1/query_range');
  assert.equal(u.searchParams.get('query'), 'sum by (kind) (avg_over_time(loop_cpu_usage_cores{project="shop--feat"}[600s]))');
  assert.equal(u.searchParams.get('step'), '600');
  assert.equal(Number(u.searchParams.get('end')) - Number(u.searchParams.get('start')), 86400);
  assert.equal(fetch.calls[0].headers.Authorization, 'Bearer tok-1');
  assert.equal(r.points, 145);
  assert.equal(r.step, 600_000);
  assert.deepEqual(r.kinds.map(k => k.kind), ['agent', 'release'], 'Loop\'s order; unknown kinds left out');
  const rel = r.kinds[1];
  assert.equal(rel.cpu[140], 0.25);
  assert.equal(rel.cpu[0], null);
  assert.equal(rel.mem[144], 2 ** 20);
  assert.equal(r.kinds[0].mem[144], null, 'no memory series: all null');
  assert.equal(r.net.rx[144], 100);
  assert.equal(rel.restarts[141], 3);
  assert.equal(rel.ooms[141], 1);
  assert.equal(r.kinds[0].restarts[141], null);
  assert.equal(fetch.calls[4].u.searchParams.get('query'), 'sum by (kind) (sum_over_time(loop_container_restarts{project="shop--feat"}[600s]))');
  assert.equal(r.net.tx.length, 145);
  assert.equal(r.since, r.from + 140 * 600_000);
});

test('ranges, an unknown one refused; the project id quoted for PromQL', async () => {
  const fetch = fakeApi(() => ({ body: { status: 'success', data: { result: [] } } }));
  const h = createResourceHistory({ url: 'http://m', fetch, now: () => NOW });
  const r = await h.project('a', '1h');
  assert.equal(r.points, 61);
  assert.equal(r.since, null);
  assert.deepEqual(r.kinds, []);
  await assert.rejects(h.project('a', '1y'), e => e.status === 400);
  assert.equal(promString('x"} or vector(1) or {a="'), '"x\\"} or vector(1) or {a=\\""');
  assert.equal(promString('a\\b'), '"a\\\\b"');
});

test('the source\'s errors become one error', async () => {
  const h = createResourceHistory({ url: 'http://m', fetch: fakeApi(() => ({ status: 503, body: { status: 'error', error: 'store down' } })), now: () => NOW });
  await assert.rejects(h.project('a'), /metrics: store down/);
});
