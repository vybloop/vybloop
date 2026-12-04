import './setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn, execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import express from 'express';
import { sandboxApiRouter, tokenFor, verifyToken, API_PREFIX } from '../src/sandbox-api.js';
import { scripts } from '../src/sandbox-client.js';

const key = randomBytes(32);
const calls = [];
const stored = [];

// A Loop stand-in: the real router, with handlers that record what they got.
const app = express();
app.use(API_PREFIX, sandboxApiRouter({
  key,
  onEvent: (projectId, event, { session } = {}) => {
    calls.push({ kind: 'event', projectId, event, ...(session ? { session } : {}) });
  },
  storeFile: async (projectId, body, meta) => {
    const chunks = [];
    for await (const c of body) chunks.push(c);
    const data = Buffer.concat(chunks);
    stored.push({ projectId, ...meta, data });
    return { file: 'x', name: meta.name, size: data.length };
  },
  getCredential: (projectId, { host, owner }) => {
    calls.push({ kind: 'cred', projectId, host, owner });
    return owner === 'acme' ? { username: 'x-access-token', password: 'secret-token' } : null;
  },
  onWorkspaceChanged: (projectId, { git }) => { calls.push({ kind: 'changed', projectId, git }); },
}));
const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}${API_PREFIX}`;
after(() => server.close());

const post = (path, { token, body, type = 'application/json' } = {}) => fetch(base + path, {
  method: 'POST',
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': type },
  body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body ?? {}),
});

test('tokens are bound to one project', () => {
  const t = tokenFor(key, 'quill--feat-auth');
  assert.equal(verifyToken(key, t), 'quill--feat-auth');
  // Same MAC, another project: rejected.
  assert.equal(verifyToken(key, t.replace('quill--feat-auth', 'other')), null);
  assert.equal(verifyToken(key, `${t}x`), null);
  assert.equal(verifyToken(randomBytes(32), t), null);
  assert.equal(verifyToken(key, 'no-dot'), null);
  assert.equal(verifyToken(key, undefined), null);
});

test('requests need a valid token, and act for the token\'s project only', async () => {
  calls.length = 0;
  assert.equal((await post('/events', { body: { event: 'agent-done' } })).status, 401);
  assert.equal((await post('/events', { token: 'demo.bad', body: { event: 'agent-done' } })).status, 401);
  // A projectId in the body is ignored: the token decides.
  const res = await post('/events', { token: tokenFor(key, 'demo'), body: { event: 'agent-done', projectId: 'cx' } });
  assert.equal(res.status, 204);
  assert.deepEqual(calls, [{ kind: 'event', projectId: 'demo', event: 'agent-done' }]);
  assert.equal((await post('/events', { token: tokenFor(key, 'demo'), body: { event: 'rm -rf' } })).status, 400);
});

test('workspace-changed and git-credential', async () => {
  calls.length = 0;
  const token = tokenFor(key, 'demo');
  assert.equal((await post('/workspace-changed', { token, body: { git: true } })).status, 204);
  const cred = await (await post('/git-credential', { token, body: { host: 'github.com', owner: 'acme' } })).json();
  assert.deepEqual(cred, { username: 'x-access-token', password: 'secret-token' });
  assert.deepEqual(await (await post('/git-credential', { token, body: { owner: 'nobody' } })).json(), {});
  assert.deepEqual(calls.map(c => c.kind), ['changed', 'cred', 'cred']);
  assert.equal(calls[0].git, true);
});

test('file uploads need a name and a length', async () => {
  const token = tokenFor(key, 'demo');
  assert.equal((await post('/files', { token, body: Buffer.from('x'), type: 'application/octet-stream' })).status, 400);
});

// The client script as Loop writes it, run with node like a sandbox does.
const dir = mkdtempSync(join(tmpdir(), 'loop-client-'));
writeFileSync(join(dir, 'loop-api.js'), scripts.API_CLIENT);
writeFileSync(join(dir, 'loop-watch.js'), scripts.WATCHER);
const clientEnv = projectId => ({ ...process.env, LOOP_API_URL: base, LOOP_SANDBOX_TOKEN: tokenFor(key, projectId) });

function runClient(args, { env, input } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(dir, 'loop-api.js'), ...args], { env });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => resolve({ code, out, err }));
    p.stdin.end(input ?? '');
  });
}

test('client: event, share and git credential', async () => {
  calls.length = 0;
  stored.length = 0;
  const env = clientEnv('cx');
  assert.equal((await runClient(['event', 'agent-start'], { env })).code, 0);
  assert.deepEqual(calls.at(-1), { kind: 'event', projectId: 'cx', event: 'agent-start' });

  const file = join(dir, 'shot.png');
  const bytes = randomBytes(200_000);
  writeFileSync(file, bytes);
  const share = await runClient(['share', file, 'shot.png', 'the result'], { env });
  assert.equal(share.code, 0, share.err);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].projectId, 'cx');
  assert.equal(stored[0].name, 'shot.png');
  assert.equal(stored[0].caption, 'the result');
  assert.ok(stored[0].data.equals(bytes));

  const cred = await runClient(['git-credential', 'get'], {
    env, input: 'protocol=https\nhost=github.com\npath=acme/widgets.git\n\n',
  });
  assert.equal(cred.code, 0, cred.err);
  assert.equal(cred.out, 'username=x-access-token\npassword=secret-token\n');
  assert.deepEqual(calls.at(-1), { kind: 'cred', projectId: 'cx', host: 'github.com', owner: 'acme' });
});

test('client: hooks never fail when Loop is unreachable; share does', async () => {
  const env = { ...process.env, LOOP_API_URL: 'http://127.0.0.1:9/sandbox-api/v1', LOOP_SANDBOX_TOKEN: 'demo.x' };
  assert.equal((await runClient(['event', 'agent-done'], { env })).code, 0);
  assert.equal((await runClient(['git-credential', 'get'], { env, input: 'host=github.com\n\n' })).code, 0);
  const file = join(dir, 'f.txt');
  writeFileSync(file, 'x');
  assert.equal((await runClient(['share', file, 'f.txt'], { env })).code, 1);
});

test('watcher reports worktree and git changes', async (t) => {
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, '.gitignore'), 'out/\n');
  execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, 'out'));
  mkdirSync(join(repo, 'node_modules'));
  calls.length = 0;
  const watcher = spawn(process.execPath, [join(dir, 'loop-watch.js'), repo], { env: clientEnv('demo') });
  t.after(() => watcher.kill());
  await new Promise(resolve => watcher.stderr.once('data', resolve)); // "watching N directories"
  const changed = () => calls.filter(c => c.kind === 'changed');
  const waitFor = async (pred, ms = 5000) => {
    for (let i = 0; i < ms / 50 && !pred(); i++) await new Promise(r => setTimeout(r, 50));
    return pred();
  };

  // Ignored places: no report.
  writeFileSync(join(repo, 'out', 'bundle.js'), 'x');
  writeFileSync(join(repo, 'node_modules', 'm.js'), 'x');
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(changed().length, 0, 'ignored paths reported');

  // An edit in a watched dir, and one in a directory created after the start.
  writeFileSync(join(repo, 'src', 'a.js'), 'x');
  assert.ok(await waitFor(() => changed().length >= 1), 'no report for an edit');
  assert.deepEqual(changed()[0], { kind: 'changed', projectId: 'demo', git: false });
  calls.length = 0;
  mkdirSync(join(repo, 'src', 'new'));
  await new Promise(r => setTimeout(r, 800));
  calls.length = 0;
  writeFileSync(join(repo, 'src', 'new', 'b.js'), 'x');
  assert.ok(await waitFor(() => changed().length >= 1), 'no report for an edit in a new directory');

  // A commit: git state only.
  await new Promise(r => setTimeout(r, 800));
  calls.length = 0;
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x']);
  assert.ok(await waitFor(() => changed().some(c => c.git)), 'no git report for a commit');
});

test('session pods get the token through a Secret and run the watcher in their container', async () => {
  const { setSandboxApi, sessionSpec } = await import('../src/agent-cli.js');
  const { sessionPod, sessionSecret } = await import('../src/runtime/k8s/sessions.js');
  setSandboxApi({ url: 'http://loop.example:9876/sandbox-api/v1', tokenFor: id => tokenFor(key, id) });
  for (const type of ['agent', 'shell']) {
    const spec = sessionSpec(type, 'demo');
    const pod = sessionPod({ projectId: 'demo', type, spec, image: 'img' });
    const podJson = JSON.stringify(pod);
    assert.ok(!podJson.includes(tokenFor(key, 'demo')), `${type}: token inline in the pod spec`);
    const main = pod.spec.containers[0];
    const tokenEnv = main.env.find(e => e.name === 'LOOP_SANDBOX_TOKEN');
    assert.equal(tokenEnv.valueFrom.secretKeyRef.name, sessionSecret({ projectId: 'demo', type, spec }).metadata.name);
    assert.equal(main.env.find(e => e.name === 'LOOP_API_URL').value, 'http://loop.example:9876/sandbox-api/v1');
    // The watcher runs in the main container (see MAIN_SCRIPT), not a sidecar.
    assert.equal(pod.spec.initContainers, undefined);
    assert.deepEqual(main.command.slice(0, 2), ['sh', '-c']);
    // What the container gets after Kubernetes' $(VAR) expansion ($$ -> $) is the script itself.
    const { MAIN_SCRIPT } = await import('../src/runtime/k8s/sessions.js');
    assert.equal(main.command[2].split('$$').join('$'), MAIN_SCRIPT);
    assert.match(main.command[4], /loop-watch\.js/);
    assert.deepEqual(main.command.slice(5), spec.argv);
    assert.equal(sessionSecret({ projectId: 'demo', type, spec }).stringData.LOOP_SANDBOX_TOKEN, tokenFor(key, 'demo'));
  }
});

test('the session wrapper becomes the command, and keeps the watcher running', async () => {
  const { MAIN_SCRIPT } = await import('../src/runtime/k8s/sessions.js');
  // A stray quote inside the relay's single-quoted script would end it early.
  execFileSync('sh', ['-n', '-c', MAIN_SCRIPT]);
  const relay = MAIN_SCRIPT.slice(MAIN_SCRIPT.indexOf("relay='") + 7, MAIN_SCRIPT.indexOf("'\nif command -v setsid"));
  execFileSync('sh', ['-n', '-c', relay]);
  assert.match(relay, /env kill -WINCH/);
  const marks = join(dir, `watch-${Math.random().toString(36).slice(2)}`);
  // The "watcher" records each start and exits after a moment, like one an agent killed.
  const watcher = `echo start >> '${marks}'; sleep 0.3`;
  const p = spawn('sh', ['-c', MAIN_SCRIPT, 'loop-session', watcher, 'sh', '-c', 'echo "pid $$"; sleep 3'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  const code = await new Promise(resolve => p.on('close', resolve));
  assert.equal(code, 0);
  assert.equal(out.trim(), `pid ${p.pid}`, 'the command runs as the wrapper itself (exec), keeping its pid');
  const starts = readFileSync(marks, 'utf8').trim().split('\n').length;
  assert.ok(starts >= 2, `the watcher is restarted after it exits (started ${starts} times)`);
});

// The shell scripts as Loop writes them, pointed at the test client.
function runSh(script, args, env) {
  const path = join(dir, `script-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(path, script.replaceAll('/claudeconfig/loop-api.js', join(dir, 'loop-api.js')));
  return new Promise((resolve) => {
    const p = spawn('sh', [path, ...args], { env });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => resolve({ code, out, err }));
  });
}

