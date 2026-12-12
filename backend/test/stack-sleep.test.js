import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wakeManifest, isAsleep, STATE, SAVED_POD } from '../src/runtime/k8s/stack-sleep.js';
import { GIVEN_RESOURCES } from '../src/runtime/k8s/resources.js';

test('the pod to wake keeps what Loop created and drops what the cluster added', () => {
  const live = {
    apiVersion: 'v1', kind: 'Pod',
    metadata: { name: 'stack-demo', uid: 'u1', resourceVersion: '9', creationTimestamp: 'x', labels: { 'loop.stack': 'dev' }, ownerReferences: [] },
    spec: {
      nodeName: 'node-1', priority: 0, serviceAccount: 'default', serviceAccountName: 'default',
      runtimeClassName: 'gvisor',
      volumes: [{ name: 'data', emptyDir: {} }, { name: 'kube-api-access-abcde', projected: {} }],
      initContainers: [{ name: 'seed', image: 'r/seed@sha256:1', volumeMounts: [{ name: 'kube-api-access-abcde', mountPath: '/var/run/secrets' }] }],
      containers: [{ name: 'web', image: 'r/web@sha256:2', ports: [{ containerPort: 8080, protocol: 'TCP' }],
        volumeMounts: [{ name: 'data', mountPath: '/data' }, { name: 'kube-api-access-abcde', mountPath: '/var/run/secrets' }] }],
    },
    status: { phase: 'Running', podIP: '10.0.0.5' },
  };
  const m = wakeManifest(live);
  assert.deepEqual(m.metadata, { name: 'stack-demo', labels: { 'loop.stack': 'dev' } });
  assert.equal(m.status, undefined);
  assert.equal(m.spec.nodeName, undefined);
  assert.equal(m.spec.priority, undefined);
  assert.equal(m.spec.runtimeClassName, 'gvisor');
  assert.deepEqual(m.spec.volumes, [{ name: 'data', emptyDir: {} }]);
  assert.deepEqual(m.spec.containers[0].volumeMounts, [{ name: 'data', mountPath: '/data' }]);
  assert.deepEqual(m.spec.initContainers[0].volumeMounts, []);
  assert.equal(m.spec.containers[0].image, 'r/web@sha256:2');
});

test('the pod to wake gets the resources Loop gave it, not a resize made while it ran', () => {
  const given = { web: { requests: { cpu: '100m' }, limits: { cpu: '2', memory: '1Gi' } } };
  const live = {
    metadata: { name: 'stack-demo', annotations: { [GIVEN_RESOURCES]: JSON.stringify(given) } },
    spec: { containers: [
      { name: 'web', image: 'w', resources: { requests: { cpu: '100m' }, limits: { cpu: '300m', memory: '1Gi' } } },
      { name: 'side', image: 's', resources: { limits: { cpu: '50m' } } },
    ] },
  };
  const m = wakeManifest(live);
  assert.deepEqual(m.spec.containers[0].resources, given.web);
  assert.deepEqual(m.spec.containers[1].resources, { limits: { cpu: '50m' } }, 'not recorded: as it runs');
  assert.equal(m.metadata.annotations[GIVEN_RESOURCES], JSON.stringify(given), 'kept for the next sleep');
  const old = wakeManifest({ ...live, metadata: { name: 'stack-demo' } });
  assert.deepEqual(old.spec.containers[0].resources.limits.cpu, '300m', 'a pod from before: as it runs');
});

test('asleep only with both annotations', () => {
  assert.equal(isAsleep(null), false);
  assert.equal(isAsleep({ metadata: { annotations: { [STATE]: 'asleep' } } }), false);
  assert.equal(isAsleep({ metadata: { annotations: { [STATE]: 'asleep', [SAVED_POD]: '{}' } } }), true);
});

test('the quiet time: the caller\'s, else idle sandboxes\', else 30 minutes', async () => {
  const { quietMs, MAX_QUIET_MINUTES } = await import('../src/runtime/k8s/stack-sleep.js');
  assert.equal(quietMs(undefined, 0), 30 * 60_000);
  assert.equal(quietMs(null, 45), 45 * 60_000);
  assert.equal(quietMs(60, 45), 60 * 60_000);
  assert.equal(quietMs(5, 45), 5 * 60_000, 'shorter than the sandboxes\' too: the caller knows');
  for (const bad of [0, -1, '30', NaN, Infinity, MAX_QUIET_MINUTES + 1]) assert.equal(quietMs(bad, 30), null, String(bad));
});
