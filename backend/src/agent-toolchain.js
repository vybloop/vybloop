// The agent CLIs (data.js AGENT_CLIS) and the Node they run on live on shared
// storage, not in the `claude-inner` image: a directory under the instance's
// state root. Every agent/shell sandbox mounts it read-only
// at /opt/loop, and the image symlinks their commands in /usr/local/bin into
// /opt/loop/bin.
//
// Updating the CLIs is then just an install into a new versions/<id> directory
// plus a symlink swap (runtime/k8s/install-agents.sh) — no image rebuild, so
// layers stacked on top of the base image (installed tools) stay cached across
// CLI updates. The runtime does the storage-specific parts (agentVersions,
// installAgents); this module only sequences them.
import { runtime } from './runtime/index.js';
import { AGENT_CLIS } from './data.js';

let installing = null;
let ensuring = null;

export const agentVersions = () => runtime.agentVersions();

// Install the latest CLIs and make them current. Concurrent callers share one
// install. Resolves to the new versions. keepFrom: the oldest install to keep
// (oldestInUse); without it, only the one before the new one is kept.
export function updateAgents({ keepFrom } = {}) {
  installing ??= (async () => {
    console.log('[agents] installing agent CLIs…');
    const versions = await runtime.installAgents({ keepFrom });
    console.log(`[agents] installed ${AGENT_CLIS.map(c => `${c} ${versions[c] ?? '(failed)'}`).join(', ')}`);
    return versions;
  })().finally(() => { installing = null; });
  return installing;
}

// Install the CLIs if there are none (first start, or the storage was removed),
// or if the install is from a Loop that didn't have all of them yet. One that
// failed to install is null, and waits for the user's next update.
// Called at startup without awaiting; sessions wait on it below.
export function ensureAgents() {
  ensuring = (async () => {
    const have = await agentVersions();
    if (have && AGENT_CLIS.every(c => c in have)) return;
    await updateAgents().catch(err => console.error('[agents] install failed:', err.stderr || err.message));
  })();
  return ensuring;
}

// Let the first-time install finish before a sandbox starts, so a session
// started right after boot doesn't find /opt/loop empty. An update doesn't need
// waiting for: the previous install stays current until it completes.
// `cli`: the one the session runs, if any; an install that has it will do.
// onWait() is called if it has to wait.
export async function agentsReady(cli = null, onWait = () => {}) {
  const have = await agentVersions();
  if (have && (!cli || cli in have)) return;
  if (ensuring) { onWait(); await ensuring; }
}

export const agentsInstalling = () => installing !== null;

// ── Updating by themselves ──────────────────────────────────────────────────
// Once the current install is LOOP_AGENT_UPDATE_HOURS old (default 24; 0: never),
// the next use of Loop (activity.js noteUse) installs the latest in the
// background. On use, not on a timer, so an idle Loop isn't woken for it.
// Nothing is restarted: a running sandbox keeps the install it started on until
// it stops, and the installs sandboxes may still be running are kept. While
// MAX_KEPT of them are (sandboxes that have run for days), there's no update,
// so there are never more than MAX_KEPT on disk.
export function updateHoursFromEnv(value = process.env.LOOP_AGENT_UPDATE_HOURS) {
  if (value === undefined || value === '') return 24;
  const hours = Number(value);
  if (!(hours >= 0)) throw new Error(`LOOP_AGENT_UPDATE_HOURS must be a number of hours, or 0 (got ${JSON.stringify(value)})`);
  return hours;
}
export const UPDATE_HOURS = updateHoursFromEnv();

const MAX_KEPT = 3;
const CHECK_MS = 60 * 60_000;      // at most one look an hour
const RETRY_MS = 6 * 60 * 60_000;  // after a failed install
// Clocks: when an install became current is the installer's, when a sandbox
// started the cluster's. A sandbox that started within this of a swap may be on
// either install.
const MARGIN_MS = 5 * 60_000;

// The oldest install a running sandbox may use: for each, the one that was
// current when it started. installs: oldest first ({ id, since }), the last
// being current; starts: when each running sandbox started (ms).
export function oldestInUse(installs, starts) {
  if (!installs.length) return null;
  let oldest = installs.length - 1;
  for (const t of starts) {
    const i = Number.isFinite(t) ? installs.findLastIndex(x => x.since <= t - MARGIN_MS) : 0;
    oldest = Math.min(oldest, Math.max(i, 0));
  }
  return installs[oldest].id;
}

let nextCheck = 0;

// Resolves once it has looked (and installed, if it was time). Never rejects.
export function updateAgentsWhenDue({ now = Date.now(), hours = UPDATE_HOURS } = {}) {
  if (!hours || installing || now < nextCheck) return Promise.resolve();
  nextCheck = now + CHECK_MS;
  return (async () => {
    const current = (await agentVersions())?.id;
    if (!current) return; // none yet: ensureAgents installs them
    const installs = (await runtime.agentInstalls()).filter(x => x.id <= current);
    if (installs.at(-1)?.id !== current || now - installs.at(-1).since < hours * 3600_000) return;
    const keepFrom = oldestInUse(installs, (await runtime.listSessions()).map(s => s.startedAt));
    const kept = installs.filter(x => x.id >= keepFrom).length;
    if (kept >= MAX_KEPT) {
      console.log(`[agents] not updating by themselves: running sandboxes still use ${kept} installs`);
      return;
    }
    await updateAgents({ keepFrom });
  })().catch(err => {
    nextCheck = now + RETRY_MS;
    console.error('[agents] updating by themselves failed:', (err.stderr || err.message || '').trim());
  });
}

// For tests.
export function _resetUpdates() { nextCheck = 0; }
