import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPodResources, podResourceSettings, quotaMessage, quotaShortage, outOfCapacity, podUses, parseQuantity } from '../src/runtime/k8s/resources.js';
import { runningItem, quotaLimits } from '../src/runtime/k8s/running.js';
import { noteBuildLine, buildError } from '../src/runtime/k8s/stacks.js';
import { builderOutOfMemory } from '../src/runtime/k8s/buildkit.js';
import { translateStack } from '../src/runtime/k8s/compose.js';
import { storageMounter } from '../src/runtime/k8s/instance.js';

const MiB = 2 ** 20;

test('LOOP_POD_RESOURCES: parsed and checked', () => {
  assert.deepEqual(podResourceSettings({}), {});
  assert.deepEqual(podResourceSettings({ LOOP_POD_RESOURCES: '{"agent":{"requests":{"cpu":"100m","memory":"256Mi"},"limits":{"cpu":"2"}}}' }),
    { agent: { requests: { cpu: 100, memory: 256 * MiB }, limits: { cpu: 2000 } } });
  assert.throws(() => podResourceSettings({ LOOP_POD_RESOURCES: '{nope' }), /not valid JSON/);
  assert.throws(() => podResourceSettings({ LOOP_POD_RESOURCES: '{"stack":{}}' }), /unknown pod kind "stack"/);
  assert.throws(() => podResourceSettings({ LOOP_POD_RESOURCES: '{"dev":{"request":{}}}' }), /unknown field "request"/);
  assert.throws(() => podResourceSettings({ LOOP_POD_RESOURCES: '{"dev":{"limits":{"gpu":"1"}}}' }), /only cpu and memory/);
  assert.throws(() => podResourceSettings({ LOOP_POD_RESOURCES: '{"dev":{"limits":{"cpu":"lots"}}}' }), /not a quantity/);
  assert.equal(parseQuantity('1.5', true), 1500);
  assert.equal(parseQuantity('1Gi'), 1024 * MiB);
});

const dev = { requests: { cpu: 300, memory: 384 * MiB }, limits: { cpu: 3000, memory: 3 * 1024 * MiB } };

test('one container gets the kind\'s values; several share them; what a container sets stays', () => {
  const one = applyPodResources({ containers: [{ name: 'a' }] }, 'dev', dev);
  assert.deepEqual(one.containers[0].resources, { requests: { cpu: '300m', memory: '384Mi' }, limits: { cpu: '3000m', memory: '3072Mi' } });

  const three = applyPodResources({ containers: [{ name: 'a' }, { name: 'b' }, { name: 'c', resources: { limits: { cpu: '500m' } } }] }, 'dev', dev);
  assert.deepEqual(three.containers.map(c => c.resources), [
    { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1500m', memory: '1024Mi' } },
    { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1500m', memory: '1024Mi' } },
    { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '1024Mi' } },
  ]);
  // A container's own limit below the share's request: the request gives way.
  const low = applyPodResources({ containers: [{ name: 'a', resources: { limits: { cpu: '50m' } } }] }, 'dev', dev);
  assert.equal(low.containers[0].resources.requests.cpu, '50m');
  // Its own request above the share's limit: the limit gives way.
  const high = applyPodResources({ containers: [{ name: 'a', resources: { requests: { memory: '4Gi' } } }] }, 'dev', dev);
  assert.equal(high.containers[0].resources.limits.memory, '4Gi');
  // No settings for the kind: untouched.
  assert.deepEqual(applyPodResources({ containers: [{ name: 'a' }] }, 'dev', undefined).containers[0], { name: 'a' });
  // Other resources (a device) stay.
  const kvm = applyPodResources({ containers: [{ name: 'a', resources: { limits: { 'loop.internal/kvm': 1 } } }] }, 'agent', dev);
  assert.equal(kvm.containers[0].resources.limits['loop.internal/kvm'], 1);
  assert.equal(kvm.containers[0].resources.limits.cpu, '3000m');
});

test('stacks and releases: compose\'s deploy.resources stay, the rest from the kind', () => {
  const svc = over => ({ image: 'nginx', command: null, entrypoint: null, environment: {}, ports: [], volumes: [], networks: { default: null }, ...over });
  const ctx = {
    projectId: 'demo', instance: 'test', repoPath: '/data/demo/git', volumeDir: '/state/volumes/demo',
    mount: storageMounter({ hostDataRoot: '/srv/loop/data', hostStateRoot: '/srv/loop/state' }),
    registry: '127.0.0.1:5005/loop/test', caps: {}, hostNetwork: false,
  };
  const model = { name: 'demo', services: { web: svc(), db: svc({ image: 'postgres', deploy: { resources: { limits: { memory: '1073741824' } } } }) } };
  const plan = translateStack(model, { ...ctx, stack: 'release', podResources: { release: { requests: { memory: 256 * MiB }, limits: { memory: 512 * MiB } } } });
  const byName = Object.fromEntries(plan.pod.spec.containers.map(c => [c.name, c.resources]));
  assert.equal(byName.web.limits.memory, '512Mi', 'the one open container takes the whole limit');
  assert.equal(byName.db.limits.memory, '1073741824', 'compose\'s own');
  assert.equal(byName.web.requests.memory, '128Mi', 'requests: both open, shared');
});

test('quota refusals, said plainly', () => {
  const refusal = (req, used, lim) => `Error from server (Forbidden): error when creating "STDIN": pods "sbx-agent-demo" is forbidden: exceeded quota: tenant, requested: ${req}, used: ${used}, limited: ${lim}`;
  const mem = quotaShortage(refusal('limits.memory=4Gi', 'limits.memory=30Gi', 'limits.memory=32Gi'));
  assert.equal(mem.resource, 'limits.memory');
  assert.deepEqual(mem.resources, [{ resource: 'limits.memory', used: 30 * 2 ** 30, limit: 32 * 2 ** 30, needed: 4 * 2 ** 30 }]);
  assert.equal(mem.message, "You've reached your resource limit: 30 GiB of your 32 GiB memory allocation is in use, and this needs 4 GiB. Stop something you don't need (account menu, \"What's running\"), then try again.");
  const two = quotaShortage(refusal('requests.cpu=100m,requests.memory=256Mi', 'requests.cpu=950m,requests.memory=2Gi', 'requests.cpu=1,requests.memory=2Gi'));
  assert.match(two.message, /0\.95 CPU of the 1 CPU set aside for you is taken, and this needs 0\.1 CPU; 2 GiB of the 2 GiB of memory set aside/);
  assert.match(quotaMessage(refusal('pods=1', 'pods=30', 'pods=30')), /pods: 30 of 30 taken/);
  assert.equal(quotaShortage('pods "x" is forbidden: violates PodSecurity'), null);
  assert.equal(quotaMessage(undefined), null);
});

const unschedulable = message => ({ status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message }] } });

