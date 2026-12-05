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
// gives, as before. Also: quotaMessage, a plain explanation of the API
// server's "exceeded quota" refusals.

export const POD_KINDS = ['agent', 'shell', 'dev', 'release', 'buildkit'];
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

// "exceeded quota" from the API server, said plainly; null for anything else.
//   pods "x" is forbidden: exceeded quota: q, requested: requests.cpu=100m,
//   used: requests.cpu=950m, limited: requests.cpu=1
const LABELS = { 'requests.cpu': 'CPU requests', 'requests.memory': 'memory requests', 'limits.cpu': 'CPU limits', 'limits.memory': 'memory limits', cpu: 'CPU requests', memory: 'memory requests', pods: 'pods' };
export function quotaMessage(text) {
  const m = /exceeded quota: [^,]+, requested: (\S+), used: (\S+), limited: (\S+)/.exec(String(text || ''));
  if (!m) return null;
  const list = s => Object.fromEntries(s.replace(/[.,]$/, '').split(',').map(kv => kv.split('=')));
  const [requested, used, limited] = [list(m[1]), list(m[2]), list(m[3])];
  const parts = Object.keys(requested).filter(k => limited[k] !== undefined).map(k =>
    `${LABELS[k] ?? k}: ${used[k] ?? '0'} of ${limited[k]} in use, this needs ${requested[k]}`);
  return `Not enough room left in this Loop's resource quota (${parts.join('; ')}). Stop something that's running (a stack, a release, a terminal or an agent session) to free some.`;
}
