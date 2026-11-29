// kubectl, the one way the k8s runtime talks to the cluster. Inside Loop's pod
// it uses the pod's ServiceAccount (in-cluster config); outside (tests, dev) the
// usual KUBECONFIG. Every call is namespaced to this instance's work namespace
// unless it passes its own -n.
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { instance } from './instance.js';

const execFileAsync = promisify(execFile);

export async function kubectl(args, { input, namespace = instance.namespace, timeout = 60_000 } = {}) {
  const full = [...(namespace ? ['-n', namespace] : []), ...args];
  if (input === undefined) {
    const { stdout } = await execFileAsync('kubectl', full, { timeout, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  }
  return new Promise((resolve, reject) => {
    const proc = spawn('kubectl', full);
    let out = '';
    let err = '';
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeout);
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { err += d; });
    proc.on('error', reject);
    proc.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(Object.assign(new Error(err.trim() || `kubectl exited with ${code}`), { stderr: err }));
    });
    proc.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

export async function getJson(args, opts) {
  return JSON.parse(await kubectl([...args, '-o', 'json'], opts));
}

// The object, or null when it doesn't exist.
export async function getOrNull(kind, name, opts) {
  try {
    return await getJson(['get', kind, name], opts);
  } catch (err) {
    if (/NotFound|not found/.test(err.stderr || err.message)) return null;
    throw err;
  }
}

export async function listPods(selector, opts) {
  return (await getJson(['get', 'pods', '-l', selector], opts)).items;
}

export function selector(labels) {
  return Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(',');
}

export async function deletePods(sel, { wait = false } = {}) {
  await kubectl(['delete', 'pods', '-l', sel, '--ignore-not-found', `--wait=${wait}`], { timeout: 120_000 });
}

export function spawnKubectl(args, { namespace = instance.namespace } = {}) {
  return spawn('kubectl', [...(namespace ? ['-n', namespace] : []), ...args]);
}
