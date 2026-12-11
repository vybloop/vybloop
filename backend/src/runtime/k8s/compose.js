// Compose → Kubernetes, for app stacks on k3s.
//
// Input is the *normalized* compose model from `docker compose config --format
// json` (the reference parser: interpolation, env_file, profiles, extends and
// defaults are already resolved). Output is a plan: the images to build and one
// Pod running every service as a container. Pure: no I/O, no cluster access.
//
// Semantics follow podman-compose, which is what stacks ran on before: every
// service of a stack shares one pod and so one network namespace. Services reach
// each other on localhost and by service name (hostAliases → 127.0.0.1), and a
// published port binds the host port directly (hostPort), whatever its number.
//
// Strict by design. Every key in the model is either mapped, deliberately
// ignored (it has no effect inside a single pod), or an error naming the service
// and key. Nothing is silently dropped: a stack either runs the way its compose
// file says or doesn't start, with the reason.
//
// Paths: the model's paths are as Loop sees them (`ctx.repoPath`, e.g.
// /data/<id>/git); `ctx.mount` (instance.js storageMounter) turns a Loop path
// into a pod volume. Bind mounts never become volumes of their own. They are
// subPaths of the repo's volume, so a symlink an agent plants in the repo
// can't point a mount outside it: the kubelet refuses a subPath that resolves
// outside its volume. With host directories that volume is the repo itself;
// with a storage claim it is the whole claim, so stack-plan.js also refuses
// bind mounts that resolve outside the repo before the pod is made.

import { applyPodResources, GIVEN_RESOURCES } from './resources.js';

// Keys handled per service. Anything else in a service is an error.
const SERVICE_KEYS = new Set([
  'build', 'image', 'command', 'entrypoint', 'environment', 'ports', 'volumes', 'restart',
  'working_dir', 'user', 'tty', 'stdin_open', 'init', 'healthcheck', 'devices', 'deploy',
  'network_mode', 'extra_hosts',
  // No effect when every service shares one pod: ordering, naming, networks
  // (all services already share one namespace) and metadata.
  'depends_on', 'networks', 'container_name', 'hostname', 'labels', 'expose', 'pull_policy', 'profiles',
]);
const TOP_KEYS = new Set(['name', 'services', 'volumes', 'networks']);
const BUILD_KEYS = new Set(['context', 'dockerfile', 'args', 'target', 'additional_contexts']);
const HEALTHCHECK_KEYS = new Set(['test', 'interval', 'timeout', 'retries', 'start_period', 'start_interval', 'disable']);
const DEPLOY_KEYS = new Set(['resources']);

export const KVM_RESOURCE = 'loop.internal/kvm';
// GPUs go to pods the way Docker's `--gpus` gives them to containers: the
// NVIDIA container runtime (RuntimeClass `nvidia`, which k3s sets up when it
// finds nvidia-container-toolkit) exposes the devices NVIDIA_VISIBLE_DEVICES
// names. No device plugin and no k8s accounting, so every pod can use every GPU
// and they compete for VRAM, as under Docker.
export const GPU_RUNTIME_CLASS = 'nvidia';
export const SEED_IMAGE = 'docker.io/library/busybox:1.37';

export class TranslateError extends Error {}

// Prometheus scrape annotations: a service's compose labels
// `prometheus.io/scrape: "true"`, `prometheus.io/port` and, optionally,
// `prometheus.io/path` (default /metrics) become the same annotations on the
// stack's pod, where Kubernetes-aware scrapers look for them. One port per
// pod (all services share its network), so the first service that asks for
// it wins. Returns { annotations } or { warning }; null when the service
// doesn't ask.
export function scrapeAnnotations(service, labels) {
  const map = Array.isArray(labels)
    ? Object.fromEntries(labels.map(l => { const i = String(l).indexOf('='); return i < 0 ? [String(l), ''] : [l.slice(0, i), l.slice(i + 1)]; }))
    : (labels || {});
  const get = k => (map[k] == null ? '' : String(map[k]).trim());
  if (get('prometheus.io/scrape').toLowerCase() !== 'true') return null;
  const where = `service "${service}"`;
  const port = get('prometheus.io/port');
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    return { warning: `${where}: prometheus.io/scrape needs prometheus.io/port (a port number), so its metrics aren't collected` };
  }
  const path = get('prometheus.io/path') || '/metrics';
  if (!/^\/[A-Za-z0-9._~\/-]{0,200}$/.test(path)) {
    return { warning: `${where}: prometheus.io/path must be a plain path such as /metrics, so its metrics aren't collected` };
  }
  return { annotations: { 'prometheus.io/scrape': 'true', 'prometheus.io/port': String(Number(port)), 'prometheus.io/path': path } };
}

