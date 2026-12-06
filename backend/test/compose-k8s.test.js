import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translateStack, fillImages, stackPodName, stackService, KVM_RESOURCE, GPU_RUNTIME_CLASS } from '../src/runtime/k8s/compose.js';
import { appUrls } from '../src/app-urls.js';
import { storageMounter } from '../src/runtime/k8s/instance.js';

// Synthetic models in the shape `docker compose config --format json` emits
// (normalized: absolute paths, long-form ports and volumes, null command).
const REPO = '/data/demo/git';
const ctx = (over = {}) => ({
  projectId: 'demo',
  instance: 'test',
  repoPath: REPO,
  volumeDir: '/state/volumes/demo',
  mount: storageMounter({ hostDataRoot: '/srv/loop/data', hostStateRoot: '/srv/loop/state' }),
  registry: '127.0.0.1:5005/loop/test',
  caps: { kvm: true, gpu: false, userns: true },
  hostNetwork: false,
  ...over,
});
const svc = (over = {}) => ({
  build: { context: REPO, dockerfile: 'Dockerfile' },
  command: null,
  entrypoint: null,
  networks: { default: null },
  ...over,
});
const model = (services, extra = {}) => ({ name: 'demo', networks: { default: { name: 'demo_default' } }, services, ...extra });
const port = (published, target) => ({ mode: 'ingress', target, published: String(published), protocol: 'tcp' });

test('a single built service publishing HOST_PORT', () => {
  const plan = translateStack(model({ web: svc({ ports: [port(24001, 8080)], restart: 'unless-stopped' }) }), ctx());
  assert.deepEqual(plan.builds, [{
    service: 'web', ref: '127.0.0.1:5005/loop/test/stacks/demo/web', context: '', dockerfile: 'Dockerfile',
    args: {}, target: null, contexts: {},
  }]);
  const { spec, metadata } = plan.pod;
  assert.equal(metadata.name, 'stack-demo');
  assert.deepEqual(metadata.labels, { 'loop.instance': 'test', 'loop.project': 'demo', 'loop.kind': 'stack', 'loop.stack': 'dev' });
  assert.equal(spec.restartPolicy, 'Always');
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.hostUsers, false);
  assert.deepEqual(spec.containers, [{
    name: 'web', image: 'build:web', ports: [{ containerPort: 8080, hostPort: 24001, protocol: 'TCP' }],
  }]);
  assert.deepEqual(spec.hostAliases, [{ ip: '127.0.0.1', hostnames: ['web'] }]);
  const filled = fillImages(plan.pod, { web: '127.0.0.1:5005/loop/test/stacks/demo/web@sha256:abc' });
  assert.equal(filled.spec.containers[0].image, '127.0.0.1:5005/loop/test/stacks/demo/web@sha256:abc');
  assert.equal(plan.pod.spec.containers[0].image, 'build:web', 'fillImages does not mutate the plan');
});

test('legacy fixed host ports still publish', () => {
  const plan = translateStack(model({ game: svc({ ports: [port(9881, 9881)] }) }), ctx());
  assert.deepEqual(plan.pod.spec.containers[0].ports, [{ containerPort: 9881, hostPort: 9881, protocol: 'TCP' }]);
  assert.equal(plan.pod.spec.restartPolicy, 'Never');
});

test('bind mounts become subPaths of the repo volume', () => {
  const plan = translateStack(model({
    web: svc({
      volumes: [
        { type: 'bind', source: `${REPO}/client`, target: '/app/client', read_only: true, bind: {} },
        { type: 'bind', source: REPO, target: '/src', bind: {} },
      ],
    }),
  }), ctx());
  assert.deepEqual(plan.pod.spec.containers[0].volumeMounts, [
    { name: 'repo', mountPath: '/app/client', subPath: 'client', readOnly: true },
    { name: 'repo', mountPath: '/src' },
  ]);
  assert.deepEqual(plan.pod.spec.volumes, [{ name: 'repo', hostPath: { path: '/srv/loop/data/demo/git', type: 'Directory' } }]);
});

test('bind mounts and build contexts outside the repo are refused', () => {
  assert.throws(() => translateStack(model({
    web: svc({ volumes: [{ type: 'bind', source: '/etc', target: '/x', bind: {} }] }),
  }), ctx()), /bind mount "\/etc" is outside the repository/);
  assert.throws(() => translateStack(model({
    web: svc({ volumes: [{ type: 'bind', source: '/data/demo/git-evil', target: '/x', bind: {} }] }),
  }), ctx()), /outside the repository/);
  assert.throws(() => translateStack(model({ web: svc({ build: { context: '/data/other/git' } }) }), ctx()),
    /build context "\/data\/other\/git" is outside the repository/);
});

