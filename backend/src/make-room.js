// Making room: when something can't start because the namespace's quota is
// used up, stop just enough of what nobody is using, then let it try again.
// In this order:
//   1. the image builder, if nothing is being built;
//   2. the agents and shells quiet the longest, if quiet for QUIET_MS. An
//      agent also when a page has it open (the page says so, and Start picks
//      the conversation up again), but never one at work; a shell only when no
//      page has it open, since what ran in it is lost.
// Never a dev stack or a release, nor the sandboxes of the project that's
// starting something: that's where the user is. If all of it together isn't
// enough, nothing is stopped. Without a quota none of this happens.
export const QUIET_MS = 5 * 60_000;
// A sandbox with no terminal of ours attached (after a Loop restart): an agent
// at work there shows only in its API calls, which can be far apart.
export const QUIET_UNSEEN_MS = 30 * 60_000;
const ROUNDS = 2;

// Whether an agent or shell may be stopped. s: { kind, busy, attached, seen
// (Loop has its terminal), last (ms: output, API call or a page coming or going) }.
export function mayStop(s, now) {
  if (s.busy || (s.kind === 'shell' && s.attached)) return false;
  return now - s.last >= (s.seen ? QUIET_MS : QUIET_UNSEEN_MS);
}

// How much of each resource has to be freed for `resources` (quotaShortage():
// [{ resource, used, limit, needed }]) to fit: by the limits as they are now
// where those can be read, less what's already stopping.
export function shortBy(resources, { items, limits }) {
  const short = {};
  for (const r of resources) {
    const now = limits.find(l => l.resource === r.resource) ?? r;
    const leaving = items.filter(i => i.state === 'stopping').reduce((n, i) => n + (i.uses[r.resource] ?? 0), 0);
    const n = now.used + r.needed - now.limit - leaving;
    if (n > 0) short[r.resource] = n;
  }
  return short;
}

// Of the candidates (in the order they should go), as few as cover `short`;
// null if all of them don't.
export function choose(candidates, short) {
  const covers = list => Object.entries(short).every(([r, n]) => list.reduce((sum, i) => sum + (i.uses[r] ?? 0), 0) >= n);
  const chosen = [];
  for (const c of candidates) {
    if (covers(chosen)) break;
    chosen.push(c);
  }
  if (!covers(chosen)) return null;
  // Leave alone those that a later, larger one made unnecessary.
  return chosen.reduceRight((list, c) => {
    const without = list.filter(x => x !== c);
    return covers(without) ? without : list;
  }, chosen);
}

// makeRoom({ resources, projectId, say }) -> whether there's room now.
//   list()            runtime.listRunning()
//   candidates(items) async: those that may be stopped now, in order
//   stop(item)        async: false if it's no longer idle; resolves once gone
// say(item) is called before each stop. One at a time: two starts at once
// mustn't both count on the same room.
// onRefused(resource), onStop(kind), onEnd('made' | 'not_enough' | 'error'): for
// the metrics.
export function createMakeRoom({ list, candidates, stop, onRefused = () => {}, onStop = () => {}, onEnd = () => {}, waitMs = 20_000, pollMs = 500 }) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function make({ resources = [], projectId = null, say = () => {} }) {
    if (!resources.length) return false;
    for (let round = 0; round < ROUNDS; round++) {
      const now = await list();
      const others = now.items.filter(i => i.state === 'running' && (i.kind === 'buildkit' || i.projectId !== projectId));
      const chosen = choose(await candidates(others), shortBy(resources, now));
      if (!chosen) return false;
      let all = true;
      for (const item of chosen) {
        say(item);
        if (await stop(item)) onStop(item.kind); else all = false;
      }
      if (!all) continue; // someone came back to one: look again
      // The quota's count follows the pods a moment later.
      const until = Date.now() + waitMs;
      while (true) {
        const { limits } = await list();
        const known = resources.map(r => [r, limits.find(l => l.resource === r.resource)]).filter(([, l]) => l);
        if (!known.length) { await sleep(pollMs * 4); return true; }
        if (known.every(([r, l]) => l.used + r.needed <= l.limit)) return true;
        if (Date.now() > until) break;
        await sleep(pollMs);
      }
    }
    return false;
  }

  let last = Promise.resolve();
  return (request) => {
    for (const r of request.resources ?? []) onRefused(r.resource);
    const run = last.then(() => make(request)).then((ok) => { onEnd(ok ? 'made' : 'not_enough'); return ok; }).catch((err) => {
      onEnd('error');
      console.error('[room] making room failed:', err.message);
      return false;
    });
    last = run;
    return run;
  };
}
