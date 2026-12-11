// LOOP_POD_RESOURCES: default CPU and memory requests and limits for each kind
// of pod Loop creates, as JSON keyed by kind, each value in a container's
// `resources` shape:
//
//   {"agent":   {"requests": {"cpu": "100m", "memory": "256Mi"}, "limits": {"cpu": "4", "memory": "4Gi"}},
//    "shell":   {...}, "dev": {...}, "release": {...}, "buildkit": {...}}
//
// The values are per pod. In a pod with several containers, the containers
// that don't set a value themselves (a compose service's deploy.resources)
// share it evenly. Unset kinds and fields: whatever the namespace's LimitRange
// gives, as before. Also: what to say when there's no room for a pod.

export const POD_KINDS = ['agent', 'shell', 'dev', 'release', 'buildkit'];
// On a stack pod: each container's resources as Loop created it, as JSON
// keyed by container name (compose.js), for waking it (stack-sleep.js).
export const GIVEN_RESOURCES = 'loop.app/resources';
const FIELDS = ['requests', 'limits'];
const NAMES = ['cpu', 'memory'];

// cpu in millicores, memory in bytes; null if it doesn't parse.
export function parseQuantity(q, cpu = false) {
  const m = /^([0-9]+(?:\.[0-9]+)?)(m|k|M|G|T|Ki|Mi|Gi|Ti)?$/.exec(String(q ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  const mult = { '': 1, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40 }[m[2] || ''];
  return cpu ? Math.round(n * mult * 1000) : Math.round(n * mult);
}

function format(v, cpu) {
  if (cpu) return `${Math.max(1, Math.floor(v))}m`;
  const MiB = 2 ** 20;
  return v % MiB === 0 ? `${v / MiB}Mi` : String(Math.floor(v));
}

// The settings, checked: { kind: { requests: { cpu: mc, memory: bytes }, limits: {...} } }.
// Throws on anything it doesn't understand, so a typo isn't silently ignored.
export function podResourceSettings(env = process.env) {
  const raw = env.LOOP_POD_RESOURCES;
  if (!raw) return {};
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('LOOP_POD_RESOURCES is not valid JSON'); }
  const out = {};
  for (const [kind, res] of Object.entries(parsed || {})) {
    if (!POD_KINDS.includes(kind)) throw new Error(`LOOP_POD_RESOURCES: unknown pod kind "${kind}" (${POD_KINDS.join(', ')})`);
    out[kind] = {};
    for (const [field, vals] of Object.entries(res || {})) {
      if (!FIELDS.includes(field)) throw new Error(`LOOP_POD_RESOURCES.${kind}: unknown field "${field}"`);
      out[kind][field] = {};
      for (const [name, q] of Object.entries(vals || {})) {
        if (!NAMES.includes(name)) throw new Error(`LOOP_POD_RESOURCES.${kind}.${field}: only cpu and memory`);
        const v = parseQuantity(q, name === 'cpu');
        if (v === null || v <= 0) throw new Error(`LOOP_POD_RESOURCES.${kind}.${field}.${name}: "${q}" is not a quantity`);
        out[kind][field][name] = v;
      }
    }
  }
  return out;
}

let cached;
const settings = () => (cached ??= podResourceSettings());

// Fill in a pod spec's containers from the kind's defaults (in place;
// returns the spec). Values a container sets itself stay.
export function applyPodResources(spec, kind, defaults = settings()[kind]) {
  if (!defaults) return spec;
  const containers = spec.containers || [];
  const filled = new Map(containers.map(c => [c, new Set()]));
  for (const field of FIELDS) {
    for (const name of NAMES) {
      const total = defaults[field]?.[name];
      if (!total) continue;
      const open = containers.filter(c => c.resources?.[field]?.[name] === undefined);
      if (!open.length) continue;
      const share = format(total / open.length, name === 'cpu');
      for (const c of open) {
        c.resources = { ...c.resources, [field]: { ...c.resources?.[field], [name]: share } };
        filled.get(c).add(`${field}.${name}`);
      }
    }
  }
  // A request may not be above its limit: when one side came from here,
  // it gives way to the value the container set.
  for (const c of containers) {
    for (const name of NAMES) {
      const cpu = name === 'cpu';
      const req = parseQuantity(c.resources?.requests?.[name], cpu);
      const lim = parseQuantity(c.resources?.limits?.[name], cpu);
      if (req === null || lim === null || req <= lim) continue;
      if (filled.get(c).has(`requests.${name}`)) c.resources.requests[name] = c.resources.limits[name];
      else if (filled.get(c).has(`limits.${name}`)) c.resources.limits[name] = c.resources.requests[name];
    }
  }
  return spec;
}

// Running short, in words for the user. Two different things:
//   quota     this Loop's own limit (a ResourceQuota on its namespace): the
//             user can stop something.
//   capacity  the cluster has no room for the pod: waiting may help.

// "exceeded quota" from the API server, parsed; null for anything else.
//   pods "x" is forbidden: exceeded quota: q, requested: requests.cpu=100m,
//   used: requests.cpu=950m, limited: requests.cpu=1
// { resource, message, resources }: the first resource that's short, all of
// them in words, and as [{ resource, used, limit, needed }] (bytes, millicores
// or a count).
const QUOTA_ALIASES = { cpu: 'requests.cpu', memory: 'requests.memory' };
const bytes = v => (v >= 2 ** 30 ? `${Number((v / 2 ** 30).toFixed(2))} GiB` : `${Math.round(v / 2 ** 20)} MiB`);
const cores = v => `${Number((v / 1000).toFixed(2))} CPU`;

function quotaPart(name, used, limit, needed) {
  const cpu = name.endsWith('cpu');
  const show = q => { const v = parseQuantity(q, cpu); return v === null ? String(q) : cpu ? cores(v) : bytes(v); };
  if (name === 'limits.memory') return `${show(used)} of your ${show(limit)} memory allocation is in use, and this needs ${show(needed)}`;
  if (name === 'limits.cpu') return `${show(used)} of your ${show(limit)} allocation is in use, and this needs ${show(needed)}`;
  if (name === 'requests.memory' || name === 'requests.cpu') return `${show(used)} of the ${show(limit)}${cpu ? '' : ' of memory'} set aside for you is taken, and this needs ${show(needed)}`;
  return `${name}: ${used} of ${limit} taken, and this needs ${needed}`;
}

export function quotaShortage(text) {
  const m = /exceeded quota: [^,]+, requested: (\S+), used: (\S+), limited: (\S+)/.exec(String(text || ''));
  if (!m) return null;
  const list = s => Object.fromEntries(s.replace(/[.,]$/, '').split(',').map(kv => kv.split('=')).map(([k, v]) => [QUOTA_ALIASES[k] ?? k, v]));
  const [requested, used, limited] = [list(m[1]), list(m[2]), list(m[3])];
  const names = Object.keys(requested).filter(k => limited[k] !== undefined);
  if (!names.length) return null;
  return {
    resource: names[0],
    resources: names.map((k) => {
      const n = q => parseQuantity(q, k.endsWith('cpu')) ?? 0;
      return { resource: k, used: n(used[k] ?? '0'), limit: n(limited[k]), needed: n(requested[k]) };
    }),
    message: `You've reached your resource limit: ${names.map(k => quotaPart(k, used[k] ?? '0', limited[k], requested[k])).join('; ')}. `
      + 'Stop something you don\'t need (account menu, "What\'s running"), then try again.',
  };
}
export const quotaMessage = text => quotaShortage(text)?.message ?? null;

export const CAPACITY_MESSAGE = 'The Loop service is too busy. Wait a few minutes and try again.';

// Whether a pod isn't running for lack of room in the cluster: it can't be
// scheduled, or it was evicted from a node that ran low.
export function outOfCapacity(pod) {
  if (pod?.status?.reason === 'Evicted') return /low on resource/.test(pod.status.message || '');
  return (pod?.status?.conditions || []).some(c => c.type === 'PodScheduled' && c.status === 'False'
    && c.reason === 'Unschedulable' && /Insufficient |Too many pods/.test(c.message || ''));
}

// While Loop is still waiting for room.
export const CAPACITY_WAIT = 'The Loop service is too busy. Waiting for room';

export const capacityError = (before = '') => Object.assign(new Error(before + CAPACITY_MESSAGE), { capacity: true });

// What a pod counts for in a quota: { pods: 1, 'limits.memory': bytes,
// 'requests.memory': bytes, 'requests.cpu': millicores }. As Kubernetes counts
// it: the containers together, or the largest init container if that's more.
export function podUses(spec) {
  const out = { pods: 1 };
  for (const [field, name] of [['limits', 'memory'], ['requests', 'memory'], ['requests', 'cpu']]) {
    const of = c => parseQuantity(c.resources?.[field]?.[name], name === 'cpu') ?? 0;
    const sidecars = (spec.initContainers || []).filter(c => c.restartPolicy === 'Always');
    const inits = (spec.initContainers || []).filter(c => c.restartPolicy !== 'Always');
    const sum = [...(spec.containers || []), ...sidecars].reduce((a, c) => a + of(c), 0);
    out[`${field}.${name}`] = Math.max(sum, ...inits.map(of));
  }
  return out;
}