const fail = (msg) => { throw new TranslateError(msg); };

// DNS-1123 label from a compose service name (`my_service` → `my-service`).
function containerName(service) {
  const name = service.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  return name || fail(`service "${service}": its name has no usable characters`);
}

// "1m30s" / "500ms" / "10s" → whole seconds (compose durations).
function seconds(duration) {
  if (duration == null) return undefined;
  const units = { h: 3600, m: 60, s: 1, ms: 0.001, us: 1e-6, ns: 1e-9 };
  let total = 0;
  const re = /(\d+(?:\.\d+)?)(h|ms|us|ns|m|s)/g;
  let matched = '';
  for (const m of String(duration).matchAll(re)) {
    total += parseFloat(m[1]) * units[m[2]];
    matched += m[0];
  }
  if (matched !== String(duration)) fail(`invalid duration "${duration}"`);
  return Math.max(1, Math.round(total));
}

function inRepo(path, repoPath) {
  return path === repoPath || path.startsWith(`${repoPath}/`);
}

function relToRepo(path, repoPath, what) {
  if (!inRepo(path, repoPath)) fail(`${what} "${path}" is outside the repository; only paths inside it can be used`);
  return path === repoPath ? '' : path.slice(repoPath.length + 1);
}

function userSecurity(user, where) {
  const [u, g] = String(user).split(':');
  const id = (v, kind) => {
    if (v === 'root') return 0;
    if (/^\d+$/.test(v)) return Number(v);
    return fail(`${where}: user "${user}": the ${kind} must be numeric (or "root") under k8s`);
  };
  return { runAsUser: id(u, 'user'), ...(g !== undefined ? { runAsGroup: id(g, 'group') } : {}) };
}

function probe(hc, where) {
  for (const k of Object.keys(hc)) if (!HEALTHCHECK_KEYS.has(k)) fail(`${where}: healthcheck.${k} is not supported`);
  if (hc.disable) return undefined;
  const test = Array.isArray(hc.test) ? hc.test : ['CMD-SHELL', hc.test];
  let command;
  if (test[0] === 'NONE') return undefined;
  if (test[0] === 'CMD') command = test.slice(1);
  else if (test[0] === 'CMD-SHELL') command = ['sh', '-c', test.slice(1).join(' ')];
  else fail(`${where}: healthcheck.test must start with CMD, CMD-SHELL or NONE`);
  return {
    exec: { command },
    periodSeconds: seconds(hc.interval) ?? 30,
    timeoutSeconds: seconds(hc.timeout) ?? 30,
    failureThreshold: hc.retries ?? 3,
    ...(hc.start_period ? { initialDelaySeconds: seconds(hc.start_period) } : {}),
  };
}

// The GPU request in deploy.resources.reservations.devices as the NVIDIA
// runtime's env ({ devices, capabilities }), or null when there is none. Like
// Docker: `count: N` is the first N GPUs, `all` (or no count) every GPU,
// `device_ids` those GPUs; capabilities besides `gpu` (compute, utility,
// graphics…) become NVIDIA_DRIVER_CAPABILITIES (default compute,utility).
function gpuRequest(devices, where, gpuCount) {
  if (!devices?.length) return null;
  let all = false;
  const ids = new Set();
  const driverCaps = new Set();
  for (const d of devices) {
    const caps = (d.capabilities || []).flat();
    if (!caps.includes('gpu')) fail(`${where}: only GPU device reservations are supported`);
    if (d.driver && d.driver !== 'nvidia') fail(`${where}: GPU driver "${d.driver}" is not supported (nvidia only)`);
    for (const c of caps) if (c !== 'gpu') driverCaps.add(c);
    if (d.device_ids) {
      if (d.count !== undefined) fail(`${where}: GPU count and device_ids can't be combined`);
      for (const id of d.device_ids) ids.add(String(id));
    } else if (d.count === 'all' || d.count === -1 || d.count === undefined) {
      all = true;
    } else {
      const n = Number(d.count);
      if (!Number.isInteger(n) || n < 1) fail(`${where}: GPU count "${d.count}" is not a positive number`);
      // (No GPU at all is reported by the caller.)
      if (gpuCount && n > gpuCount) fail(`${where}: reserves ${n} GPUs, but this host has ${gpuCount}`);
      for (let k = 0; k < n; k++) ids.add(String(k));
    }
  }
  return {
    devices: all ? 'all' : [...ids].join(','),
    capabilities: driverCaps.size ? [...driverCaps].join(',') : 'compute,utility',
  };
}

