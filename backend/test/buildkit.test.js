import './setup.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildkitSettings, buildkitConfig, buildkitPod, buildsRunning, reapBuildkit, _setLastUse } from '../src/runtime/k8s/buildkit.js';
import { storageMounter } from '../src/runtime/k8s/instance.js';

const dir = mkdtempSync(join(tmpdir(), 'loop-buildkit-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('settings: an external daemon unless LOOP_BUILDKIT=pod', () => {
  const s = buildkitSettings({});
  assert.equal(s.pod, false);
  assert.equal(s.addr, 'unix:///run/buildkit/buildkitd.sock');
  assert.equal(buildkitSettings({ LOOP_BUILDKIT_ADDR: 'tcp://b:1234' }).addr, 'tcp://b:1234');
  const p = buildkitSettings({ LOOP_BUILDKIT: 'pod', LOOP_BUILDKIT_IDLE_MINUTES: '5', LOOP_BUILDKIT_CACHE: '5GB', LOOP_BUILDKIT_MEMORY: '4Gi' });
  assert.deepEqual([p.pod, p.idleMinutes, p.cache, p.memory], [true, 5, '5GB', '4Gi']);
});

test('config: GC capped, plain HTTP only for a registry Loop speaks HTTP to', () => {
  const local = buildkitConfig({ cache: '5GB', registryHost: '127.0.0.1:5005', env: {} });
  assert.match(local, /gckeepstorage = "5GB"/);
  assert.match(local, /\[registry\."127\.0\.0\.1:5005"\]\n  http = true/);
  assert.doesNotMatch(buildkitConfig({ cache: '5GB', registryHost: 'reg.example.com', env: {} }), /registry/);
});

test('the pod: rootless, cache in Loop storage, spec hash follows the settings', () => {
  const s = buildkitSettings({ LOOP_BUILDKIT: 'pod' });
  const claim = storageMounter({ claim: 'loop-storage' });
  const pod = buildkitPod({ s, env: { LOOP_IMAGE_PULL_SECRET: 'reg' }, mount: claim });
  assert.equal(pod.metadata.labels['loop.kind'], 'buildkit');
  const c = pod.spec.containers[0];
  assert.equal(c.securityContext.runAsUser, 1000);
  assert.equal(c.securityContext.privileged, undefined);
  assert.equal(c.securityContext.seccompProfile, undefined, 'confined unless asked');
  const unconfined = buildkitPod({ s: { ...s, unconfined: true }, env: {}, mount: claim }).spec.containers[0].securityContext;
  assert.equal(unconfined.seccompProfile.type, 'Unconfined');
  assert.equal(unconfined.appArmorProfile.type, 'Unconfined');
  assert.match(c.command[2], /--oci-worker-no-process-sandbox/);
  assert.match(c.command[2], /--addr=tcp:\/\/0\.0\.0\.0:1234/);
  assert.deepEqual(c.volumeMounts, [{ name: 'storage', mountPath: '/home/user/.local/share/buildkit', subPath: 'state/buildkit' }]);
  assert.equal(pod.spec.volumes[0].persistentVolumeClaim.claimName, 'loop-storage');
  assert.deepEqual(pod.spec.imagePullSecrets, [{ name: 'reg' }]);
  assert.equal(pod.spec.runtimeClassName, undefined);
  assert.equal(buildkitPod({ s, env: { LOOP_RUNTIME_CLASS: 'gvisor' }, mount: claim }).spec.runtimeClassName, 'gvisor');
  assert.equal(c.resources, undefined);
  const bigger = buildkitPod({ s: { ...s, memory: '4Gi' }, env: {}, mount: claim });
  assert.equal(bigger.spec.containers[0].resources.limits.memory, '4Gi');
  assert.notEqual(bigger.metadata.annotations['loop.spec'], pod.metadata.annotations['loop.spec']);
  assert.equal(buildkitPod({ s, env: { LOOP_IMAGE_PULL_SECRET: 'reg' }, mount: claim }).metadata.annotations['loop.spec'],
    pod.metadata.annotations['loop.spec']);
});

test('builds are running while a buildctl build process is', () => {
  const proc = join(dir, 'proc');
  const add = (pid, argv) => { mkdirSync(join(proc, pid), { recursive: true }); writeFileSync(join(proc, pid, 'cmdline'), argv.join('\0') + '\0'); };
  add('1', ['node', 'server.js']);
  add('7', ['buildctl', '--addr', 'tcp://x:1234', 'debug', 'workers']);
  mkdirSync(join(proc, 'self'), { recursive: true });
  assert.equal(buildsRunning(proc), false);
  add('42', ['/usr/local/bin/buildctl', '--addr', 'tcp://x:1234', 'build', '--progress=plain']);
  assert.equal(buildsRunning(proc), true);
});

test('the idle stop leaves BuildKit alone while building or recently used', async () => {
  const now = Date.now();
  _setLastUse(now - 60 * 60_000);
  assert.equal(await reapBuildkit({ now, idleMs: 10 * 60_000, running: () => true }), false);
  // The running build counted as use.
  assert.equal(await reapBuildkit({ now: now + 5 * 60_000, idleMs: 10 * 60_000, running: () => false }), false);
});

test('once the BuildKit pod is known to be gone, the idle check runs no kubectl until a build', async () => {
  // A fake kubectl that logs its calls: `get` finds the pod while its file
  // exists, `delete` removes it.
  const bin = mkdtempSync(join(tmpdir(), 'loop-buildkit-kubectl-'));
  const pod = join(bin, 'pod'), calls = join(bin, 'calls');
  writeFileSync(join(bin, 'kubectl'), `#!/bin/sh
echo "$*" >> ${calls}
case " $* " in
  *" get "*) [ -f ${pod} ] || { echo 'Error from server (NotFound): pods "buildkitd" not found' >&2; exit 1; }
             echo '{"metadata":{"name":"buildkitd"}}' ;;
  *" delete "*) rm -f ${pod} ;;
esac
`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const count = () => { try { return readFileSync(calls, 'utf8').trim().split('\n').length; } catch { return 0; } };
  try {
    const now = Date.now();
    const idle = { idleMs: 10 * 60_000, running: () => false };
    writeFileSync(pod, '');
    _setLastUse(now - 60 * 60_000);
    assert.equal(await reapBuildkit({ now, ...idle }), true, 'idle: stopped');
    const n = count();
    assert.equal(await reapBuildkit({ now: now + 60_000, ...idle }), false);
    assert.equal(count(), n, 'gone: not asked again');
    // A build (here: its use) makes it worth asking again.
    _setLastUse(now - 60 * 60_000);
    assert.equal(await reapBuildkit({ now: now + 120_000, ...idle }), false, 'not there');
    assert.equal(count(), n + 1);
    assert.equal(await reapBuildkit({ now: now + 180_000, ...idle }), false);
    assert.equal(count(), n + 1, 'found gone: not asked again');
  } finally {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  }
});