test('share tool uploads files and archived directories over the API', async () => {
  const { shareToolScript } = await import('../src/shared-files.js');
  stored.length = 0;
  const env = clientEnv('demo');
  const file = join(dir, 'report.pdf');
  writeFileSync(file, 'pdf bytes');
  const one = await runSh(shareToolScript(), [file, 'the', 'report'], env);
  assert.equal(one.code, 0, one.err);
  assert.match(one.out, /Shared report\.pdf/);
  assert.deepEqual([stored[0].name, stored[0].caption, stored[0].data.toString()], ['report.pdf', 'the report', 'pdf bytes']);

  const dist = join(dir, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<h1>hi</h1>');
  const two = await runSh(shareToolScript(), [dist], env);
  assert.equal(two.code, 0, two.err);
  assert.match(stored[1].name, /^dist\.(zip|tar\.gz)$/);
  assert.ok(stored[1].data.length > 0);

  const bad = await runSh(shareToolScript(), [join(dir, 'missing')], env);
  assert.equal(bad.code, 1);
});

test('hook scripts report over the API, and never fail without it', async () => {
  const { notifyScript } = await import('../src/agent-hooks.js');
  calls.length = 0;
  const r = await runSh(notifyScript('agent-done'), [], clientEnv('cx'));
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(calls, [{ kind: 'event', projectId: 'cx', event: 'agent-done' }]);
  // No API env: nothing is sent, and the agent's hook still succeeds.
  const { LOOP_API_URL, LOOP_SANDBOX_TOKEN, ...noApi } = clientEnv('cx');
  const l = await runSh(notifyScript('agent-done'), [], noApi);
  assert.equal(l.code, 0, l.err);
  assert.equal(calls.length, 1);
});

test('storeSharedFile keeps exactly the declared bytes, or nothing', async () => {
  const { storeSharedFile, listSharedFiles } = await import('../src/shared-files.js');
  const { Readable } = await import('stream');
  const entry = await storeSharedFile('demo', Readable.from([Buffer.from('hello')]), { name: 'a/../notes.TXT', caption: 'c', size: 5 });
  assert.match(entry.file, /^\d+\.TXT$/);
  assert.equal(entry.name, 'notes.TXT');
  assert.equal(entry.size, 5);
  assert.equal(listSharedFiles('demo')[0].file, entry.file);
  await assert.rejects(storeSharedFile('demo', Readable.from([Buffer.from('too long')]), { name: 'x', size: 3 }));
  await assert.rejects(storeSharedFile('demo', Readable.from([Buffer.from('ab')]), { name: 'x', size: 3 }));
  assert.equal(listSharedFiles('demo').length, 1);
});

test('hook events carry the agent\'s session id from the hook input', async () => {
  calls.length = 0;
  const env = clientEnv('demo');
  const input = JSON.stringify({ session_id: '8f2e0c1a-77b0-4d2c-9d3e-0a1b2c3d4e5f', hook_event_name: 'Stop' });
  assert.equal((await runClient(['event', 'agent-done'], { env, input })).code, 0);
  assert.deepEqual(calls.at(-1), { kind: 'event', projectId: 'demo', event: 'agent-done', session: '8f2e0c1a-77b0-4d2c-9d3e-0a1b2c3d4e5f' });
  // Not JSON (or a Codex notify, which has no stdin input): no session.
  assert.equal((await runClient(['event', 'agent-done'], { env, input: 'hello' })).code, 0);
  assert.deepEqual(calls.at(-1), { kind: 'event', projectId: 'demo', event: 'agent-done' });
  // Anything that isn't an id is dropped by the server.
  const res = await post('/events', { token: tokenFor(key, 'demo'), body: { event: 'agent-done', session: '../../etc' } });
  assert.equal(res.status, 204);
  assert.deepEqual(calls.at(-1), { kind: 'event', projectId: 'demo', event: 'agent-done' });
});