test('no room in the cluster is told apart from other reasons a pod waits', () => {
  assert.equal(outOfCapacity(unschedulable('0/3 nodes are available: 3 Insufficient memory.')), true);
  assert.equal(outOfCapacity(unschedulable('0/3 nodes are available: 3 node(s) had untolerated taint.')), false);
  assert.equal(outOfCapacity({ status: { phase: 'Failed', reason: 'Evicted', message: 'The node was low on resource: memory.' } }), true);
  assert.equal(outOfCapacity({ status: { phase: 'Failed', reason: 'Evicted', message: 'Pod ephemeral local storage usage exceeds the limit' } }), false);
  assert.equal(outOfCapacity({ status: { phase: 'Running' } }), false);
  assert.equal(outOfCapacity(null), false);
});

test('what a pod counts for: its containers, or a larger init container', () => {
  const c = (mem, cpu) => ({ resources: { limits: { memory: mem }, requests: { memory: '128Mi', cpu } } });
  assert.deepEqual(podUses({ containers: [c('3Gi', '200m')], initContainers: [c('4Gi', '50m')] }),
    { pods: 1, 'limits.memory': 4096 * MiB, 'requests.memory': 128 * MiB, 'requests.cpu': 200 });
  assert.equal(podUses({ containers: [c('1Gi', '1'), c('1Gi', '1')] })['limits.memory'], 2048 * MiB);
  assert.equal(podUses({ containers: [{}] })['limits.memory'], 0);
});

test('the running list: kinds, states, and the fullest of each limit', () => {
  const pod = (labels, phase = 'Running') => ({ metadata: { labels, creationTimestamp: 't' }, spec: { containers: [{ name: 'a' }] }, status: { phase, containerStatuses: [{ state: { running: {} }, restartCount: 0 }] } });
  const item = runningItem(pod({ 'loop.kind': 'session', 'loop.session': 'agent', 'loop.project': 'demo' }));
  assert.deepEqual([item.kind, item.projectId, item.state], ['agent', 'demo', 'running']);
  assert.equal(runningItem(pod({ 'loop.kind': 'stack', 'loop.stack': 'release', 'loop.project': 'demo' })).kind, 'release');
  assert.equal(runningItem(pod({ 'loop.kind': 'buildkit' })).kind, 'buildkit');
  assert.equal(runningItem(pod({ 'loop.kind': 'install' })), null);
  assert.equal(runningItem(pod({ 'loop.kind': 'session', 'loop.session': 'agent' }, 'Failed')), null);
  assert.deepEqual(quotaLimits([
    { status: { hard: { 'limits.memory': '32Gi', pods: '30' }, used: { 'limits.memory': '28Gi', pods: '7' } } },
    { status: { hard: { 'limits.memory': '64Gi', cpu: '1' }, used: { 'limits.memory': '28Gi', cpu: '800m' } } },
  ]), [{ resource: 'limits.memory', used: 28 * 2 ** 30, limit: 32 * 2 ** 30 }, { resource: 'requests.cpu', used: 800, limit: 1000 }]);
});

test('why a build failed: the builder\'s memory, the disk, or the build itself', () => {
  const seen = lines => { const s = {}; for (const l of lines) noteBuildLine(s, l); return s; };
  assert.equal(seen(['ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 137']).lost, true);
  assert.equal(seen(['error: failed to receive status: rpc error: code = Unavailable desc = error reading from server: EOF']).lost, true);
  assert.deepEqual(seen(['npm ERR! code 1']), {});
  assert.match(buildError({ code: 1, oom: { limit: 3 * 2 ** 30 } }).message, /ran out of memory \(its limit is 3 GiB\)/);
  assert.match(buildError({ code: 1, seen: seen(['write /x: no space left on device']) }).message, /disk space/);
  assert.match(buildError({ code: 1 }).message, /exit code 1/);

  const at = Date.parse('2026-01-01T00:00:10Z');
  const pod = { spec: { containers: [{ name: 'buildkitd', resources: { limits: { memory: '3Gi' } } }] },
    status: { containerStatuses: [{ name: 'buildkitd', state: { running: {} }, lastState: { terminated: { reason: 'OOMKilled', finishedAt: '2026-01-01T00:00:10Z' } } }] } };
  assert.deepEqual(builderOutOfMemory(pod, at + 400), { limit: 3 * 2 ** 30 });
  assert.equal(builderOutOfMemory(pod, at + 5000), null, 'an earlier build\'s');
});