const isEmpty = (v) => v == null || (typeof v === 'object' && Object.keys(v).length === 0);

function resources(deploy, where, gpuCount) {
  const out = { limits: {}, requests: {} };
  if (!deploy) return { out, gpu: null };
  // The parser fills in empty defaults (always `placement: {}`), which ask for nothing.
  for (const [k, v] of Object.entries(deploy)) {
    if (!DEPLOY_KEYS.has(k) && !isEmpty(v)) fail(`${where}: deploy.${k} is not supported`);
  }
  const r = deploy.resources || {};
  for (const k of Object.keys(r)) if (!['limits', 'reservations'].includes(k)) fail(`${where}: deploy.resources.${k} is not supported`);
  const conv = (spec, into, what) => {
    for (const [k, v] of Object.entries(spec || {})) {
      if (k === 'cpus') into.cpu = String(v);
      else if (k === 'memory') into.memory = String(v);
      else if (k !== 'devices') fail(`${where}: deploy.resources.${what}.${k} is not supported`);
    }
  };
  conv(r.limits, out.limits, 'limits');
  conv(r.reservations, out.requests, 'reservations');
  if (r.limits?.devices) fail(`${where}: device limits are not supported; reserve GPUs under reservations.devices`);
  return { out, gpu: gpuRequest(r.reservations?.devices, where, gpuCount) };
}

const RESTART = { no: 'Never', always: 'Always', 'unless-stopped': 'Always', 'on-failure': 'OnFailure' };