test('named volumes are per-project host directories, seeded from the image', () => {
  const plan = translateStack(model({
    os: svc({ volumes: [{ type: 'volume', source: 'disk', target: '/data', volume: {} }] }),
  }, { volumes: { disk: { name: 'demo_disk' } } }), ctx());
  const { spec } = plan.pod;
  assert.deepEqual(spec.containers[0].volumeMounts, [{ name: 'vol-disk', mountPath: '/data' }]);
  assert.deepEqual(spec.volumes.find(v => v.name === 'vol-disk'),
    { name: 'vol-disk', hostPath: { path: '/srv/loop/state/volumes/demo/disk', type: 'DirectoryOrCreate' } });
  assert.deepEqual(spec.volumes.find(v => v.name === 'img-os'),
    { name: 'img-os', image: { reference: 'build:os', pullPolicy: 'IfNotPresent' } });
  assert.equal(spec.initContainers.length, 1);
  assert.equal(spec.initContainers[0].command.at(-1), '/data');
  assert.deepEqual(plan.volumes, ['/state/volumes/demo/disk']);
  assert.equal(plan.pod.metadata.annotations['loop.volumes'], JSON.stringify(['/state/volumes/demo/disk']));
  const filled = fillImages(plan.pod, { os: 'reg/os@sha256:1' });
  assert.equal(filled.spec.volumes.find(v => v.name === 'img-os').image.reference, 'reg/os@sha256:1');
});

test('nocopy volumes are not seeded; external and anonymous volumes are refused', () => {
  const plan = translateStack(model({
    os: svc({ volumes: [{ type: 'volume', source: 'disk', target: '/data', volume: { nocopy: true } }] }),
  }), ctx());
  assert.equal(plan.pod.spec.initContainers, undefined);
  assert.throws(() => translateStack(model({ os: svc() }, { volumes: { disk: { external: true } } }), ctx()), /external volumes/);
  assert.throws(() => translateStack(model({
    os: svc({ volumes: [{ type: 'volume', target: '/data', volume: {} }] }),
  }), ctx()), /anonymous volumes/);
});

test('KVM devices request the device-plugin resource and skip the user namespace', () => {
  const plan = translateStack(model({
    os: svc({ devices: [{ source: '/dev/kvm', target: '/dev/kvm', permissions: 'rwm' }], init: true }),
  }), ctx());
  const { spec } = plan.pod;
  assert.deepEqual(spec.containers[0].resources, { limits: { [KVM_RESOURCE]: 1 } });
  assert.equal(spec.hostUsers, undefined);
  assert.equal(spec.shareProcessNamespace, true, 'init: true maps to the pause process as PID 1');
  assert.throws(() => translateStack(model({ os: svc({ devices: ['/dev/kvm:/dev/kvm'] }) }), ctx({ caps: { kvm: false } })),
    /no KVM device plugin/);
  assert.throws(() => translateStack(model({ os: svc({ devices: ['/dev/fuse:/dev/fuse'] }) }), ctx()), /only \/dev\/kvm/);
});

test('GPU reservations use the standard compose syntax, mapped like Docker --gpus', () => {
  const gpuSvc = (device) => svc({
    deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', capabilities: [['gpu']], ...device }] } } },
  });
  const caps = { kvm: false, gpu: true, gpuCount: 2, userns: true };
  const run = (device, c = caps) => translateStack(model({ ml: gpuSvc(device), web: svc() }), ctx({ caps: c })).pod.spec;
  const env = (spec, name) => spec.containers[0].env.find(e => e.name === name)?.value;

  const all = run({ count: 'all' });
  assert.equal(all.runtimeClassName, GPU_RUNTIME_CLASS);
  assert.equal(all.hostUsers, undefined, 'no user namespace with a GPU');
  assert.equal(env(all, 'NVIDIA_VISIBLE_DEVICES'), 'all');
  assert.equal(env(all, 'NVIDIA_DRIVER_CAPABILITIES'), 'compute,utility');
  assert.equal(all.containers[1].env?.find(e => e.name === 'NVIDIA_VISIBLE_DEVICES'), undefined, 'only the service that asked');
  assert.equal(env(run({}), 'NVIDIA_VISIBLE_DEVICES'), 'all', 'no count = all');
  assert.equal(env(run({ count: 2 }), 'NVIDIA_VISIBLE_DEVICES'), '0,1');
  assert.equal(env(run({ device_ids: ['1'] }), 'NVIDIA_VISIBLE_DEVICES'), '1');
  assert.equal(env(run({ count: 1, capabilities: [['gpu', 'graphics', 'utility']] }), 'NVIDIA_DRIVER_CAPABILITIES'), 'graphics,utility');
  assert.throws(() => run({ count: 3 }), /reserves 3 GPUs, but this host has 2/);
  // What `docker-compose config` really emits for `count: all`: -1, flat
  // capabilities, and an empty placement it adds to every deploy block.
  const parsed = svc({ deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: -1, capabilities: ['gpu'] }] } }, placement: {} } });
  const real = translateStack(model({ ml: parsed }), ctx({ caps })).pod.spec;
  assert.equal(env(real, 'NVIDIA_VISIBLE_DEVICES'), 'all');
  assert.throws(() => translateStack(model({ ml: svc({ deploy: { placement: { constraints: ['node.role==manager'] } } }) }), ctx({ caps })), /deploy.placement is not supported/);
  assert.throws(() => run({ count: 1 }, { ...caps, gpu: false, gpuCount: 0 }), /no GPU set up for Loop/);

  const plain = translateStack(model({ web: svc() }), ctx({ caps })).pod.spec;
  assert.equal(plain.runtimeClassName, undefined);
  assert.equal(plain.hostUsers, false);
});

