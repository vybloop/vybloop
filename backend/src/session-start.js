// How far a sandbox's start is, for the pages showing its terminal: they keep a
// progress view over it until the session is ready, and show there why it
// didn't start. Sent on the terminal's WebSocket as text frames (the terminal's
// own output is binary):
//
//   { type: 'sandbox', state: 'starting', step, detail }
//       step: repo (the project's files aren't there yet) | agents (installing
//       the agent CLIs) | prepare | builder (starting BuildKit) | build | wait
//       (the previous sandbox is stopping) | room (stopping something idle to
//       make room) | start | open (the agent or shell
//       is starting in it)
//       detail, with `start`: '' | pull | capacity (waiting for a server)
//   { type: 'sandbox', state: 'ready', warning, toolsFailed }
//       toolsFailed: the project's tools are missing; their log says why
//   { type: 'sandbox', state: 'failed', reason: quota | capacity | error, resource?, message }
//   { type: 'sandbox', state: 'stopped', forRoom, idle }   the user stopped it, or
//       (forRoom) Loop did, to make room (make-room.js), or (idle) because
//       nothing happened in it for long with a page open (idle-reaper.js)
//
// After failed and stopped the socket closes with one of the codes below, and
// the page waits for the user: reconnecting would start the sandbox again.
export const CLOSE_STOPPED = 4001;
export const CLOSE_FAILED = 4002;

const MAX_ROOMS = 2;

// The sandbox runs without the project's own image (.loop/).
export const TOOLS_FAILED = "The project tools didn't build successfully, and won't be available in this session.";

// The latest status per session key, and who to tell.
export function createStartStatus() {
  const latest = new Map();  // key -> status
  const sockets = new Map(); // key -> Set<ws>
  const send = (ws, s) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'sandbox', ...s })); };
  return {
    get: key => latest.get(key) ?? null,
    set(key, status) {
      if (JSON.stringify(latest.get(key)) === JSON.stringify(status)) return;
      latest.set(key, status);
      for (const ws of sockets.get(key) ?? []) send(ws, status);
    },
    forget: key => latest.delete(key),
    anyStarting: () => [...latest.values()].some(s => s.state === 'starting'),
    join(key, ws) {
      if (!sockets.has(key)) sockets.set(key, new Set());
      const set = sockets.get(key);
      set.add(ws);
      ws.on('close', () => { set.delete(ws); if (!set.size && sockets.get(key) === set) sockets.delete(key); });
      const s = latest.get(key);
      // An earlier start's end isn't this one's.
      if (s && (s.state === 'starting' || s.state === 'ready')) send(ws, s);
    },
  };
}

// Follow a session from its first step until it's ready or has failed; resolves
// to that status (and, for the metrics, `cause` of a failure and whether it was
// `attached` to a sandbox already running), or null if the session ended or was replaced meanwhile.
//   start       the runtime's ({ read, detail, failure, done })
//   hasContent  async: whether the session itself has drawn something
//   current     whether it's still the session to follow
//   makeRoom    async (resources): whether there's room now for what the quota
//               refused
//   onBuilt     (ok): the project's tools were built, or not
//   openLog     -> { add(line), close() }: where the tools' build output goes
// A session that stays silent (a CLI that prints nothing) is ready after quietMs.
export async function followStart({ start, hasContent, current, onStatus, openLog, onBuilt = () => {}, makeRoom = async () => false, warning = '', pollMs = 250, detailMs = 2000, quietMs = 30_000 }) {
  let opened = 0, detail = '', askedAt = 0, log = null, rooms = 0, built = false, building = false;
  const copy = (rest = false) => {
    for (const line of start.output?.({ rest }) ?? []) {
      log ??= openLog?.() ?? { add() {}, close() {} };
      log.add(line);
    }
  };
  // The build is over: `last` ends its log.
  const endLog = (last) => {
    copy(true);
    if (last) log?.add(last);
    log?.close();
    log = null;
  };
  try {
    while (true) {
      await new Promise(r => setTimeout(r, pollMs));
      if (!current()) return null;
      const s = start.read();
      if (!s) continue;
      if (s.step === 'build') { building = true; copy(); }
      else if (!built && (building || s.imageFailed)) { built = true; onBuilt(!s.imageFailed); }
      if (s.step !== 'build') endLog(s.imageFailed ? `[loop] ${TOOLS_FAILED}` : '[loop] The project tools are built.');
      if (s.step === 'failed') {
        const { resources, ...why } = await start.failure(s.detail);
        if (why.reason === 'quota' && rooms++ < MAX_ROOMS) {
          onStatus({ state: 'starting', step: 'room', detail: '' });
          if (await makeRoom(resources) && current()) { start.again(); continue; }
        }
        return current() ? { state: 'failed', ...why } : null;
      }
      if (s.step === 'attach') {
        opened ||= Date.now();
        if (s.detail === 'again' || await hasContent() || Date.now() - opened > quietMs) {
          const text = [warning, s.imageFailed ? TOOLS_FAILED : ''].filter(Boolean).join(' ');
          return current() ? { state: 'ready', warning: text, toolsFailed: text.includes(TOOLS_FAILED), attached: s.detail === 'again' } : null;
        }
        onStatus({ state: 'starting', step: 'open', detail: '' });
        continue;
      }
      if (s.step !== 'start') detail = '';
      else if (Date.now() - askedAt > detailMs) {
        detail = await start.detail().catch(() => detail);
        askedAt = Date.now();
        if (!current()) return null;
      }
      onStatus({ state: 'starting', step: s.step, detail });
    }
  } finally {
    endLog();
    start.done();
  }
}

// Whether terminal text is more than blank. ^L: the page asks for a redraw with
// Ctrl-L, which a terminal nobody reads yet echoes.
export const drawn = text => text
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
  .replace(/\x1b./g, '')
  .replace(/\^L/g, '')
  .replace(/[\s\x00-\x1f]/g, '') !== '';
