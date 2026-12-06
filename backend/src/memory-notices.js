// What ran out of memory in a project's sandboxes, for the user: the latest
// one per project, pushed to open pages (`memory` event) and shown until
// dismissed, so someone who was away still learns why things restarted.
// Kept in memory: a Loop restart forgets them.
//
//   { kind: 'program', session, name, bytes, limit, at, count, agentTold }
//       the guard (sandbox/loop-memory.cjs) stopped a program; the sandbox
//       kept running. agentTold: the agent gets a note about it (agent-hooks.js).
//   { kind: 'sandbox', session, limit, at, count, resumed }
//       the whole sandbox was killed at its limit. resumed: the agent's
//       conversation is picked up in the new one.
// count: how many of that kind since the user last dismissed one.
export function createMemoryNotices({ broadcast }) {
  const notices = new Map(); // projectId -> notice

  function put(projectId, notice) {
    const prev = notices.get(projectId);
    // Two pages reconnecting both find the same dead sandbox.
    if (notice.kind === 'sandbox' && prev?.kind === 'sandbox' && prev.session === notice.session && prev.at === notice.at) return;
    const next = { ...notice, count: prev?.kind === notice.kind ? prev.count + 1 : 1 };
    notices.set(projectId, next);
    broadcast(projectId, 'memory', { notice: next });
  }

  return {
    program: (projectId, { session, name, bytes, limit, agentTold }, at = Date.now()) =>
      put(projectId, { kind: 'program', session, name, bytes, limit, agentTold, at }),
    sandbox: (projectId, { session, limit, at, resumed }) =>
      put(projectId, { kind: 'sandbox', session, limit, at, resumed }),
    get: projectId => notices.get(projectId) ?? null,
    dismiss(projectId) {
      if (notices.delete(projectId)) broadcast(projectId, 'memory', { notice: null });
    },
  };
}
