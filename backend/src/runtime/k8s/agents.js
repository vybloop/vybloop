// The agent CLIs under k8s: `<state>/agents` on the host, mounted read-only at
// /opt/loop in every sandbox (Loop's own pod sees it at /state/agents). Installs
// run install-agents.sh (beside this file) in a one-off pod with it writable.
import { readFileSync, readdirSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { kubectl, getOrNull } from './kubectl.js';
import { instance, podStorage, storageAffinity, imagePullSecrets, runtimeClass } from './instance.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INSTALL_SCRIPT = join(__dirname, 'install-agents.sh');
const POD = 'loop-install-agents';

export async function agentVersions() {
  try {
    return JSON.parse(readFileSync(`${instance.stateRoot}/agents/current/versions.json`, 'utf8'));
  } catch {
    return null;
  }
}

// An install's id, or when it became current, as a time: UTC YYYYMMDDHHMMSS.
const idTime = id => Date.UTC(+id.slice(0, 4), +id.slice(4, 6) - 1, +id.slice(6, 8), +id.slice(8, 10), +id.slice(10, 12), +id.slice(12, 14));

// The finished installs, oldest first: { id, since }, since being when it
// became current (installs from before that was recorded: when it started).
export async function agentInstalls() {
  const dir = `${instance.stateRoot}/agents/versions`;
  let ids;
  try { ids = readdirSync(dir); } catch { return []; }
  return ids.filter(id => /^\d{14}$/.test(id) && existsSync(join(dir, id, 'versions.json'))).sort().map(id => {
    let since = id;
    try { since = readFileSync(join(dir, id, 'current-since'), 'utf8').trim(); } catch {}
    return { id, since: idTime(/^\d{14}$/.test(since) ? since : id) };
  });
}

const agentStorage = podStorage([{ path: '/state/agents', name: 'agents', mountPath: '/opt/loop', create: true }]);

// keepFrom: the oldest install to keep (install-agents.sh).
export async function installAgents({ keepFrom } = {}) {
  await kubectl(['delete', 'pod', POD, '--ignore-not-found', '--wait=true'], { timeout: 120_000 });
  await kubectl(['create', '-f', '-'], {
    input: {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: POD, labels: { 'loop.instance': instance.name, 'loop.kind': 'install' } },
      spec: {
        restartPolicy: 'Never',
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        ...imagePullSecrets(),
        ...runtimeClass(),
        containers: [{
          name: 'install',
          image: instance.baseImage,
          command: ['sh', '-c', readFileSync(INSTALL_SCRIPT, 'utf8')],
          env: keepFrom ? [{ name: 'KEEP_FROM', value: keepFrom }] : [],
          volumeMounts: agentStorage.volumeMounts,
        }],
        volumes: agentStorage.volumes,
        ...storageAffinity(),
      },
    },
  });
  try {
    // Wait for it to finish either way; a wait for Succeeded alone would sit out
    // the whole timeout on a failure.
    const deadline = Date.now() + 15 * 60_000;
    let phase;
    while (Date.now() < deadline) {
      phase = (await getOrNull('pod', POD))?.status?.phase;
      if (phase === 'Succeeded' || phase === 'Failed') break;
      await new Promise(r => setTimeout(r, 2000));
    }
    const logs = await kubectl(['logs', POD], { timeout: 60_000 }).catch(err => err.message);
    if (phase !== 'Succeeded') {
      throw Object.assign(new Error(`agent CLI install ${phase === 'Failed' ? 'failed' : 'timed out'}`), { stderr: logs });
    }
    return JSON.parse(logs.trim().split('\n').pop());
  } finally {
    await kubectl(['delete', 'pod', POD, '--ignore-not-found', '--wait=false']).catch(() => {});
  }
}