test('host networking is opt-in per project', () => {
  const m = model({ bedrock: svc({ network_mode: 'host', ports: [port(19132, 19132)] }) });
  assert.throws(() => translateStack(m, ctx()), /network_mode: host is not enabled for this project/);
  const { spec } = translateStack(m, ctx({ hostNetwork: true })).pod;
  assert.equal(spec.hostNetwork, true);
  assert.equal(spec.hostUsers, undefined);
  assert.equal(spec.hostAliases, undefined);
  assert.deepEqual(spec.containers[0].ports, [{ containerPort: 19132, protocol: 'TCP' }]);
});

test('unsupported keys fail with the service and key', () => {
  assert.throws(() => translateStack(model({ loop: svc({ privileged: true }) }), ctx()),
    /service "loop": "privileged" is not supported under k8s/);
  assert.throws(() => translateStack(model({ web: svc({ cap_add: ['NET_ADMIN'] }) }), ctx()), /"cap_add" is not supported/);
  assert.throws(() => translateStack(model({ web: svc() }, { secrets: {} }), ctx()), /top-level "secrets"/);
  assert.throws(() => translateStack(model({ web: svc({ deploy: { replicas: 2 } }) }), ctx()), /deploy.replicas/);
});

test('multi-service stacks: shared aliases, ordered builds with service contexts', () => {
  const plan = translateStack(model({
    birdsense: svc({
      build: { context: `${REPO}/birdsense`, dockerfile: 'Dockerfile', additional_contexts: { birdnet: 'service:birdnet' } },
      user: 'root',
      environment: { BIRDSENSE_ADDR: ':8080', UNSET: null },
    }),
    birdnet: svc({ build: { context: `${REPO}/birdnet`, dockerfile: 'Dockerfile' } }),
  }), ctx());
  assert.deepEqual(plan.builds.map(b => b.service), ['birdnet', 'birdsense']);
  assert.deepEqual(plan.builds[1].contexts, { birdnet: { service: 'birdnet' } });
  assert.equal(plan.builds[1].context, 'birdsense');
  const bs = plan.pod.spec.containers.find(c => c.name === 'birdsense');
  assert.deepEqual(bs.securityContext, { runAsUser: 0 });
  assert.deepEqual(bs.env, [{ name: 'BIRDSENSE_ADDR', value: ':8080' }]);
  assert.deepEqual(plan.pod.spec.hostAliases[0].hostnames.sort(), ['birdnet', 'birdsense']);
});

