import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createMetrics, outcomeOf, serveMetrics } from '../src/metrics.js';
import { buildError } from '../src/runtime/k8s/stacks.js';
import { capacityError } from '../src/runtime/k8s/resources.js';

const value = (text, series) => {
  const line = text.split('\n').find(l => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
};

test('a sandbox start: time per step while ready, counted once, seen while it lasts', () => {
  let t = 1e12;
  const m = createMetrics({ now: () => t });
  const s = m.sandboxStart('agent');
  t += 2000; s.step('start'); t += 1000; s.step('start'); t += 6000;
  assert.equal(value(m.render(), 'loop_sandbox_step_age_seconds{step="start"}'), 7);
  s.step('room'); t += 1000; s.step('start'); t += 3000; s.step('open'); t += 1000;
  s.end('ready');
  s.end('ended');
  const text = m.render();
  assert.equal(value(text, 'loop_sandbox_step_age_seconds{step="start"}'), 0);
  assert.equal(value(text, 'loop_sandbox_starts_total{kind="agent",outcome="ready"}'), 1);
  assert.equal(value(text, 'loop_sandbox_starts_total{kind="agent",outcome="ended"}'), 0);
  assert.equal(value(text, 'loop_sandbox_start_seconds_sum{kind="agent"}'), 14);
  assert.equal(value(text, 'loop_sandbox_step_seconds_sum{kind="agent",step="start"}'), 10);
  assert.equal(value(text, 'loop_sandbox_step_seconds_bucket{kind="agent",step="start",le="5"}'), 0);
  assert.equal(value(text, 'loop_sandbox_step_seconds_bucket{kind="agent",step="start",le="10"}'), 1);
});

test('failures are there at 0 from the start, and leave no times', () => {
  const m = createMetrics();
  for (const s of ['loop_sandbox_starts_total{kind="shell",outcome="timeout"}', 'loop_stack_starts_total{kind="release",outcome="capacity"}',
    'loop_builder_starts_total{outcome="error"}', 'loop_internal_errors_total{area="start"}']) assert.equal(value(m.render(), s), 0, s);
  m.sandboxStart('shell').end('timeout');
  m.stackStart('dev', 'build');
  m.builderStart('memory');
  m.quotaRefused('services');
  const text = m.render();
  assert.equal(value(text, 'loop_sandbox_starts_total{kind="shell",outcome="timeout"}'), 1);
  assert.equal(value(text, 'loop_builder_starts_total{outcome="error"}'), 1, 'an outcome it has no label for');
  assert.equal(value(text, 'loop_quota_refusals_total{resource="other"}'), 1);
  assert.doesNotMatch(text, /_bucket/);
  for (const line of text.trim().split('\n')) assert.match(line, /^(# (HELP|TYPE) \w+ .+|\w+(\{(\w+="[\w.+]+",?)+\})? [\d.e+]+)$/);
});

test('sandbox API calls: by call and outcome, in quick buckets; access decisions', () => {
  const m = createMetrics();
  for (const s of ['loop_sandbox_api_calls_total{call="git_credential",outcome="error"}', 'loop_sandbox_api_calls_total{call="logs",outcome="unavailable"}',
    'loop_agent_access_decisions_total{decision="timeout"}']) assert.equal(value(m.render(), s), 0, s);
  assert.equal(value(m.render(), 'loop_sandbox_api_calls_total{call="event",outcome="none"}'), undefined, 'only the outcomes a call can have');
  m.sandboxCall('logs', 'ok', 0.03);
  m.sandboxCall('logs', 'ok', 40);
  m.sandboxCall('/etc/passwd', 'weird', 1);
  m.accessDecision('deny');
  const text = m.render();
  assert.equal(value(text, 'loop_sandbox_api_calls_total{call="logs",outcome="ok"}'), 2);
  assert.equal(value(text, 'loop_sandbox_api_calls_total{call="other",outcome="error"}'), 1, 'nothing the caller chose becomes a label');
  assert.equal(value(text, 'loop_sandbox_api_call_seconds_bucket{call="logs",le="0.05"}'), 1);
  assert.equal(value(text, 'loop_sandbox_api_call_seconds_bucket{call="logs",le="60"}'), 2);
  assert.equal(value(text, 'loop_agent_access_decisions_total{decision="deny"}'), 1);
});

test('why something did not start', () => {
  assert.deepEqual([
    Object.assign(new Error(), { cancelled: true }), Object.assign(new Error(), { quota: true }), capacityError(),
    buildError({ code: 1 }), buildError({ code: 1, oom: {} }), buildError({ code: 1, seen: { disk: true } }), new Error('x'), new Error('x', { cause: new Error() }),
  ].map(outcomeOf), ['cancelled', 'quota', 'capacity', 'build', 'memory', 'disk', 'error', 'error']);
});

test('served on their own port, only when asked for', async () => {
  assert.equal(serveMetrics({ port: '' }), null);
  const server = serveMetrics({ port: '0', m: createMetrics() });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.match(await (await fetch(`${url}/metrics`)).text(), /^# HELP loop_sandbox_starts_total/);
  assert.equal((await fetch(`${url}/api/projects`)).status, 404);
  server.close();
});
