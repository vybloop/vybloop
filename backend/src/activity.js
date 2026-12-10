// Whether now is a good moment to restart Loop (e.g. to upgrade it), for
// whoever runs it: GET /activity on the metrics port (metrics.js).
//
//   { busy: [what], quietSeconds }
//
// busy: what a restart would break or disturb right now: agent (one is
// working), build (an image is being built), app (a stack is starting), deploy,
// start (a sandbox is starting), clone, agents (the agent CLIs are being
// installed), request (a change or an upload).
// quietSeconds: since someone last used Loop or an agent printed something, at
// most since Loop started. An open page is not use: pages report clicks and
// keys (POST /api/active), and what they poll doesn't count.
let lastUse = 0;
const useListeners = [];
// fn(at) at every use: keep it cheap, it runs on every key typed.
export function onUse(fn) { useListeners.push(fn); }
export function noteUse(at = Date.now()) {
  if (at > lastUse) lastUse = at;
  for (const fn of useListeners) fn(at);
}

// Whether terminal input was typed. Not what a page or its terminal sends by
// itself: the redraw (Ctrl-L) at each connection, focus reports, and answers to
// a program's questions (cursor, device, colours, mode).
export const typed = data => String(data)
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  .replace(/\x1bP[^\x1b]*\x1b\\/g, '')
  .replace(/\x1b\[(?:[?>=]?[\d;]*(?:[cRn]|\$y)|[IO])/g, '')
  .replace(/\x0c/g, '') !== '';

// Changes under way, counted and noted as use. Putting a dev stack to sleep
// or waking it is counted while under way but isn't use: whatever decides
// to sleep stacks asks again later, and a visit to an app isn't a visit to
// Loop.
const NOT_USE = /^\/api\/projects\/[^/]+\/(?:sleep|wake)$/;
let changing = 0;
export function trackUse(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const use = !NOT_USE.test(req.path);
  if (use) noteUse();
  if (req.path === '/api/active') return next();
  changing++;
  res.once('close', () => { changing--; if (use) noteUse(); });
  next();
}

//   checks      { what: () => boolean }
//   lastOutput  async: when an agent last printed something (ms)
export function createActivity({ checks, lastOutput, startedAt = Date.now(), now = Date.now }) {
  return async () => {
    const last = Math.max(startedAt, lastUse, await lastOutput());
    return {
      busy: [...Object.entries(checks).filter(([, is]) => is()).map(([what]) => what), ...(changing ? ['request'] : [])],
      quietSeconds: Math.max(0, Math.floor((now() - last) / 1000)),
    };
  };
}

// For tests.
export function _reset() { lastUse = 0; changing = 0; }
