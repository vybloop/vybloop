// Idle reaping: stop a project's sandboxes (its agent and shell pods) once
// nobody is looking at them and nothing has happened in them for a while, so
// idle projects hold no memory. Off unless LOOP_SANDBOX_IDLE_MINUTES or
// LOOP_SANDBOX_ATTACHED_IDLE_MINUTES is set.
//
// "Nothing happened" means no terminal output (an agent at work keeps
// redrawing its spinner; typing echoes) and no sandbox API call (hooks,
// workspace changes, shared files, git credentials) for that long. With no
// browser attached to either terminal, LOOP_SANDBOX_IDLE_MINUTES applies; with
// one attached, LOOP_SANDBOX_ATTACHED_IDLE_MINUTES (meant to be longer: a page
// left open shouldn't hold a sandbox for days), and its page shows why.
// The next connection starts the sandbox again; a Claude Code agent resumes
// its conversation (see `resume` in server.js's getOrCreateSession).

const minutesOf = (v) => {
  const n = Number(v || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function idleMinutes(env = process.env) {
  return minutesOf(env.LOOP_SANDBOX_IDLE_MINUTES);
}

export function attachedIdleMinutes(env = process.env) {
  return minutesOf(env.LOOP_SANDBOX_ATTACHED_IDLE_MINUTES);
}

const activity = new Map(); // projectId -> ms of the last sandbox API call or attach

export function noteActivity(projectId, at = Date.now()) {
  if ((activity.get(projectId) || 0) < at) activity.set(projectId, at);
}

export function lastActivity(projectId) {
  return activity.get(projectId) || 0;
}

export function forgetActivity(projectId) {
  activity.delete(projectId);
}

// The projects to reap: [{ projectId, attached }]. candidates: [{ projectId,
// attached, lastActivity }] (one per session; a project is reaped only if all
// its sessions are idle). idleMs applies when none is attached, attachedIdleMs
// when one is; 0 = never.
export function findIdle(candidates, { now, idleMs, attachedIdleMs = 0 }) {
  const byProject = new Map();
  for (const c of candidates) {
    const p = byProject.get(c.projectId) || { attached: false, last: 0 };
    p.attached ||= c.attached;
    p.last = Math.max(p.last, c.lastActivity || 0);
    byProject.set(c.projectId, p);
  }
  return [...byProject]
    .filter(([, p]) => {
      const limit = p.attached ? attachedIdleMs : idleMs;
      return limit > 0 && now - p.last >= limit;
    })
    .map(([projectId, p]) => ({ projectId, attached: p.attached }));
}

// Sandbox pods Loop has no terminal of: from before it started, or left by
// a session that ended. `list()` lists the pods, `unattached(pod)` says
// whether one is such a pod. Lists only while one may exist: at first, and
// after changed() (a session ended); once a listing finds none, not again
// until the next changed(). So an idle Loop lists nothing (runs no kubectl).
export function unattachedPods({ list, unattached }) {
  let changes = 1, clean = 0;
  return {
    changed() { changes++; },
    async find() {
      if (changes === clean) return [];
      const asOf = changes;
      const found = (await list()).filter(unattached);
      if (!found.length) clean = asOf;
      return found;
    },
  };
}

// Check every `intervalMs`: candidates() -> as for findIdle; reap(projectId,
// { attached }). minutes / attachedMinutes: 0 = that kind is never reaped.
export function startIdleReaper({ minutes, attachedMinutes = 0, candidates, reap, intervalMs = 60_000 }) {
  const idleMs = minutes * 60_000, attachedIdleMs = attachedMinutes * 60_000;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const { projectId, attached } of findIdle(await candidates(), { now: Date.now(), idleMs, attachedIdleMs })) {
        console.log(`[idle] stopping the sandboxes of ${projectId}: idle for ${attached ? attachedMinutes : minutes} min${attached ? ' with a page open' : ''}`);
        await reap(projectId, { attached }).catch(err => console.error(`[idle] ${projectId}:`, err.message));
      }
    } catch (err) {
      console.error('[idle] check failed:', err.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  console.log(`[idle] sandboxes stop after ${minutes || 'never'}${minutes ? ' min' : ''} idle, ${attachedMinutes || 'never'}${attachedMinutes ? ' min' : ''} with a page open`);
  return { stop: () => clearInterval(timer), tick };
}
