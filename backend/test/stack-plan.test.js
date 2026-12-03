import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { stackPlan, checkBindMounts } from '../src/runtime/k8s/stack-plan.js';
import { symlinkSync } from 'fs';
import { getHostPort, setHostNetwork } from '../src/data.js';

// Real parser (docker compose config) + translator on a compose file on disk.
function repo(compose) {
  const dir = join(mkdtempSync(join(tmpdir(), 'loop-plan-')), 'git');
  mkdirSync(join(dir, 'client'), { recursive: true });
  writeFileSync(join(dir, 'docker-compose.yml'), compose);
  return dir;
}
const caps = { kvm: true, gpu: false, userns: true };

test('HOST_PORT is interpolated from the project allocation', async () => {
  const dir = repo(`services:
  web:
    build: .
    ports: ["\${HOST_PORT}:8080"]
    volumes: ["./client:/app/client:ro", "saves:/app/saves"]
    restart: unless-stopped
volumes:
  saves:
`);
  const plan = await stackPlan('demo', dir, caps);
  const web = plan.pod.spec.containers[0];
  assert.equal(web.ports[0].hostPort, getHostPort('demo'));
  assert.equal(web.ports[0].containerPort, 8080);
  assert.deepEqual(web.volumeMounts.map(m => m.subPath ?? m.name), ['client', 'vol-saves']);
  assert.equal(plan.pod.spec.volumes.find(v => v.name === 'repo').hostPath.path, '/data/demo/git');
});

test('host networking needs the per-project opt-in', async () => {
  const dir = repo('services:\n  srv:\n    image: busybox\n    network_mode: host\n');
  await assert.rejects(stackPlan('demo', dir, caps), /network_mode: host is not enabled/);
  setHostNetwork('demo', true);
  const plan = await stackPlan('demo', dir, caps);
  assert.equal(plan.pod.spec.hostNetwork, true);
  setHostNetwork('demo', false);
});

test('a broken compose file reports the parser error', async () => {
  const dir = repo('services:\n  web:\n    image: [oops\n');
  await assert.rejects(stackPlan('demo', dir, caps), (err) => err.status === 422 && /could not be read/.test(err.message));
});

test('bind mounts that resolve outside the repo through a symlink are refused', () => {
  const dir = repo('services: {}\n');
  symlinkSync('/etc', join(dir, 'evil'));
  symlinkSync('client', join(dir, 'fine'));
  const bind = source => ({ services: { web: { volumes: [{ type: 'bind', source, target: '/x' }] } } });
  assert.throws(() => checkBindMounts(bind(join(dir, 'evil')), dir), /resolves outside the repository/);
  assert.doesNotThrow(() => checkBindMounts(bind(join(dir, 'fine')), dir));
  assert.doesNotThrow(() => checkBindMounts(bind(join(dir, 'not-yet')), dir));
});
