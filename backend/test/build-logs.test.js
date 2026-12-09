import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasToolsLog, openBuildLog, latestBuildLog, releaseBuildLog, searchBuildLogs, noteBuildLog } from '../src/build-logs.js';
import { mergeBuildLines, MAX_PAGE } from '../src/log-merge.js';
import { parseLogLine } from '../src/runtime/k8s/stacks.js';

const T = Date.parse('2026-12-06T10:00:00Z');
const iso = ms => new Date(T + ms).toISOString();

test('build logs: kept per build, read while open, searched by time, kind and text', () => {
  const r = openBuildLog('b', 'release', 3, T);
  r.add('[loop] Deploying release 3', iso(0));
  r.add('npm ERR! missing script', iso(2000));
  assert.deepEqual(releaseBuildLog('b', 3), [{ time: iso(0), msg: '[loop] Deploying release 3' }, { time: iso(2000), msg: 'npm ERR! missing script' }]);
  assert.equal(releaseBuildLog('b', 4), null);
  r.close();
  const d = openBuildLog('b', 'dev', null, T + 5000);
  d.add('built', iso(5000));
  d.close();
  const all = { start: T - 1, end: T + 60_000 };
  assert.deepEqual(searchBuildLogs('b', all).map(l => [l.kind, l.service, l.msg]), [
    ['dev', '', 'built'], ['release', '', 'npm ERR! missing script'], ['release', '', '[loop] Deploying release 3']]);
  assert.deepEqual(searchBuildLogs('b', { ...all, kind: 'release', q: 'err!' }).length, 1);
  assert.deepEqual(searchBuildLogs('b', { start: T, end: T + 2000 }).map(l => l.msg), ['[loop] Deploying release 3']);
  assert.deepEqual(searchBuildLogs('none', all), []);
});

test('build logs: the tools\' are kept apart from the apps\'', () => {
  assert.equal(hasToolsLog('t'), false);
  const l = openBuildLog('t', 'tools', null, T);
  l.add('apt-get', iso(0));
  l.close();
  assert.equal(hasToolsLog('t'), true);
  assert.equal(latestBuildLog('t', 'tools').lines[0].msg, 'apt-get');
  assert.deepEqual(searchBuildLogs('t', { start: T - 1, end: T + 60_000 }), []);
});

test('build logs: the latest of a kind, and whether it\'s still going', () => {
  assert.equal(latestBuildLog('l', 'dev'), null);
  openBuildLog('l', 'release', 1, T).close();
  const r = openBuildLog('l', 'release', 2, T + 1000);
  r.add('one', iso(1000));
  r.add('two', iso(1001));
  assert.deepEqual(latestBuildLog('l', 'release'), { n: 2, running: true, lines: [{ time: iso(1000), msg: 'one' }, { time: iso(1001), msg: 'two' }] });
  r.close();
  assert.equal(latestBuildLog('l', 'release').running, false);
  assert.equal(latestBuildLog('l', 'dev'), null);
});

test('build logs: Loop\'s notes after a build (a sleep, a wake) go at the end of the latest, where the agent reads', () => {
  // None yet: a log of its own.
  noteBuildLog('n', 'dev', '[loop] Asleep', iso(0));
  assert.deepEqual(latestBuildLog('n', 'dev').lines, [{ time: iso(0), msg: '[loop] Asleep' }]);
  // After a Run: on that Run's log, which stays the latest build.
  const d = openBuildLog('n', 'dev', null, T + 1000);
  d.add('built', iso(1000));
  noteBuildLog('n', 'dev', '[loop] Asleep', iso(2000)); // while it's open, through it
  d.close();
  noteBuildLog('n', 'dev', '[loop] Woke up', iso(3000));
  assert.deepEqual(latestBuildLog('n', 'dev').lines.map(l => l.msg), ['built', '[loop] Asleep', '[loop] Woke up']);
  assert.deepEqual(searchBuildLogs('n', { start: T + 2500, end: T + 60_000, q: 'woke' }).map(l => [l.kind, l.service, l.msg]), [['dev', '', '[loop] Woke up']]);
  // Releases' logs are left alone.
  assert.equal(latestBuildLog('n', 'release'), null);
});

test('build logs: capped in size and number', () => {
  const big = openBuildLog('cap', 'release', 1, T);
  for (let i = 0; i < 1200; i++) big.add('x'.repeat(1000), iso(i));
  big.close();
  const lines = releaseBuildLog('cap', 1);
  assert.ok(lines.length < 1100);
  assert.match(lines.at(-1).msg, /over 1 MB/);
  for (let n = 2; n <= 60; n++) { const l = openBuildLog('cap', 'release', n, T + n); l.add('x'); l.close(); }
  assert.equal(releaseBuildLog('cap', 1), null);
  assert.equal(releaseBuildLog('cap', 60).length, 1);
});

test('merging: build lines join the page that covers their time, none twice or lost', () => {
  const line = ms => ({ time: iso(ms), msg: `app ${ms}`, kind: 'dev', service: 'web' });
  const builds = [4500, 2500, 500].map(ms => ({ time: iso(ms), msg: `build ${ms}`, kind: 'dev', service: '' }));
  const inRange = (from, to) => builds.filter(b => Date.parse(b.time) >= from && Date.parse(b.time) < to);
  const one = mergeBuildLines({ lines: [line(5000), line(2000)], more: true }, inRange, { start: T, end: T + 10_000 });
  assert.deepEqual(one.lines.map(l => l.msg), ['app 5000', 'build 4500', 'build 2500', 'app 2000']);
  assert.equal(one.next, T + 2001);
  const two = mergeBuildLines({ lines: [line(1000)], more: false }, inRange, { start: T, end: one.next });
  assert.deepEqual(two.lines.map(l => l.msg), ['app 1000', 'build 500']);
  assert.equal(two.more, false);
  // A long build alone still pages.
  const many = Array.from({ length: MAX_PAGE + 5 }, (_, i) => ({ time: iso(10_000 - i), msg: String(i) }));
  const cut = mergeBuildLines({ lines: [], more: false }, () => many, { start: T, end: T + 20_000 });
  assert.equal(cut.lines.length, MAX_PAGE);
  assert.equal(cut.more, true);
});

test('container log lines: service, time and text', () => {
  assert.deepEqual(parseLogLine('[pod/stack-x/web] 2026-12-06T10:00:00.123456789Z GET / 200'), { service: 'web', time: '2026-12-06T10:00:00.123Z', msg: 'GET / 200' });
  assert.deepEqual(parseLogLine('[pod/stack-x/web] hello'), { service: 'web', time: undefined, msg: 'hello' });
  assert.equal(parseLogLine('error: something'), null);
});