test('command, entrypoint, healthcheck and restart policies', () => {
  const plan = translateStack(model({
    web: svc({
      entrypoint: ['/bin/app'], command: ['--port', '8080'], working_dir: '/srv', tty: true, stdin_open: true,
      healthcheck: { test: ['CMD-SHELL', 'curl -f localhost:8080'], interval: '10s', timeout: '1m30s', retries: 5 },
      restart: 'on-failure:3',
    }),
  }), ctx());
  const c = plan.pod.spec.containers[0];
  assert.deepEqual(c.command, ['/bin/app']);
  assert.deepEqual(c.args, ['--port', '8080']);
  assert.equal(c.workingDir, '/srv');
  assert.equal(c.tty, true);
  assert.equal(c.stdin, true);
  assert.deepEqual(c.readinessProbe, {
    exec: { command: ['sh', '-c', 'curl -f localhost:8080'] }, periodSeconds: 10, timeoutSeconds: 90, failureThreshold: 5,
  });
  assert.equal(plan.pod.spec.restartPolicy, 'OnFailure');
  const mixed = translateStack(model({ a: svc({ restart: 'no' }), b: svc({ restart: 'always' }), c: svc() }), ctx());
  assert.equal(mixed.pod.spec.restartPolicy, 'Always');
  assert.deepEqual(mixed.pod.spec.containers.map(c => c.restartPolicy), ['Never', undefined, 'Never'],
    'one-shot services keep restart: no next to an always-on one');
  assert.deepEqual(mixed.warnings, []);
});

test('long project ids give valid, distinct pod names', () => {
  const a = stackPodName(`${'x'.repeat(60)}--feature-one`);
  const b = stackPodName(`${'x'.repeat(60)}--feature-two`);
  assert.ok(a.length <= 63 && b.length <= 63);
  assert.notEqual(a, b);
  assert.match(a, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
});

test('a stack gets a Service for its published ports; host ports can be turned off', () => {
  const m = model({
    web: svc({ ports: [port(24001, 8080)] }),
    api: svc({ ports: [port(24002, 3000)] }),
    db: svc({ image: 'postgres:16', build: undefined }),
  });
  const withHost = translateStack(m, ctx());
  const service = stackService(withHost.pod);
  assert.equal(service.metadata.name, 'stack-demo');
  assert.equal(service.metadata.labels['loop.published'], 'dev');
  assert.deepEqual(service.spec.selector, withHost.pod.metadata.labels);
  assert.deepEqual(service.spec.ports.map(p => [p.name, p.port, p.targetPort]), [['p8080-tcp', 8080, 8080], ['p3000-tcp', 3000, 3000]]);

  const noHost = translateStack(m, ctx({ hostPorts: false }));
  const ports = noHost.pod.spec.containers.flatMap(c => c.ports || []);
  assert.deepEqual(ports, [{ containerPort: 8080, protocol: 'TCP' }, { containerPort: 3000, protocol: 'TCP' }]);
  assert.deepEqual(stackService(noHost.pod).spec.ports, service.spec.ports);

  // Nothing published, or host networking: no Service.
  assert.equal(stackService(translateStack(model({ db: svc({ image: 'postgres:16', build: undefined }) }), ctx()).pod), null);
});

test('app URLs come from the template when one is set', () => {
  const ports = [{ containerPort: 8080, protocol: 'tcp', hostPort: 24001 }, { containerPort: 3000, protocol: 'tcp' }];
  assert.deepEqual(appUrls('demo', ports, { template: '' }), ports);
  assert.deepEqual(appUrls('demo--feat', ports, { template: 'https://{kind}-{project}.apps.test' }).map(p => p.url),
    ['https://dev-demo--feat.apps.test', undefined]);
  assert.deepEqual(appUrls('demo', ports, { template: 'https://{project}-{port}.apps.test' }).map(p => p.url),
    ['https://demo-8080.apps.test', 'https://demo-3000.apps.test']);
});

test('with a storage claim, every mount is a subPath of the one claim volume', () => {
  const plan = translateStack(model({
    web: svc({
      ports: [port(24001, 8080)],
      volumes: [
        { type: 'bind', source: `${REPO}/client`, target: '/app/client', bind: {}, read_only: true },
        { type: 'bind', source: REPO, target: '/src', bind: {} },
        { type: 'volume', source: 'saves', target: '/app/saves', volume: {} },
      ],
    }),
  }, { volumes: { saves: { name: 'demo_saves' } } }), ctx({
    mount: storageMounter({ claim: 'loop-data' }),
    affinity: { podAffinity: { x: 1 } },
  }));
  const { spec } = plan.pod;
  assert.deepEqual(spec.volumes.filter(v => !v.image), [{ name: 'storage', persistentVolumeClaim: { claimName: 'loop-data' } }]);
  assert.deepEqual(spec.containers[0].volumeMounts, [
    { name: 'storage', mountPath: '/app/client', subPath: 'data/demo/git/client', readOnly: true },
    { name: 'storage', mountPath: '/src', subPath: 'data/demo/git' },
    { name: 'storage', mountPath: '/app/saves', subPath: 'state/volumes/demo/saves' },
  ]);
  assert.deepEqual(spec.initContainers[0].volumeMounts[0], { name: 'storage', mountPath: '/loop-volume', subPath: 'state/volumes/demo/saves' });
  assert.deepEqual(spec.affinity, { podAffinity: { x: 1 } });
});

test('storage paths outside /data and /state, or with .., are refused', () => {
  const mount = storageMounter({ claim: 'c' });
  assert.throws(() => mount('/etc', 'x'), /not a Loop storage path/);
  assert.throws(() => mount('/data/demo/../../etc', 'x'), /not a Loop storage path/);
  assert.deepEqual(mount('/state', 'x').subPath, 'state');
});

test('without host access, KVM, GPUs and host networking are refused as unavailable', () => {
  const caps = { kvm: false, gpu: false, gpuCount: 0, userns: true, hostAccess: false };
  const gpu = svc({ deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: 1, capabilities: [['gpu']] }] } } } });
  assert.throws(() => translateStack(model({ os: svc({ devices: ['/dev/kvm:/dev/kvm'] }) }), ctx({ caps })), /\/dev\/kvm is not available on this Loop/);
  assert.throws(() => translateStack(model({ ml: gpu }), ctx({ caps })), /GPUs are not available on this Loop/);
  // Even for a project that had host networking enabled before.
  assert.throws(() => translateStack(model({ srv: svc({ network_mode: 'host' }) }), ctx({ caps, hostNetwork: true })),
    /network_mode: host is not available on this Loop/);
  assert.ok(translateStack(model({ web: svc({ ports: [port(24001, 8080)] }) }), ctx({ caps })).pod);
});

