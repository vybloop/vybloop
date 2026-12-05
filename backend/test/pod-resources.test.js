import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPodResources, podResourceSettings, quotaMessage, parseQuantity } from '../src/runtime/k8s/resources.js';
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
  const err = 'Error from server (Forbidden): error when creating "STDIN": pods "sbx-agent-demo" is forbidden: exceeded quota: tenant, requested: requests.cpu=100m,requests.memory=256Mi, used: requests.cpu=950m,requests.memory=1Gi, limited: requests.cpu=1,requests.memory=2Gi';
  assert.equal(quotaMessage(err), "Not enough room left in this Loop's resource quota (CPU requests: 950m of 1 in use, this needs 100m; memory requests: 1Gi of 2Gi in use, this needs 256Mi). Stop something that's running (a stack, a release, a terminal or an agent session) to free some.");
  assert.equal(quotaMessage('pods "x" is forbidden: violates PodSecurity'), null);
  assert.equal(quotaMessage(undefined), null);
});
