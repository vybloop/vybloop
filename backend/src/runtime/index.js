// The container runtime behind sandboxes and app stacks: pods in the
// instance's namespace on k3s (runtime/k8s/). The rest of the backend uses only
// this interface, never kubectl directly.
//
// Ids are project ids (workstreams included); repoPath is `/data/<id>/git`;
// buf is a log-manager LogBuffer.
//
// Sandboxes (agent/shell terminals)
//   capabilities() -> { kvm, gpu, userns }
//   sessionCommand({ projectId, type, repoPath, spec, notice, onStep, onToolsFailed }) ->
//       { command, image, warning, start }
//       argv to run in the session's PTY (spec: agent-cli.js sessionSpec), and
//       the sandbox image it runs on. Builds the image first, in the PTY, when
//       it isn't cached. notice: text to show in the PTY first. warning: what
//       the user should know once it runs. start: how the command is getting
//       on (session-start.js): read() -> { step, imageFailed, detail } | null,
//       detail() -> '' | 'pull' | 'capacity', failure(detail) -> { reason,
//       resource?, message, resources? }, again() (after a quota refusal: try
//       once more), output({ rest }) -> the image build's new lines,
//       done()
//   destroySessions({ projectId, type, wait }) — after the PTYs are destroyed, remove
//       anything that outlives them. Either field may be omitted (= all).
//   listSessions() -> [{ projectId, type, startedAt }]: the sandboxes that exist,
//       attached to a PTY or not (startedAt: when the sandbox was made, ms)
//   listRunning() -> { items: [{ kind: agent | shell | dev | release |
//       buildkit, projectId, state, startedAt, uses }], limits: [{ resource,
//       used, limit }] } — uses: { resource: n }; resources are limits.memory,
//       requests.memory (bytes) and requests.cpu (millicores)
//   stopBuildkit() — throws with .status 409 while a build needs it;
//   buildkitIdle() -> whether none does
//   stacksStarting() -> whether a dev stack is being built or started
//   setMakeRoom(fn) — asked when the quota refuses a pod (make-room.js)
//   sessionOutOfMemory(projectId, type) -> { at, limit } if its sandbox was killed
//       at its memory limit and not replaced yet, else null
//   describeSandbox(repoPath) -> { image, built, layers, error, warnings }
//   sandboxApiUrl(port) -> the sandbox API's base URL (sandbox-api.js) as a
//       sandbox reaches it, Loop serving on `port`
// App stacks (the repo's compose file)
//   prepareStackUp(id); stackUp(id, repoPath, buf) -> logs-since timestamp
//   cancelStackUp(id, buf); stackDown(id, repoPath)
//   stackPorts(id, repoPath) -> [{ containerPort, protocol, hostPort? }] (hostPort
//       absent when host ports are off; server.js adds `url` from app-urls.js)
//   stackRunning(id, repoPath) -> boolean; logStackState(id, buf)
//   followStackLogs(id, repoPath, since, { onLine, onEnd }) -> { stop() }
//   setStackAccess(id, access) — who may reach the app ({ public, allowed })
//   stackStarting(id) -> whether that dev stack is being built or started
//   stackSleep(id, { minAgeMs }) — delete the running stack's pod, keeping what's needed to
//       wake it (no build); throws with .status 409 if it isn't running or
//       publishes no port. stackAsleep(id) -> boolean.
//   stackWake(id, { onCreated }) -> { ready }: recreate it; ready once its
//       first port accepts connections (false: running, port not yet open).
//       Calls at the same time share one start. prepareStackUp and stackDown
//       end the sleep too.
// Releases (a project's deployed stack, apart from Run/Stop; ../releases.js)
//   releaseUp(id, dir, n, buf) — build and run the stack in `dir` (an
//       exported commit plus its .env) as release n, replacing the running one
//   releaseDown(id); releaseState(id) -> { state: stopped | starting |
//       running | crashing | failed | stopping, release: n | null }
//   releasePorts(id) -> as stackPorts; releaseLogs(id, tail) -> [{ time, service, msg }]
//   setReleaseAccess(id, access)
// Storage
//   listVolumes() -> [{ name, createdAt, project, projectLabel, containers, inUse }]
//   removeVolume(name) — throws with .status 400/409 for a refusal
//   pruneStorage({ repoPaths, isLiveProject })
// Agent CLIs
//   agentVersions() -> { id, claude, codex, copilot, antigravity, node } | null: the current install
//   agentInstalls() -> [{ id, since }]: the finished installs, oldest first (since: when it became current, ms)
//   installAgents({ keepFrom }) -> versions: install the latest, make it current, and remove
//       the installs older than keepFrom (without it: all but the one before)
import k8s from './k8s/index.js';

export const runtime = k8s;
await runtime.init?.();