// ctx:
//   projectId     the stack's project id (labels, names)
//   instance      Loop instance name (labels)
//   repoPath      the repo as the compose model sees it
//   repoStoragePath  optional: the repo's Loop storage path, when the model
//                 was read from elsewhere (default: repoPath)
//   volumeDir     the Loop path holding this stack's named volumes
//   mount         (path, name, { create }) -> { volume, subPath } (instance.js)
//   podName, stack, annotations  optional: name, loop.stack label (dev |
//                 release), extra annotations
//   affinity      optional: the pod's affinity
//   imagePullSecrets  optional: the pod's image pull secrets
//   runtimeClass  optional: the pod's RuntimeClass (a GPU pod gets the GPU one)
//   registry      image prefix for built images, e.g. 127.0.0.1:5005/loop/<instance>
//   caps          { kvm, gpu, gpuCount, userns, hostAccess } (hostAccess false:
//                 KVM, GPUs and host networking are unavailable here)
//   hostNetwork   whether this project may use network_mode: host
//   restartDefault  optional: the restart policy of a service with no
//                 `restart` key (default Never, as compose's "no")
//
// Returns { builds, pod, volumes (Loop paths of the named volumes), warnings } or throws a TranslateError whose
// message is meant for the user. builds are in dependency order: { service,
// ref, context, dockerfile, args, target, contexts } with contexts mapping a
// named build context to { local: dir } or { service: name } (that service's
// built image). The pod's containers carry `image: build:<service>` until
// fillImages() swaps in the pushed digests.
export function translateStack(model, ctx) {
  const warnings = [];
  for (const k of Object.keys(model)) {
    if (!TOP_KEYS.has(k) && !k.startsWith('x-')) fail(`top-level "${k}" is not supported`);
  }
  for (const [name, v] of Object.entries(model.volumes || {})) {
    if (v?.external) fail(`volume "${name}": external volumes are not supported`);
    if (v?.driver && v.driver !== 'local') fail(`volume "${name}": volume driver "${v.driver}" is not supported`);
    if (v?.driver_opts) fail(`volume "${name}": driver_opts are not supported`);
  }
  const services = Object.entries(model.services || {});
  if (services.length === 0) fail('the compose file has no services');

  const names = new Map();
  const builds = [];
  const containers = [];
  const volumes = new Map(); // pod volume name -> volume spec
  const seeds = [];
  const restarts = new Map(); // container -> its compose restart policy
  let hostNetwork = false;
  let kvm = false;
  let usesGpu = false;
  let init = false;
  const hostAliases = [];

  const namedVolumes = []; // Loop paths of the named volumes (storage.js lists their users)
  const mountOf = (path, name, opts) => {
    const { volume, subPath } = ctx.mount(path, name, opts);
    if (!volumes.has(volume.name)) volumes.set(volume.name, volume);
    return { name: volume.name, subPath };
  };
  const join = (a, b) => [a, b].filter(Boolean).join('/');
  let scrape = null; // { service, annotations }

  for (const [service, s] of services) {
    const where = `service "${service}"`;
    for (const k of Object.keys(s)) {
      if (!SERVICE_KEYS.has(k) && !k.startsWith('x-')) fail(`${where}: "${k}" is not supported under k8s`);
    }
    const sc = scrapeAnnotations(service, s.labels);
    if (sc?.warning) warnings.push(sc.warning);
    else if (sc && scrape) warnings.push(`${where}: only one service per stack can expose metrics to scrape; "${scrape.service}" already does, so these aren't collected`);
    else if (sc) scrape = { service, annotations: sc.annotations };
    const cname = containerName(service);
    if (names.has(cname)) fail(`services "${names.get(cname)}" and "${service}" map to the same container name "${cname}"`);
    names.set(cname, service);
    if (s.networks && Object.keys(s.networks).some(n => n !== 'default')) {
      warnings.push(`${where}: custom networks are ignored; all services of a stack share one network`);
    }

    // Image: built here, or used as named.
    let image;
    if (s.build) {
      for (const k of Object.keys(s.build)) if (!BUILD_KEYS.has(k)) fail(`${where}: build.${k} is not supported`);
      const context = relToRepo(s.build.context, ctx.repoPath, `${where}: build context`);
      const contexts = {};
      for (const [cn, src] of Object.entries(s.build.additional_contexts || {})) {
        if (src.startsWith('service:')) {
          const dep = src.slice('service:'.length);
          if (!model.services[dep]?.build) fail(`${where}: build context "${cn}" refers to service "${dep}", which isn't built`);
          contexts[cn] = { service: dep };
        } else if (src.startsWith('docker-image://')) {
          contexts[cn] = { image: src.slice('docker-image://'.length) };
        } else if (/^[a-z]+:\/\//.test(src)) {
          fail(`${where}: build context "${cn}" (${src}) is not supported`);
        } else {
          contexts[cn] = { local: relToRepo(src, ctx.repoPath, `${where}: build context "${cn}"`) };
        }
      }
      builds.push({
        service,
        ref: `${ctx.registry}/stacks/${ctx.projectId}/${cname}`,
        context,
        dockerfile: s.build.dockerfile || 'Dockerfile',
        args: Object.fromEntries(Object.entries(s.build.args || {}).filter(([, v]) => v != null)),
        target: s.build.target || null,
        contexts,
      });
      image = `build:${service}`;
    } else if (s.image) {
      image = s.image;
    } else {
      fail(`${where}: needs "build" or "image"`);
    }

    const c = { name: cname, image };
    if (s.entrypoint) c.command = s.entrypoint;
    if (s.command) c.args = s.command;
    if (s.working_dir) c.workingDir = s.working_dir;
    if (s.tty) c.tty = true;
    if (s.stdin_open) c.stdin = true;
    const env = Object.entries(s.environment || {})
      .filter(([, v]) => v != null)
      .map(([name, value]) => ({ name, value: String(value) }));
    if (env.length) c.env = env;
    if (s.user != null && s.user !== '') c.securityContext = userSecurity(s.user, where);
    if (s.init) init = true;
    const restart = s.restart ? RESTART[s.restart.split(':')[0]] : (ctx.restartDefault || 'Never');
    if (!restart) fail(`${where}: restart "${s.restart}" is not supported`);
    restarts.set(c, restart);
    if (s.healthcheck) {
      const p = probe(s.healthcheck, where);
      if (p) c.readinessProbe = p;
    }

    // network_mode: host is opt-in per project (and allowed by the admission
    // policy only for projects on its list).
    if (s.network_mode) {
      if (s.network_mode !== 'host') fail(`${where}: network_mode "${s.network_mode}" is not supported`);
      if (ctx.caps.hostAccess === false) {
        fail(`${where}: network_mode: host is not available on this Loop; publish "\${HOST_PORT}:<port>" instead`);
      }
      if (!ctx.hostNetwork) {
        fail(`${where}: network_mode: host is not enabled for this project. Enable host networking in the project's settings, or publish "\${HOST_PORT}:<port>" instead`);
      }
      hostNetwork = true;
    }

    for (const p of s.ports || []) {
      if (p.published == null || p.published === '') {
        warnings.push(`${where}: port ${p.target} has no host port, so it isn't published`);
        continue;
      }
      if (String(p.published).includes('-')) fail(`${where}: port ranges (${p.published}) are not supported`);
      // Every published port is listed (the stack's Service exposes it); it
      // also binds the host port unless host ports are off (ctx.hostPorts).
      const bindHost = !hostNetwork && ctx.hostPorts !== false;
      c.ports ??= [];
      c.ports.push({
        containerPort: p.target,
        ...(bindHost ? { hostPort: Number(p.published) } : {}),
        protocol: (p.protocol || 'tcp').toUpperCase(),
        ...(p.host_ip && bindHost ? { hostIP: p.host_ip } : {}),
      });
    }

    for (const v of s.volumes || []) {
      c.volumeMounts ??= [];
      if (v.type === 'bind') {
        const rel = relToRepo(v.source, ctx.repoPath, `${where}: bind mount`);
        const repo = mountOf(ctx.repoStoragePath || ctx.repoPath, 'repo');
        const subPath = join(repo.subPath, rel);
        c.volumeMounts.push({
          name: repo.name, mountPath: v.target, ...(subPath ? { subPath } : {}), ...(v.read_only ? { readOnly: true } : {}),
        });
      } else if (v.type === 'volume') {
        if (!v.source) fail(`${where}: anonymous volumes (${v.target}) are not supported; name the volume`);
        const path = `${ctx.volumeDir}/${v.source}`;
        const vol = mountOf(path, `vol-${containerName(v.source)}`, { create: true });
        if (!namedVolumes.includes(path)) namedVolumes.push(path);
        c.volumeMounts.push({
          name: vol.name, mountPath: v.target, ...(vol.subPath ? { subPath: vol.subPath } : {}), ...(v.read_only ? { readOnly: true } : {}),
        });
        // Docker/podman fill a new, empty named volume with what the image has
        // at the mount point. A plain directory doesn't, so an init container does it.
        if (!v.volume?.nocopy) seeds.push({ service, container: cname, image, volume: vol, target: v.target });
      } else if (v.type === 'tmpfs') {
        const podName = `tmp-${containerName(service)}-${c.volumeMounts.length}`;
        volumes.set(podName, { name: podName, emptyDir: { medium: 'Memory' } });
        c.volumeMounts.push({ name: podName, mountPath: v.target });
      } else {
        fail(`${where}: ${v.type} volumes are not supported`);
      }
    }

    for (const d of s.devices || []) {
      const src = typeof d === 'string' ? d.split(':')[0] : d.source;
      const target = typeof d === 'string' ? (d.split(':')[1] || src) : d.target;
      if (src !== '/dev/kvm' || target !== '/dev/kvm') fail(`${where}: device "${src}" is not supported (only /dev/kvm)`);
      if (ctx.caps.hostAccess === false) fail(`${where}: /dev/kvm is not available on this Loop`);
      if (!ctx.caps.kvm) fail(`${where}: asks for /dev/kvm, but this host has no KVM device plugin`);
      kvm = true;
      c.resources ??= { limits: {} };
      c.resources.limits[KVM_RESOURCE] = 1;
    }

    const { out: res, gpu } = resources(s.deploy, where, ctx.caps.gpuCount || 0);
    if (gpu) {
      if (ctx.caps.hostAccess === false) fail(`${where}: GPUs are not available on this Loop`);
      if (!ctx.caps.gpu) fail(`${where}: reserves a GPU, but this host has no GPU set up for Loop`);
      usesGpu = true;
      c.env = [
        ...(c.env || []).filter(e => !['NVIDIA_VISIBLE_DEVICES', 'NVIDIA_DRIVER_CAPABILITIES'].includes(e.name)),
        { name: 'NVIDIA_VISIBLE_DEVICES', value: gpu.devices },
        { name: 'NVIDIA_DRIVER_CAPABILITIES', value: gpu.capabilities },
      ];
    }
    if (Object.keys(res.limits).length || Object.keys(res.requests).length) {
      c.resources = {
        ...(Object.keys({ ...c.resources?.limits, ...res.limits }).length ? { limits: { ...c.resources?.limits, ...res.limits } } : {}),
        ...(Object.keys(res.requests).length ? { requests: res.requests } : {}),
      };
    }

    for (const h of s.extra_hosts || []) {
      const [host, ip] = typeof h === 'string' ? h.split(/[:=](?=[^:=]*$)/) : [h.host, h.ip];
      if (!host || !ip) fail(`${where}: extra_hosts entry "${h}" is not host:ip`);
      hostAliases.push({ ip: ip === 'host-gateway' ? fail(`${where}: host-gateway is not supported`) : ip, hostnames: [host] });
    }

    containers.push(c);
  }

  // Order builds so a service's image exists before another build uses it as a
  // named context.
  const ordered = [];
  const visiting = new Set();
  const visit = (b) => {
    if (ordered.includes(b)) return;
    if (visiting.has(b)) fail(`build contexts of "${b.service}" form a cycle`);
    visiting.add(b);
    for (const src of Object.values(b.contexts)) {
      if (src.service) visit(builds.find(x => x.service === src.service));
    }
    visiting.delete(b);
    ordered.push(b);
  };
  builds.forEach(visit);

  // Each service keeps its own compose restart policy (a one-shot service with
  // `restart: "no"` next to an always-on one must not be restarted with it).
  // The pod gets the most permissive one, and containers that differ override
  // it (per-container restartPolicy, Kubernetes' ContainerRestartRules).
  const order = ['Never', 'OnFailure', 'Always'];
  const restartPolicy = [...restarts.values()].reduce((a, b) => (order.indexOf(b) > order.indexOf(a) ? b : a), 'Never');
  for (const [c, policy] of restarts) if (policy !== restartPolicy) c.restartPolicy = policy;

  // Every service name (and container name) resolves to the shared pod.
  if (!hostNetwork) {
    const aliases = [...new Set([...names.values(), ...names.keys()])];
    hostAliases.unshift({ ip: '127.0.0.1', hostnames: aliases });
  }

  // loop.stack tells a project's dev stack (Run/Stop) from its release, so
  // each one's Service selects only its own pod.
  const stack = ctx.stack || 'dev';
  const labels = {
    'loop.instance': ctx.instance,
    'loop.project': ctx.projectId,
    'loop.kind': 'stack',
    'loop.stack': stack,
  };
  const initContainers = seeds.map((seed, i) => ({
    name: `seed-${i}`,
    image: SEED_IMAGE,
    // An image volume shows the service image's filesystem; copy what it has at
    // the mount point into the volume, but only while the volume is empty —
    // exactly when Docker would.
    command: ['sh', '-c', 'if [ -z "$(ls -A /loop-volume)" ] && [ -d "/loop-image$1" ]; then cp -a "/loop-image$1/." /loop-volume/; fi', 'seed', seed.target],
    volumeMounts: [
      { name: seed.volume.name, mountPath: '/loop-volume', ...(seed.volume.subPath ? { subPath: seed.volume.subPath } : {}) },
      { name: `img-${seed.container}`, mountPath: '/loop-image', readOnly: true },
    ],
  }));
  for (const seed of seeds) {
    const name = `img-${seed.container}`;
    if (!volumes.has(name)) volumes.set(name, { name, image: { reference: seed.image, pullPolicy: 'IfNotPresent' } });
  }

  const spec = {
    restartPolicy,
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    terminationGracePeriodSeconds: 3,
    ...(init ? { shareProcessNamespace: true } : {}),
    ...(hostNetwork ? { hostNetwork: true, dnsPolicy: 'ClusterFirstWithHostNet' } : {}),
    // A user namespace when the node supports one. Not with host networking
    // (Kubernetes forbids the combination), KVM (Ubuntu's /dev/kvm is
    // root:kvm 0660, which a user-namespaced root can't open) or a GPU (the
    // NVIDIA runtime's hook isn't known to work in one).
    ...(ctx.caps.userns && !hostNetwork && !kvm && !usesGpu ? { hostUsers: false } : {}),
    // Containers that don't set NVIDIA_VISIBLE_DEVICES get no GPU from it.
    ...(usesGpu ? { runtimeClassName: GPU_RUNTIME_CLASS } : ctx.runtimeClass ? { runtimeClassName: ctx.runtimeClass } : {}),
    ...(hostAliases.length ? { hostAliases } : {}),
    ...(ctx.affinity ? { affinity: ctx.affinity } : {}),
    ...(ctx.imagePullSecrets ? { imagePullSecrets: ctx.imagePullSecrets } : {}),
    ...(initContainers.length ? { initContainers } : {}),
    containers,
    ...(volumes.size ? { volumes: [...volumes.values()] } : {}),
  };
  if (Object.values(spec).some(v => v === undefined)) fail('internal error: undefined field in pod spec');
  // ctx.podResources (tests): the settings by kind, instead of LOOP_POD_RESOURCES.
  if (ctx.podResources) applyPodResources(spec, stack, ctx.podResources[stack]);
  else applyPodResources(spec, stack);
  // What each container was given, as it was given: a running pod's
  // resources can be changed in place (an in-place resize), and waking a
  // sleeping stack recreates the pod from the running one (stack-sleep.js).
  const given = Object.fromEntries([...(spec.initContainers || []), ...spec.containers]
    .filter(c => c.resources).map(c => [c.name, c.resources]));

  return {
    builds: ordered,
    pod: {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: ctx.podName || stackPodName(ctx.projectId),
        labels,
        ...(ctx.annotations || namedVolumes.length || scrape || Object.keys(given).length ? {
          annotations: {
            ...scrape?.annotations,
            ...ctx.annotations,
            ...(namedVolumes.length ? { 'loop.volumes': JSON.stringify(namedVolumes) } : {}),
            ...(Object.keys(given).length ? { [GIVEN_RESOURCES]: JSON.stringify(given) } : {}),
          },
        } : {}),
      },
      spec,
    },
    volumes: namedVolumes,
    warnings,
  };
}

