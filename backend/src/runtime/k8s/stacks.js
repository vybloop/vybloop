// App stacks under k8s — Stage 4 (docs/k3s-migration-plan.md).
const notYet = () => Object.assign(new Error('Running stacks under the k8s runtime is not implemented yet.'), { status: 501 });

export async function prepareStackUp() {}
export async function stackUp(id, repoPath, buf) {
  buf.add('[loop] Running stacks under the k8s runtime is not implemented yet.');
  throw notYet();
}
export async function cancelStackUp() {}
export async function stackDown() {}
export async function stackPorts() { return []; }
export async function stackRunning() { return false; }
export async function logStackState() {}
export function followStackLogs() { return { stop() {} }; }
