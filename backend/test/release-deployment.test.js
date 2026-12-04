import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translateStack } from '../src/runtime/k8s/compose.js';
import { releaseDeployment } from '../src/runtime/k8s/releases.js';
import { storageMounter } from '../src/runtime/k8s/instance.js';

const REPO = '/data/demo/release/1';
const plan = (services, over = {}) => translateStack({ name: 'demo', networks: { default: { name: 'demo_default' } }, services }, {
  projectId: 'demo', instance: 'test', repoPath: REPO, volumeDir: '/state/release-volumes/demo',
  mount: storageMounter({ hostDataRoot: '/srv/loop/data', hostStateRoot: '/srv/loop/state' }),
  registry: '127.0.0.1:5005/loop/test', caps: { kvm: false, gpu: false, userns: false }, hostNetwork: false,
  podName: 'release-demo', stack: 'release', annotations: { 'loop.release': '3' }, restartDefault: 'Always', ...over,
});
const svc = (over = {}) => ({ image: 'busybox:1.37', command: null, entrypoint: null, networks: { default: null }, ...over });

test('a release runs as a one-replica Recreate Deployment of its pod', () => {
  const { pod } = plan({ web: svc() });
  const d = releaseDeployment(pod, '2026-12-04T00:00:00.000Z');
  assert.equal(d.kind, 'Deployment');
  assert.equal(d.metadata.name, 'release-demo');
  assert.equal(d.spec.replicas, 1);
  assert.equal(d.spec.strategy.type, 'Recreate');
  // The Service selects the pod's labels; the Deployment's pods carry them.
  assert.deepEqual(d.spec.selector.matchLabels, pod.metadata.labels);
  assert.deepEqual(d.spec.template.metadata.labels, pod.metadata.labels);
  assert.equal(d.spec.template.metadata.annotations['loop.release'], '3');
  assert.equal(d.spec.template.metadata.annotations['loop.deployed'], '2026-12-04T00:00:00.000Z');
  assert.equal(d.spec.template.spec.restartPolicy, 'Always');
  assert.equal(d.spec.template.spec.containers[0].restartPolicy, undefined);
  assert.equal(d.spec.template.spec.automountServiceAccountToken, false);
});

test('a release service with no restart key restarts; explicit one-shot services keep theirs', () => {
  const { pod } = plan({ web: svc(), migrate: svc({ restart: 'no' }), worker: svc({ restart: 'on-failure' }) });
  const byName = Object.fromEntries(releaseDeployment(pod, 's').spec.template.spec.containers.map(c => [c.name, c.restartPolicy]));
  assert.deepEqual(byName, { web: undefined, migrate: 'Never', worker: 'OnFailure' });
});

test('dev stacks keep compose\'s default of no restart', () => {
  const { pod } = plan({ web: svc() }, { restartDefault: undefined, stack: 'dev', podName: 'stack-demo' });
  assert.equal(pod.spec.restartPolicy, 'Never');
});

test('a release where no service keeps running is refused', () => {
  const { pod } = plan({ job: svc({ restart: 'no' }), other: svc({ restart: 'on-failure' }) });
  assert.equal(pod.spec.restartPolicy, 'OnFailure');
  assert.throws(() => releaseDeployment(pod, 's'), /needs a service that keeps running/);
});
