// The container runtime behind sandboxes and app stacks, chosen at startup by
// LOOP_RUNTIME: `podman` (default; rootless podman inside Loop's container) or
// `k8s` (pods in the instance's namespace on k3s).
//
// Every runtime implements the same interface. Ids are project ids (workstreams
// included); repoPath is `/data/<id>/git`; buf is a log-manager LogBuffer.
//
// Sandboxes (agent/shell terminals)
//   capabilities() -> { kvm, gpu, userns }
//   sessionCommand({ projectId, type, repoPath, spec }) -> { command, image }
//       argv to run in the session's PTY (spec: agent-cli.js sessionSpec), and
//       the sandbox image it runs on. Builds the image first, in the PTY, when
//       it isn't cached.
//   destroySessions({ projectId, type }) — after the PTYs are destroyed, remove
//       anything that outlives them. Either field may be omitted (= all).
//   describeSandbox(repoPath) -> { image, built, layers, error, warnings }
// App stacks (the repo's compose file)
//   prepareStackUp(id); stackUp(id, repoPath, buf) -> logs-since timestamp
//   cancelStackUp(id, buf); stackDown(id, repoPath)
//   stackPorts(id, repoPath) -> [{ containerPort, protocol, hostPort }]
//   stackRunning(id, repoPath) -> boolean; logStackState(id, buf)
//   followStackLogs(id, repoPath, since, { onLine, onEnd }) -> { stop() }
// Storage
//   listVolumes() -> [{ name, createdAt, project, projectLabel, containers, inUse }]
//   removeVolume(name) — throws with .status 400/409 for a refusal
//   pruneStorage({ repoPaths, isLiveProject })
// Agent CLIs
//   agentVersions() -> { id, claude, codex, node } | null; installAgents() -> versions
const kind = process.env.LOOP_RUNTIME || 'podman';
if (!['podman', 'k8s'].includes(kind)) throw new Error(`Unknown LOOP_RUNTIME "${kind}" (expected podman or k8s)`);

export const runtime = (await import(`./${kind}/index.js`)).default;
await runtime.init?.();
