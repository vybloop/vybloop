// Loop's own metrics, for whoever runs it: how sandbox, stack and image builder
// starts go and how long they take, and what ran short. Prometheus's text
// format at GET /metrics on a port of its own (LOOP_METRICS_PORT; off without
// it), with no login: they hold counts and times, never a project's name or
// anything a user wrote. (LOOP_METRICS_URL is something else: where Loop reads
// the apps' usage.)
//
// Labels come from the fixed sets below, and every counter starts at 0, so the
// first failure after a restart is already an increase.
import { createServer } from 'http';

const KINDS = ['agent', 'shell'];
// ready; attached (the sandbox was already running); quota, capacity (no room in
// the namespace's quota, in the cluster); timeout; gone (its pod disappeared);
// ended (its terminal ended before it was ready); error; cancelled (stopped or
// replaced by the user)
const STARTS = ['ready', 'attached', 'quota', 'capacity', 'timeout', 'gone', 'ended', 'error', 'cancelled'];
const STEPS = ['repo', 'agents', 'prepare', 'builder', 'build', 'wait', 'room', 'start', 'open'];
// The user's to fix: build (a step failed), memory, disk (the build ran out of
// them), app (a container didn't start).
const STACKS = ['ok', 'quota', 'capacity', 'timeout', 'build', 'memory', 'disk', 'app', 'error', 'cancelled'];
const BUILDERS = ['ok', 'quota', 'capacity', 'timeout', 'error'];
const SECONDS = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1200];
// Calls to the sandbox API (sandbox-api.js): the agent's tools (show_file,
// show_view, summary, logs, logs_build, metrics), git's credential helper, and
// what the hooks, the workspace watcher and the memory guard report.
const CALLS = ['show_file', 'show_view', 'summary', 'logs', 'logs_build', 'metrics', 'git_credential', 'event', 'workspace_changed', 'memory_kill'];
// ok; usage (the caller asked wrongly: bad arguments, too big); unauthorized (a
// bad token); gone (the caller hung up before the answer, e.g. its timeout);
// error (Loop's own failure); and for some calls only: denied, unanswered (the
// user declined reading the release's logs, or nobody answered in time);
// not_applied (a summary Loop didn't show); none (no GitHub credential for
// that owner); off (this Loop doesn't have it: no log history, no metrics);
// unavailable (reading the logs or metrics failed).
const CALL_OUTCOMES = ['ok', 'usage', 'unauthorized', 'gone', 'error', 'denied', 'unanswered', 'not_applied', 'none', 'off', 'unavailable'];
const CALL_EXTRA = {
  summary: ['not_applied', 'off'], logs: ['denied', 'unanswered', 'off', 'unavailable'], logs_build: ['denied', 'unanswered', 'unavailable'],
  metrics: ['off', 'unavailable'], git_credential: ['none'],
};
const CALL_SECONDS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 15, 30, 60, 150];
const DECISIONS = ['once', 'session', 'always', 'deny', 'timeout'];

const fmt = labels => (Object.keys(labels).length ? `{${Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(',')}}` : '');
const pick = (value, known, other = 'other') => (known.includes(value) ? value : other);

