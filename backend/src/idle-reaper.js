// Idle reaping: stop a project's sandboxes (its agent and shell pods) once
// nobody is looking at them and nothing has happened in them for a while, so
// idle projects hold no memory. Off unless LOOP_SANDBOX_IDLE_MINUTES is set.
//
// "Nothing happened" means no browser attached to either terminal, no terminal
// output (an agent at work keeps redrawing its spinner), and no sandbox API
// call (hooks, workspace changes, shared files, git credentials) for that long.
// The next connection starts the sandbox again; a Claude Code agent resumes
// its conversation (see `resume` in server.js's getOrCreateSession).

export function idleMinutes(env = process.env) {
  const n = Number(env.LOOP_SANDBOX_IDLE_MINUTES || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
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

// The project ids to reap. candidates: [{ projectId, attached, lastActivity }]
// (one per session; a project is reaped only if all its sessions are idle).
export function findIdle(candidates, { now, idleMs }) {
  const byProject = new Map();
  for (const c of candidates) {
    const p = byProject.get(c.projectId) || { attached: false, last: 0 };
    p.attached ||= c.attached;
    p.last = Math.max(p.last, c.lastActivity || 0);
    byProject.set(c.projectId, p);
  }
  return [...byProject]
    .filter(([, p]) => !p.attached && now - p.last >= idleMs)
    .map(([projectId]) => projectId);
}

// Check every `intervalMs`: candidates() -> as for findIdle; reap(projectId).
export function startIdleReaper({ minutes, candidates, reap, intervalMs = 60_000 }) {
  const idleMs = minutes * 60_000;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const projectId of findIdle(await candidates(), { now: Date.now(), idleMs })) {
        console.log(`[idle] stopping the sandboxes of ${projectId}: idle for ${minutes} min`);
        await reap(projectId).catch(err => console.error(`[idle] ${projectId}:`, err.message));
      }
    } catch (err) {
      console.error('[idle] check failed:', err.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  console.log(`[idle] sandboxes stop after ${minutes} min idle`);
  return { stop: () => clearInterval(timer), tick };
}
