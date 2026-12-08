// Everything Loop runs in its work namespace, and the namespace's quota: what
// the "What's running" dialog shows.
import { getJson, listPods, selector } from './kubectl.js';
import { podState } from './stacks.js';
import { instance } from './instance.js';
import { parseQuantity, podUses } from './resources.js';

// The quantities shown, and whether they're CPU (millicores) or memory (bytes).
const SHOWN = { 'limits.memory': false, 'requests.memory': false, 'requests.cpu': true };

// A pod as an item, or null for one that isn't the user's to stop (the agent
// installer). Finished pods hold nothing.
export function runningItem(pod) {
  if (['Succeeded', 'Failed'].includes(pod.status?.phase)) return null;
  const l = pod.metadata.labels || {};
  const kind = { session: l['loop.session'], stack: l['loop.stack'] || 'dev', buildkit: 'buildkit' }[l['loop.kind']];
  if (!['agent', 'shell', 'dev', 'release', 'buildkit'].includes(kind)) return null;
  return {
    kind,
    projectId: l['loop.project'] ?? null,
    state: podState(pod),
    startedAt: pod.metadata.creationTimestamp,
    uses: podUses(pod.spec),
  };
}

// [{ resource, used, limit }] over the namespace's quotas (the fullest of each
// resource); [] without one, or when Loop may not read them.
export function quotaLimits(quotas) {
  const out = new Map();
  for (const q of quotas) {
    for (const [name, hard] of Object.entries(q.status?.hard || {})) {
      const resource = { memory: 'requests.memory', cpu: 'requests.cpu' }[name] ?? name;
      if (!(resource in SHOWN)) continue;
      const limit = parseQuantity(hard, SHOWN[resource]);
      const used = parseQuantity(q.status.used?.[name] ?? '0', SHOWN[resource]);
      if (!limit || used === null) continue;
      const prev = out.get(resource);
      if (!prev || used / limit > prev.used / prev.limit) out.set(resource, { resource, used, limit });
    }
  }
  return [...out.values()];
}

export async function listRunning() {
  const [pods, quotas] = await Promise.all([
    listPods(selector({ 'loop.instance': instance.name })),
    getJson(['get', 'resourcequotas']).then(l => l.items, () => []),
  ]);
  return { items: pods.map(runningItem).filter(Boolean), limits: quotaLimits(quotas) };
}