// The Service in front of a stack pod: one port per published port, labelled
// so whatever routes apps to hostnames can find it (`loop.published`: dev or
// release) and annotated with who may reach the app (`access`: { public,
// allowed: [emails] }; Loop only records this, whatever routes to the app
// enforces it). null for a host-network pod or one that publishes nothing.
export function stackService(pod, { access } = {}) {
  const kind = pod.metadata.labels['loop.stack'] || 'dev';
  if (pod.spec.hostNetwork) return null;
  const ports = pod.spec.containers.flatMap(c => c.ports || []).map(p => ({
    name: `p${p.containerPort}-${p.protocol.toLowerCase()}`,
    port: p.containerPort,
    targetPort: p.containerPort,
    protocol: p.protocol,
  }));
  if (!ports.length) return null;
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: pod.metadata.name,
      labels: { ...pod.metadata.labels, 'loop.published': kind },
      ...(access ? { annotations: accessAnnotations(access) } : {}),
    },
    spec: { selector: pod.metadata.labels, ports },
  };
}

export function accessAnnotations({ public: isPublic, allowed = [] }) {
  return {
    'loop.app/access': isPublic ? 'public' : 'private',
    'loop.app/allowed': allowed.join(','),
  };
}

export function releasePodName(projectId) {
  return boundedName('release', projectId);
}

// Replace `build:<service>` image placeholders with built image references.
export function fillImages(pod, images) {
  const swap = (ref) => (ref.startsWith('build:') ? images[ref.slice('build:'.length)] || fail(`no image built for ${ref}`) : ref);
  const spec = structuredClone(pod.spec);
  for (const c of [...spec.containers, ...(spec.initContainers || [])]) c.image = swap(c.image);
  for (const v of spec.volumes || []) if (v.image) v.image.reference = swap(v.image.reference);
  return { ...pod, spec };
}

// Pod name for a project's stack. Project ids are DNS-safe slugs already
// (workstreams add `--name`); long ones are shortened with a hash suffix.
export function stackPodName(projectId) {
  return boundedName('stack', projectId);
}

export function boundedName(prefix, id) {
  const name = `${prefix}-${id}`;
  if (name.length <= 63) return name;
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `${name.slice(0, 54)}-${h.toString(36).padStart(7, '0').slice(0, 7)}`.replace(/-+$/, '');
}

export function isTranslateError(err) {
  return err instanceof TranslateError;
}
