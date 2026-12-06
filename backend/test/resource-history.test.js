import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createResourceHistory, promString, resourceHistoryFromEnv, metricCatalog } from '../src/resource-history.js';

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

test('app metrics: the catalog, targets and their limits, one metric per kind with the rest summed', async () => {
  assert.deepEqual(metricCatalog(['orders_total', 'queue_depth', 'req_seconds_bucket', 'req_seconds_sum', 'req_seconds_count', 'jobs_count', 'loop_cpu_usage_cores', 'scrape_series_current', 'up', 'exported_up']), [
    { name: 'jobs_count', type: 'counter' }, { name: 'orders_total', type: 'counter' }, { name: 'queue_depth', type: 'gauge' }, { name: 'req_seconds', type: 'histogram' },
  ]);
  const calls = [];
  const now = () => 1_700_000_000_000;
  const fetch = async (u) => {
    u = new URL(u); calls.push(u);
    const q = u.searchParams.get('query') || '';
    const ok = data => new Response(JSON.stringify({ status: 'success', data }));
    if (u.pathname.endsWith('/label/__name__/values')) return ok(['orders_total', 'queue_depth', 'up']);
    if (u.pathname.endsWith('/api/v1/query')) {
      const val = q.startsWith('max by (loop_kind) (up') ? 1 : q.includes('series_limit_samples_dropped') ? 12 : q.includes('scrape_series_limit') ? 1000 : q.includes('series_current') ? 996 : null;
      return ok({ resultType: 'vector', result: val === null ? [] : [{ metric: { loop_kind: 'release' }, value: [1, String(val)] }] });
    }
    const series = (labels, v) => ({ metric: labels, values: [[1_699_999_200, String(v)]] });
    return ok({ resultType: 'matrix', result: [1, 2, 3, 4, 5, 6, 7].map(n => series({ route: `/r${n}` }, n)) });
  };
  const h = createResourceHistory({ url: 'http://m/x', fetch, now });
  const a = await h.appMetrics('shop');
  assert.deepEqual(a.names, [{ name: 'orders_total', type: 'counter' }, { name: 'queue_depth', type: 'gauge' }]);
  assert.deepEqual(a.targets, [{ kind: 'release', up: true, series: 996, seriesLimit: 1000, dropped: 12, samples: null, sampleLimit: null }]);
  assert.equal(calls[0].searchParams.get('match[]'), '{loop_project="shop",loop_kind=~"dev|release"}');

  calls.length = 0;
  const m = await h.appMetric('shop', { name: 'orders_total', type: 'counter', kind: 'release', range: '1h' });
  assert.equal(calls[0].searchParams.get('query'), 'sum without (instance, job, loop_project, loop_kind) (rate(orders_total{loop_project="shop",loop_kind="release"}[120s]))');
  assert.deepEqual(m.series.map(s => s.label), ['route=/r7', 'route=/r6', 'route=/r5', 'route=/r4', 'route=/r3']);
  assert.equal(m.other.count, 2);
  assert.equal(m.other.values.find(v => v !== null), 3, '/r1 + /r2');
  const hist = await h.appMetric('shop', { name: 'req_seconds', type: 'histogram', kind: 'dev', range: '1h' });
  assert.deepEqual(hist.series.map(s => s.label), ['p50', 'p95', 'p99']);
  assert.match(calls.at(-1).searchParams.get('query'), /^histogram_quantile\(0\.99, sum by \(le\) \(rate\(req_seconds_bucket\{loop_project="shop",loop_kind="dev"\}\[120s\]\)\)\)$/);
  for (const bad of [{ name: 'x}or{y', type: 'gauge', kind: 'dev' }, { name: 'x', type: 'sum', kind: 'dev' }, { name: 'x', type: 'gauge', kind: 'agent' }]) {
    await assert.rejects(h.appMetric('shop', bad), e => e.status === 400);
  }
});