export function createMetrics({ now = Date.now } = {}) {
  const all = [];
  const add = (name, type, help, render) => all.push(() => [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...render()]);

  function counter(name, help, initial) {
    const values = new Map(initial.map(l => [fmt(l), 0]));
    add(name, 'counter', help, () => [...values].map(([l, v]) => `${name}${l} ${v}`));
    return (labels = {}) => values.set(fmt(labels), (values.get(fmt(labels)) ?? 0) + 1);
  }
  function histogram(name, help, buckets = SECONDS) {
    const series = new Map();
    add(name, 'histogram', help, () => [...series.values()].flatMap(({ labels, counts, sum, count }) => [
      ...buckets.map((le, i) => `${name}_bucket${fmt({ ...labels, le })} ${counts[i]}`),
      `${name}_bucket${fmt({ ...labels, le: '+Inf' })} ${count}`,
      `${name}_sum${fmt(labels)} ${sum}`,
      `${name}_count${fmt(labels)} ${count}`,
    ]));
    return (seconds, labels = {}) => {
      const key = fmt(labels);
      if (!series.has(key)) series.set(key, { labels, counts: buckets.map(() => 0), sum: 0, count: 0 });
      const s = series.get(key);
      buckets.forEach((le, i) => { if (seconds <= le) s.counts[i]++; });
      s.sum += seconds;
      s.count++;
    };
  }
  const each = (a, b, f) => a.flatMap(x => b.map(y => f(x, y)));

  const starts = counter('loop_sandbox_starts_total', 'Sandbox starts that ended, by kind and outcome.', each(KINDS, STARTS, (kind, outcome) => ({ kind, outcome })));
  const startSeconds = histogram('loop_sandbox_start_seconds', 'How long a new sandbox took until its agent or shell had drawn something.');
  const stepSeconds = histogram('loop_sandbox_step_seconds', 'The same per step, of starts that got ready.');
  const tools = counter('loop_tools_builds_total', 'Builds of projects\' sandbox images, by outcome (no_builder: the image builder did not start).', ['ok', 'failed', 'no_builder'].map(outcome => ({ outcome })));
  const stacks = counter('loop_stack_starts_total', 'Stack starts (dev and release) that ended, by outcome.', each(['dev', 'release'], STACKS, (kind, outcome) => ({ kind, outcome })));
  const stackSeconds = histogram('loop_stack_start_seconds', 'How long successful stack starts took, builds included.');
  const builders = counter('loop_builder_starts_total', 'Cold starts of the image builder, by outcome.', BUILDERS.map(outcome => ({ outcome })));
  const builderSeconds = histogram('loop_builder_start_seconds', 'How long successful cold starts of the image builder took.');
  const refusals = counter('loop_quota_refusals_total', 'Pods the namespace\'s quota refused, by resource that was short.', ['limits.memory', 'requests.memory', 'requests.cpu', 'pods', 'other'].map(resource => ({ resource })));
  const rooms = counter('loop_room_requests_total', 'Times Loop tried to make room in the quota, by outcome.', ['made', 'not_enough', 'error'].map(outcome => ({ outcome })));
  const roomStops = counter('loop_room_stops_total', 'What it stopped for that, by kind.', ['agent', 'shell', 'buildkit'].map(kind => ({ kind })));
  const calls = counter('loop_sandbox_api_calls_total', 'Calls to the sandbox API (the agent\'s tools, git\'s credential helper, hooks), by call and outcome.',
    CALLS.flatMap(call => ['ok', 'usage', 'unauthorized', 'gone', 'error', ...(CALL_EXTRA[call] ?? [])].map(outcome => ({ call, outcome }))));
  const callSeconds = histogram('loop_sandbox_api_call_seconds', 'How long calls to the sandbox API took to answer, by call (asking the user included).', CALL_SECONDS);
  const decisions = counter('loop_agent_access_decisions_total', 'Requests to read a release\'s logs that Loop asked the user about, by answer.', DECISIONS.map(decision => ({ decision })));
  const errors = counter('loop_internal_errors_total', 'Failures in Loop\'s own code that it carried on from, by area.', ['start', 'room'].map(area => ({ area })));

  const starting = new Set();
  add('loop_sandbox_step_age_seconds', 'gauge', 'How long the sandbox start that has been at a step the longest has been at it (0: none is).',
    () => STEPS.map(step => `loop_sandbox_step_age_seconds{step="${step}"} ${Math.max(0, ...[...starting].filter(s => s.step === step).map(s => (now() - s.since) / 1000))}`));
  const startedAt = now() / 1000;
  add('process_start_time_seconds', 'gauge', 'When Loop started.', () => [`process_start_time_seconds ${startedAt}`]);
  add('process_resident_memory_bytes', 'gauge', 'Loop\'s resident memory.', () => [`process_resident_memory_bytes ${process.memoryUsage().rss}`]);

  return {
    render: () => `${all.flatMap(f => f()).join('\n')}\n`,

    // One sandbox start: step(name) at each, end(outcome) once (later calls
    // don't count).
    sandboxStart(kind) {
      const begun = now();
      const s = { step: 'prepare', since: begun };
      const took = {};
      const leave = () => { took[s.step] = (took[s.step] ?? 0) + (now() - s.since) / 1000; };
      starting.add(s);
      return {
        step(step) {
          if (step === s.step) return;
          leave();
          Object.assign(s, { step, since: now() });
        },
        end(outcome) {
          if (!starting.delete(s)) return;
          starts({ kind, outcome: pick(outcome, STARTS, 'error') });
          if (outcome !== 'ready') return;
          leave();
          startSeconds((now() - begun) / 1000, { kind });
          for (const [step, seconds] of Object.entries(took)) stepSeconds(seconds, { kind, step });
        },
      };
    },
    toolsBuild: outcome => tools({ outcome }),
    stackStart(kind, outcome, seconds) {
      stacks({ kind, outcome: pick(outcome, STACKS, 'error') });
      if (outcome === 'ok') stackSeconds(seconds, { kind });
    },
    builderStart(outcome, seconds) {
      builders({ outcome: pick(outcome, BUILDERS, 'error') });
      if (outcome === 'ok') builderSeconds(seconds);
    },
    quotaRefused: resource => refusals({ resource: pick(resource, ['limits.memory', 'requests.memory', 'requests.cpu', 'pods']) }),
    room: outcome => rooms({ outcome }),
    roomStop: kind => roomStops({ kind }),
    internalError: area => errors({ area }),
    sandboxCall(call, outcome, seconds) {
      const c = pick(call, CALLS);
      calls({ call: c, outcome: pick(outcome, CALL_OUTCOMES, 'error') });
      callSeconds(seconds, { call: c });
    },
    accessDecision: decision => decisions({ decision: pick(decision, DECISIONS) }),
  };
}

export const metrics = createMetrics();

// What an error says about why something didn't start; `cause` when the code
// that threw it knew.
export const outcomeOf = err => (err.cancelled ? 'cancelled' : err.quota ? 'quota' : err.capacity ? 'capacity' : typeof err.cause === 'string' ? err.cause : 'error');

// activity: activity.js's, served next to them.
export function serveMetrics({ port = process.env.LOOP_METRICS_PORT, m = metrics, activity = null } = {}) {
  if (port === undefined || port === '') return null;
  const server = createServer((req, res) => {
    if (activity && req.method === 'GET' && req.url === '/activity') {
      activity().then(a => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(a)), (err) => {
        console.error('[activity]', err.message);
        res.writeHead(503).end();
      });
      return;
    }
    if (req.method !== 'GET' || req.url !== '/metrics') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }).end(m.render());
  });
  // Loop works without them.
  server.on('error', err => console.error('[metrics]', err.message));
  server.listen(Number(port), () => console.log(`[metrics] on port ${server.address().port}`));
  return server;
}
