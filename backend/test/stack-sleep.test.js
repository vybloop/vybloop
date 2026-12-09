import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wakeManifest, isAsleep, STATE, SAVED_POD } from '../src/runtime/k8s/stack-sleep.js';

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

test('asleep only with both annotations', () => {
  assert.equal(isAsleep(null), false);
  assert.equal(isAsleep({ metadata: { annotations: { [STATE]: 'asleep' } } }), false);
  assert.equal(isAsleep({ metadata: { annotations: { [STATE]: 'asleep', [SAVED_POD]: '{}' } } }), true);
});