test('image pull secrets reach the stack pod', () => {
  const secrets = [{ name: 'registry-pull' }];
  const { pod } = translateStack(model({ web: svc({ ports: [port(24001, 8080)] }) }), ctx({ imagePullSecrets: secrets }));
  assert.deepEqual(pod.spec.imagePullSecrets, secrets);
  assert.equal(translateStack(model({ web: svc() }), ctx()).pod.spec.imagePullSecrets, undefined);
});

test('the configured RuntimeClass, unless the pod needs the GPU one', () => {
  const { pod } = translateStack(model({ web: svc() }), ctx({ runtimeClass: 'gvisor' }));
  assert.equal(pod.spec.runtimeClassName, 'gvisor');
  assert.equal(translateStack(model({ web: svc() }), ctx()).pod.spec.runtimeClassName, undefined);
  const gpu = svc({ deploy: { resources: { reservations: { devices: [{ driver: 'nvidia', count: 1, capabilities: [['gpu']] }] } } } });
  const caps = { kvm: false, gpu: true, gpuCount: 1, userns: true };
  assert.equal(translateStack(model({ ml: gpu }), ctx({ caps, runtimeClass: 'gvisor' })).pod.spec.runtimeClassName, GPU_RUNTIME_CLASS);
});

test('Prometheus scrape labels become the pod\'s annotations; one service per stack', () => {
  const { pod, warnings } = translateStack(model({
    web: svc({ labels: { 'prometheus.io/scrape': 'true', 'prometheus.io/port': '9100' } }),
    worker: svc({ labels: ['prometheus.io/scrape=true', 'prometheus.io/port=9200', 'prometheus.io/path=/stats'] }),
    db: svc({ labels: { 'prometheus.io/scrape': 'true' } }),
    other: svc({ labels: { 'com.example': 'x' } }),
  }), ctx({ stack: 'release', annotations: { 'loop.release': '3' } }));
  assert.deepEqual(pod.metadata.annotations, {
    'prometheus.io/scrape': 'true', 'prometheus.io/port': '9100', 'prometheus.io/path': '/metrics', 'loop.release': '3',
  });
  assert.ok(warnings.some(w => /service "worker": only one service per stack/.test(w)));
  assert.ok(warnings.some(w => /service "db": prometheus.io\/scrape needs prometheus.io\/port/.test(w)));
  const one = translateStack(model({ worker: svc({ labels: ['prometheus.io/scrape=true', 'prometheus.io/port=9200', 'prometheus.io/path=/stats'] }) }), ctx());
  assert.equal(one.pod.metadata.annotations['prometheus.io/path'], '/stats');
  const bad = translateStack(model({ web: svc({ labels: { 'prometheus.io/scrape': 'true', 'prometheus.io/port': '9100', 'prometheus.io/path': 'http://x/' } }) }), ctx());
  assert.equal(bad.pod.metadata.annotations, undefined);
  assert.ok(bad.warnings.some(w => /plain path/.test(w)));
  assert.equal(translateStack(model({ web: svc() }), ctx()).pod.metadata.annotations, undefined, 'none without the labels');
});
