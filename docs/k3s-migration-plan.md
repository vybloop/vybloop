# Plan: move Loop's runtime from nested podman to k3s

Status: plan, 2026-11-29. Background and the options considered are in
[architecture-options.md](architecture-options.md).

## Goal

Run Loop on a host-level k3s instead of rootless podman inside a privileged
Docker container, with **feature parity**. The first new capability is clean
**GPU** (shared, Docker-like) and **KVM** access for sandboxes and app stacks.
Deploy (subdomains, TLS, oauth2-proxy) is designed for but not built: nothing
here should make it harder, and the Cloudflare wildcard cert is assumed for
later.

## Decisions already made

| Topic | Decision |
|---|---|
| Runtime | k3s on the host. One cluster per host, shared by every Loop instance on it. |
| Project contract | `docker-compose.yml` stays. Loop translates a strict, documented subset; anything else is a clear error, never silently dropped. |
| Compose parsing | `docker compose config --format json` (the reference parser) normalizes; Loop only maps the normalized model. |
| Stack shape | One Pod per stack, one container per service (the same shared-netns semantics as today's podman-compose `pod_<id>`), plus one Service. |
| Images | Rootless BuildKit in the cluster, pushed to a local **zot** registry mirrored in k3s's `registries.yaml`. |
| Loop's own image | Built locally from the checkout by the repo's scripts (via the cluster's BuildKit). A repo-less installer comes later. |
| Data root | The instance checkout's `./data`, as today. |
| Pod user namespaces | Used when the node supports them (`hostUsers: false`); otherwise off, shown in the UI. |
| GPU sharing | NVIDIA device plugin with **time-slicing**, high default slot count (configurable). VRAM is shared and not isolated, as with Docker. |
| Multiple instances | Supported from day one (see below). |

## Requirements that hold for every stage

**Multiple instances.** Each instance has a name, by default its checkout
directory name (`claudeproj`, `tasha`):

- Namespaces: `loop-<instance>` (Loop itself) and `loop-<instance>-work`
  (sandboxes, stacks). Loop's Role covers only its own `-work` namespace.
- Everything Loop creates carries `loop.instance=<instance>`, plus
  `loop.project=<id>` and `loop.kind=session|stack|build` where relevant.
- Registry paths: `loop/<instance>/…`. Each instance's image cleanup only
  touches its own prefix.
- `portRange` slices must not overlap between instances; `install.sh`
  refuses an overlap. (Today both instances use `22000-23000` and can hand out
  the same `HOST_PORT`; fix by splitting the range when migrating.)
- **The backend never creates cluster-scoped objects.** Anything cluster-wide
  (admission policy bindings, RBAC bindings) is created by `install.sh`, with
  the instance name in its name.

**State layout per instance** (all paths relative to the checkout):

```
data/                 projects.json, /data/<id>/git — unchanged
state/claudeconfig/   what the claude_config Docker volume holds today
state/agents/         the loop-agents volume (agent CLIs), mounted read-only in sandboxes
state/volumes/<project>/<volume>/   compose named volumes
```

Named volumes are hostPath directories here, **not PVCs**. PVs are
cluster-scoped, and k3s's local-path provisioner has one storage path per
cluster, so PVCs couldn't keep each instance's data inside its own checkout.
This ties Loop to a single node. Moving to PVCs later is a mechanical change
if multi-node ever matters. The registry and BuildKit cache are shared
infrastructure and do use PVCs.

**Isolation guardrails** (`install.sh` creates them per instance):

- A ValidatingAdmissionPolicy on `loop-<instance>-work` rejects privileged
  pods, `hostPID`/`hostIPC`, `hostNetwork` (unless the project is on the
  opt-in list, see open decisions), added capabilities beyond a small
  allowlist, and every hostPath outside `<checkout>/data` and
  `<checkout>/state`.
- NetworkPolicy: work pods may reach the internet, their own stack, Loop's
  Service, and node ports in the instance's range; not the rest of the LAN or
  the host. (k3s's built-in kube-router enforces NetworkPolicy.)
- Sandbox pods get `automountServiceAccountToken: false`.

**Dev inner loop for Loop itself.** `./dev.sh` builds Loop's image with
BuildKit (cached), pushes it, and rolls the Deployment to the new digest
(target: under ~30 s when only app code changed). `./dev.sh --watch` mounts
`backend/src` and the built frontend from the checkout and runs
`node --watch`, so backend edits apply without an image build.

**Docs.** Each stage updates CLAUDE.md for what it changes, rather than
leaving it all to the end.

## Stages

Effort: S ≈ days, M ≈ a week or two, L ≈ several weeks (rough).

### Stage 0 — Spike: confirm the risky assumptions (S)

On this machine, alongside the running Docker instances. Use a NodePort range
that can't collide with them during the spike (e.g. `24000-24999`).

Confirm each of these, or find where it fails:

1. k3s and Docker coexist: both Docker Loop instances keep working, stacks
   stay reachable, nothing changes in iptables/FORWARD behaviour. Can k3s be
   uninstalled cleanly?
2. Rootless BuildKit in a pod builds `inner-container/Dockerfile` through
   `buildctl --addr kube-pod://…` from the host and pushes to zot; a pod pulls
   it through the `registries.yaml` mirror.
3. A pod with `tty`/`stdin` attached through `kubectl attach -it` inside a
   node-pty PTY. Check resize, latency, Claude Code's full-screen UI,
   detaching and reattaching, and what happens to the pod when attach dies.
4. File ownership in `./data`: Loop pod, a sandbox pod as container root,
   with and without `hostUsers: false`, and the host user all read and write
   the same repo files without chowns. Decide the uid layout.
5. KVM: a device plugin offers `/dev/kvm`; an unprivileged pod runs
   `qemu -accel kvm` (dbgos is the real test).
6. `docker compose config --format json` runs without a Docker daemon (the
   standalone compose binary in Loop's image).
7. The admission policy actually rejects a privileged pod and a hostPath to
   `/`.

**Exit:** a short findings note added to this doc, and a go/no-go. Any
assumption that fails changes the stages below before they start.

### Stage 1 — Runtime interface over podman, with no change in behaviour (M)

Move all ~60 `podman` calls behind `backend/src/runtime/`, with the
current code as `runtime/podman/`. The interface, taken from what the
callers do today:

| Area | Functions | Current home |
|---|---|---|
| Sessions | `startSession(projectId, type, repoPath) → command argv for the PTY`, `destroySession`, `listSessions` | `SESSION_COMMANDS`, `agentCommand`, `getOrCreateSession`, `destroy*Sessions` (`server.js`, `agent-cli.js`) |
| Sandbox images | `describeSandbox`, `prepareSandbox`, `wrapWithBuild(argv)`, `pruneSandboxImages` | `sandbox-image.js` |
| Stacks | `stackUp(id, buf)`, `cancelStackUp`, `stackDown`, `stackStatus`, `stackEndpoints`, `stackLogs`, `restoreStacks`, `teardown` | `composeUp/Down`, `getContainerPorts`, `publishPorts`, `pollContainerLogs`, `restoreComposeStates`, `teardownProject`, `log-manager.js` |
| Storage | `listVolumes`, `removeVolume`, `volumeUsers`, `pruneStorage` | `server.js`, `storage-gc.js` |
| Agent CLIs | `installAgents`, `agentVersions`, `agentsReady` | `agent-toolchain.js` |
| Devices | `capabilities() → { kvm, gpu, userns }` | `KVM_DEVICE` in `agent-cli.js` |

Keep the PTY layer (`DirectSession`, `TerminalSession`) out of the runtime:
the runtime returns the argv to run in the PTY, as `podman run …` is today.
That's what lets the k3s driver reuse both session modes unchanged.

Also in this stage:

- `LOOP_INSTANCE` (default: the checkout directory name) and the label/naming
  helpers, used by the podman driver for compose project names too.
- A warning on startup when `portRange` overlaps another known instance's
  range. (Under podman this is only advisory.)
- `node:test` set up for the backend (there are no tests today); the
  translator in Stage 2 is its first real user.

**Exit:** `grep podman backend/src` matches only `runtime/podman/`. A manual
parity checklist passes on this machine: agent and shell tabs, Claude ↔ Codex
switch, sandbox layers and Promote, Run/Stop, logs, ports, volumes UI,
restart one sandbox / all sandboxes, Update agent CLIs, shared files, agent
busy spinner, git push via the credential helper.

### Stage 2 — Compose translator, built and tested without a cluster (M)

A pure library: normalized compose JSON in, Kubernetes manifests out.

- **Supported subset**, from the survey of the 62 compose files here:
  `build` (`context`, `dockerfile`, `args`), `image`, `ports`, `restart`,
  `volumes` (named → `state/volumes/…`; bind mounts *inside the repo* →
  hostPath into `/data/<id>/git/…`, so live reload keeps working; anything
  else is an error), `environment`, `env_file` (resolved by `config`),
  `command`, `entrypoint`, `user`, `working_dir`, `tty`, `stdin_open`,
  `init` (inject catatonit as the entrypoint), `healthcheck` (readiness
  probe), `devices: /dev/kvm` (KVM resource), GPU via
  `deploy.resources.reservations.devices` with `driver: nvidia`
  (`nvidia.com/gpu`), `profiles` (resolved by `config`), `depends_on`
  (accepted; containers start together, as podman-compose does in one pod).
- **Ports:** the port published as `${HOST_PORT}` becomes the Service's
  `nodePort`. Any other published host port is an error explaining why.
- **Unsupported keys** fail with the service, the key and a one-line reason.
  `network_mode: host` and `privileged` are unsupported until the open
  decisions below are settled.
- **Corpus tests:** each compose file in `data/*/git` becomes a fixture
  (copied into the repo with project-identifying content trimmed as needed),
  with a golden expected output or expected error. CI fails on any
  unexpected diff.
- A `GET /api/projects/:id/stack-manifest` endpoint (and a "Show generated
  manifest" view in the Run panel) returns the translation or the error. It
  works even while Loop still runs on podman: it doubles as a "will this
  project work under k3s?" check before cutover.

**Exit:** the whole corpus translates or fails with the expected message;
each project expected to fail is listed with a fix (usually a one-line
compose change).

### Stage 3 — Cluster install, and Loop running in k3s with sessions (L)

**`install.sh`** (idempotent; sudo for the shared part only):

- *Shared, once per host:* check prerequisites, install k3s at a pinned
  version (NodePort range covering every instance slice, Traefik disabled,
  kubeconfig root-only, plus a user kubeconfig in `~/.kube/config`), zot,
  rootless BuildKit, `registries.yaml`, the KVM device plugin if
  `/dev/kvm` exists, the GPU pieces if an NVIDIA driver exists (Stage 6
  tests them), and `buildctl` into `./bin`.
- *Per instance:* namespaces, ServiceAccount + Role, admission policy +
  NetworkPolicy, Secrets from `.env` and the GitHub App pem, build and push
  Loop's image, then apply the Deployment and a Service on the instance's
  `PORT`. Loop's own Pod mounts `./data` and `./state`.
- `./dev.sh` and `./dev.sh --watch` (see requirements).

**`runtime/k8s/` sessions:**

- `startSession` creates (or finds) a Pod labelled
  `loop.kind=session, loop.project=<id>, loop.session=<type>`, with
  `tty`/`stdin`, the sandbox image, `/project` (hostPath of the repo),
  `/claudeconfig` (hostPath of `state/claudeconfig`), `/opt/loop`
  (`state/agents`, read-only), the same env as today, the KVM resource when
  available, and `hostUsers: false` when available. It returns
  `kubectl attach -it` argv for the PTY. `kubectl` (pinned to the k3s
  version) ships in Loop's image.
- **`destroySession` deletes the Pod.** Killing the attach doesn't stop it.
  This replaces today's SIGTERM-the-podman-process dance.
- Sandbox pods survive a Loop restart. On startup Loop finds them by label
  and reattaches on the next WebSocket connect, which today's setup can't do.
  Pods whose image is stale are still marked `stale`, as now.
- Sandbox images: `prepareSandbox` keeps the content hash and generated
  Dockerfile. `wrapWithBuild` runs `buildctl … --output push` inside the PTY
  before the attach, so build output still streams into the tab. Shared
  builds use BuildKit's own deduplication instead of `flock`.
- Agent CLIs: `installAgents` runs `install-agents.sh` as a one-off Pod with
  `state/agents` mounted read-write.
- IPC is unchanged: the Unix sockets live in `state/claudeconfig`, which
  Loop's Pod and every sandbox share through hostPath on the one node.
  (Moving them to HTTP is still right for later, but not needed for parity.)
- Agents reach their app through the node IP (downward API `status.hostIP`)
  and `HOST_PORT`. `AGENT_INSTRUCTIONS` changes from `localhost` to
  `$LOOP_HOST:$HOST_PORT`.

**Exit:** a third, throwaway instance (for example `spike`) runs on k3s on
this machine, with agent and shell tabs, sandbox layers, Claude/Codex, shared
files, git push and the busy spinner all working. Stacks don't work yet: the
Run button explains that.

### Stage 4 — Stacks on k3s (M)

- `stackUp`: `config` → translate → build every `build:` service with
  BuildKit (output into the Logs buffer, as `compose up --build` does now) →
  apply Pod + Service with image digests. `stackDown` deletes them by label.
  `cancelStackUp` cancels the build.
- `stackLogs` follows each container's logs through the API, prefixed with
  the service name. Container restarts show up as events in the buffer.
- `stackEndpoints` reads the Service's node port. `restoreStacks` lists stack
  Pods by label.
- `HOST_PORT` allocation is unchanged (`data.js`); the API server now rejects
  a duplicate.
- Volumes UI and image cleanup: list and delete `state/volumes/<project>/*`;
  `inUse` comes from which stack Pods mount it. The registry's own GC
  handles unused images, and `pruneSandboxImages` becomes "delete registry
  tags no current `.loop/` resolves to".
- Deleting a project or workstream deletes its stack, sessions and
  `state/volumes/<id>`. Workstreams are just more project ids, so this is
  isolated for free, as today.

**Exit:** every corpus project expected to work does: Run, Stop, logs,
ports, reopening the page, restarting Loop while stacks run. dbgos runs QEMU
with KVM inside its stack.

### Stage 5 — Migrate this machine and cut over (M)

- `install.sh --migrate-from-docker`:
  - copies the `claude_config` Docker volume into `state/claudeconfig`
  - leaves `data/` in place
  - optionally (`--with-volumes`) copies each podman named volume out of the
    `podman_storage` Docker volume into `state/volumes/…`, converting
    ownership from rootless podman's mapping (container uid N stored as host
    uid 100000+N−1, container root as poduser) to the Stage 0 uid layout.
  - Agent CLIs and images are rebuilt, not copied.
- Order: tasha first (smaller, and checks the second-instance path), then
  claudeproj. Split `portRange` between them as part of the migration.
  Keep the old Docker volumes until each instance has been used for a while.
- Then remove the nested-podman path: `podman/`, `app-entrypoint.sh`/
  `start.sh` podman recovery (renumber, boltdb migration, orphan cleanup,
  volume stash), `runtime/podman/`, the Docker `docker-compose.yml` for Loop,
  and the matching CLAUDE.md sections. (See the open decision about keeping
  the podman driver.)

**Exit:** both instances run only on k3s; `docker ps` shows no Loop
containers; the parity checklist passes on both.

### Stage 6 — Bring up the GPU machine from scratch (S)

The other machine tests the install path from nothing:

- Fresh clone + `./install.sh`. Note every manual step, and fix the script
  until there are none.
- NVIDIA toolkit, `nvidia` RuntimeClass, device plugin with time-slicing.
- A sandbox requesting GPU runs `nvidia-smi`, and two projects using the GPU
  at once both work. A compose service using the standard
  `deploy.resources.reservations.devices` syntax gets the GPU under Loop and
  also under plain `docker compose up`.
- The sandbox dialog shows KVM / GPU / user-namespace status.

**Exit:** a written setup guide in the README, matching what the script does.

## Later (designed for, not in this plan)

- **Deploy:** an image from a commit, a Deployment + Service + Ingress
  (re-enable Traefik), cert-manager with a Cloudflare DNS-01 wildcard,
  oauth2-proxy ForwardAuth, data separate from the workstream's. The registry,
  labels, translator and namespace layout above are what it builds on.
- Workstream test versions on subdomains, and eventually retiring
  `HOST_PORT`.
- IPC over HTTP instead of Unix sockets (needed before multi-node).
- A repo-less installer, with published images.
- "Run this checkout as a test instance" for developing Loop inside Loop.

## Decisions (2026-11-29)

1. **`network_mode: host`:** allowed when explicitly enabled per project.
   vybloop is a failed Loop-in-Loop experiment, to revisit after the
   transition; minecraft-tools is defunct but may come back.
2. **Privileged projects / Loop in Loop:** a second pass after the
   transition.
3. **Podman driver:** removed after cutover.
4. **Sandbox pods after a Loop restart:** kept and reattached. Idle shutdown
   is a second pass.
5. **GPU:** sandboxes get all GPUs by default (as KVM today); compose services
   ask for it with the standard compose syntax.

## Progress log

Newest last. Written as the work happens.

- **2026-11-29:** k3s v1.37.2+k3s1 (containerd 2.3.7) installed on the host by
  Tim with `/etc/rancher/k3s/config.yaml`: Traefik and servicelb disabled
  (this host already runs Traefik on 80/443), `service-node-port-range:
  22000-24999`, plus `registries.yaml` mirroring `127.0.0.1:5005` over HTTP.
  The admin kubeconfig is in `~/.kube/config`; the k3s `kubectl` needs
  `KUBECONFIG` set to use it. Test instances use NodePorts 24000–24999 so they
  can't collide with the Docker instances' 22000–23000.
- **Stage 0 spike, 2026-11-29: GO.** Results per item:
  1. *Docker coexistence:* both Docker instances (9876, 6543) keep answering
     with k3s running. k3s added `cni0`/`flannel.1` on 10.42.0.0/24; no clash
     with the host's 172.16–172.30 and 192.168.x Docker networks. (iptables
     not inspected: no sudo.)
  2. *BuildKit + zot:* rootless BuildKit (`moby/buildkit:v0.35.1-rootless`,
     host network, `--oci-worker-no-process-sandbox`) builds with network
     access in `RUN`, pushes to zot on `127.0.0.1:5005`, and a pod pulls the
     image through the `registries.yaml` mirror. `buildctl --addr
     kube-pod://…` from the host works with only the kubeconfig. Building
     `inner-container/` itself failed only because `archive.ubuntu.com` is
     unreachable from this host right now (from the host and plain Docker
     too; `security.ubuntu.com`, Debian and NodeSource are fine). That's
     environmental.
  3. *Attach in a PTY:* `kubectl attach -it` in a pseudo-terminal passes the
     window size and input; killing the attach leaves the pod running;
     reattaching at a new size works.
  4. *Ownership:* `hostUsers: false` works (containerd 2.3.7, kernel 6.5): pod
     root runs as host uid 3874553856+, and hostPath volumes are ID-mapped.
     **In both modes, files a pod creates in `./data` are owned by host root**,
     where today they're uid 1001 (`tasha`/poduser) with group `domainadmin`,
     which is how Tim edits them from the host. Recorded under *Decisions
     needed*.
  5. *KVM:* the generic device plugin offers `loop.internal/kvm`. A normal pod
     opens `/dev/kvm` and gets `KVM_GET_API_VERSION = 12`. **A user-namespaced
     pod gets `EACCES`**: Ubuntu creates `/dev/kvm` as `root:kvm 0660` and the
     kvm group doesn't map into the namespace. So pods that request KVM run
     without a user namespace unless `/dev/kvm` is 0666. That takes a host
     udev rule (Debian/Fedora/Arch ship 0666 by default), which needs sudo
     and is optional.
  6. *Compose parser:* `docker compose config --format json` (Compose v5.1.4)
     works with `DOCKER_HOST` pointing at nothing and resolves
     `${HOST_PORT}`, devices and volumes.
  7. *Admission policy:* `k8s/instance/policy.yaml` denies privileged pods,
     added capabilities, unconfined seccomp/AppArmor, hostPID/IPC,
     hostNetwork outside the allowlist, a missing
     `automountServiceAccountToken: false`, and hostPath outside the
     instance roots (including prefix tricks like `data-evil`). Pods in other
     namespaces are unaffected.
  - **New design rule found in the spike:** an agent can put a symlink in its
    repo (`evil -> /`), and a compose bind mount of it would become a hostPath
    to the host's `/`. So Loop never puts an agent-controlled path in a
    hostPath. Bind mounts become `subPath`s of the repo volume, which is
    itself a fixed hostPath. Verified: the kubelet refuses a subPath symlink
    that resolves outside the volume (`failed to prepare subPath`) and allows
    one that stays inside.

## Decisions needed (for Tim)

- **Host-side ownership of files pods create in `./data`** (finding 4).
  Options: (a) accept root-owned files: Loop works the same, but editing or
  deleting agent-created files from the host needs sudo or Loop's shell tab;
  (b) run sandbox and stack containers as uid 1001 instead of root: matches
  today's host view, but agents lose root in the sandbox (no `apt-get` at
  runtime; `.loop/sandbox.Dockerfile` still runs as root at build time);
  (c) a default ACL on `./data` granting `domainadmin` rwX: no container
  changes, but files created 0644 stay group read-only. **Built for now:
  (a)**, which changes nothing in the containers and is reversible.
- **Optional:** a udev rule making `/dev/kvm` 0666, so KVM pods can use user
  namespaces too (finding 5).
- **Stage 1 done, 2026-11-29.** `backend/src/runtime/` with the interface
  documented in `runtime/index.js` and the podman driver in `runtime/podman/`
  (`sessions`, `sandbox`, `stacks`, `storage`, `agents`). `storage-gc.js` was
  folded into `runtime/podman/storage.js`. What a sandbox runs is now a
  runtime-neutral `sessionSpec()` in `agent-cli.js`. `grep "'podman'" src`
  matches only `runtime/podman/` (and the driver selector). Backend tests
  added (`npm test`, `node:test`): the podman argv for claude/codex/shell is
  checked flag-for-flag against the pre-refactor commands. `LOOP_DB_PATH`
  overrides `data.js`'s database so tests can't touch a real instance.
  *Verified:* tests; the backend boots on the host with an empty database and
  serves the API (podman calls fail there as expected). *Not verified:* the
  manual parity checklist inside a Docker instance. That needs a build of
  `claude-inner`, which is blocked by the `archive.ubuntu.com` outage; run it
  before cutover. *Deferred:* `LOOP_INSTANCE` naming and the `portRange`
  overlap check move to the k8s side (Stage 3 `install.sh`), because renaming
  podman compose projects would orphan running stacks.
- **Stage 2 done, 2026-11-29.** `runtime/k8s/compose.js` (translator),
  `compose-config.js` (runs the reference parser), `stack-plan.js` (both, with
  this instance's paths), `GET /api/projects/:id/stack-manifest`, and the
  per-project `hostNetwork` opt-in (`POST /api/projects/:id/host-network`;
  workstreams inherit it from their parent). **Corpus: 60/62 translate.** The
  two that don't are the expected ones: minecraft-tools needs the
  host-networking opt-in, and vybloop is privileged (second pass). Run
  `node backend/scripts/compose-corpus.js data` to recheck. Changes from the
  plan, found by surveying the corpus:
  - **Published ports become `hostPort`s, not NodePorts.** 18 projects publish
    fixed host ports from before the `${HOST_PORT}` convention (`9880:8080`,
    `22011:22011`, `28080:8080`…), several outside any NodePort range.
    `hostPort` binds the host port as podman's publish did, for any number. No
    Service objects are needed. The k3s `service-node-port-range` setting is
    now unused but harmless.
  - **`init: true` → `shareProcessNamespace`** (the pod's pause process is PID 1
    and reaps orphans) instead of injecting catatonit, so images are untouched.
  - **Named volumes are seeded from the image while empty**, as Docker and
    podman do, by an init container reading the service image through an
    *image volume*. Without it, a volume mounted over a path the image fills
    would come up empty. Stage 4 must confirm image volumes work on this k3s.
  - `additional_contexts: service:<name>` (easbirdnet) is supported. Builds
    run in dependency order and pass the earlier image as a named context.
  - The corpus is **not committed** as fixtures. It's private project data, and
    two projects' `.env` files (git-ignored, untracked) hold Anthropic API keys
    that compose interpolates. The committed tests use synthetic models
    covering each mapping.
  - Loop's Docker image gets the standalone `docker-compose` binary
    (checksum-pinned `ADD` stages, so existing apt layers stay cached).
  - *Not done:* the "Show generated manifest" view in the UI. The endpoint
    exists; the view comes with Stage 4.
- **Stage 3 done, 2026-11-29.** `install.sh` (shared infrastructure +
  instance, idempotent; prints the k3s install commands if k3s is missing),
  `dev.sh` (= `install.sh --only-loop`), `k8s/loop.Dockerfile`,
  `k8s/instance/{namespaces,rbac,policy,network,loop}.yaml`, and the k8s
  driver's sessions, sandbox images and agent install (`runtime/k8s/`).
  Test instance: `./install.sh --instance k3stest --root .k3s-test/k3stest
  --port 9877` (port range 24000–24999 in its `projects.json`, clear of the
  Docker instances). **Verified on it:**
  - Fresh install builds `claude-inner` (via `LOOP_APT_MIRROR`, see below) and
    Loop's image, and rolls out. Loop reads the node through its
    ServiceAccount (KVM detected) and installs the agent CLIs through a
    one-off pod (Claude Code 2.1.332, Codex 0.172.0).
  - Shell tab: pod `sbx-shell-<id>` with the repo at `/project`, the CLIs at
    `/opt/loop`, `/dev/kvm`, and the right terminal size.
  - Agent tab: Claude Code's full-screen UI renders through the attach.
    Switching that project to Codex replaces only its agent pod.
  - `.loop/sandbox.Dockerfile`: built in the terminal through BuildKit,
    pushed, and the new pod runs on it. `/api/projects/:id/sandbox` reports
    built/stale correctly.
  - Sandbox pods **survive Loop restarts** (`dev.sh` replaces Loop's pod) and
    are reattached. **Restart this sandbox** deletes the pod, and the
    reconnect waits for it to terminate before starting a new one.
  - IPC over the `claudeconfig` hostPath: the share tool records the file;
    the git credential helper gets a credential from the broker.
  - `dev.sh` round trip for a backend change: **~17 s**.
  - *Not verified:* the busy spinner and turn-done notification (they need a
    logged-in agent, and the test instance deliberately has no copy of
    Tim's Claude login), and **Update agent CLIs** from the menu (same code
    path as the startup install, which was verified).
  Found and fixed along the way:
  - The server dropped WebSocket messages sent before the session was
    attached (the first resize, mostly). It now buffers and replays them.
    This affects both runtimes; under podman the UI's 1 s re-resize had been
    hiding it.
  - `archive.ubuntu.com` is unreachable from this host, so `install.sh` takes
    `LOOP_APT_MIRROR` and swaps the sandbox Dockerfile's `FROM ubuntu:24.04`
    for a mirror-patched copy (a BuildKit named-context override) without
    editing the Dockerfile. Images built that way keep the mirror in their apt
    sources.
  - BuildKit has a second socket on a host directory
    (`/run/loop-buildkit`), which Loop's pod mounts. That way Loop needs no
    exec rights into `loop-infra`.
  - Loop's pod runs as root. Agent-created files are host-root-owned (stage 0,
    finding 4), and Loop's git operations must be able to modify them.
- **Stage 4 done, 2026-11-29.** `runtime/k8s/stacks.js` (build with BuildKit →
  one pod → wait, with heartbeats; Stop; ports; `kubectl logs -f` that
  re-follows while the pod lives; cancel) and `runtime/k8s/storage.js`
  (volumes as directories, deleted-project cleanup including registry
  images), a **Stack manifest…** dialog (top-bar menu, project pages with a
  compose file) that shows the translation and holds the host-networking
  opt-in, `uninstall.sh`, and restoring stack state at startup under k8s
  (stacks keep running across Loop restarts). **Verified on the test
  instance with real projects** (imported from `data/` by mirror clone):
  - `poker-3`, a legacy fixed `9880:8080`: built, started in 25 s, answers
    on `127.0.0.1:9880` and the LAN address. Deleting the project removed the
    stack and freed the port.
  - `dbgos`: KVM inside the stack without privileges (QEMU runs `-accel kvm`
    with the device mapped). `init: true` gives `/pause` as PID 1. The named
    volume was seeded, persisted across Stop/Run (marker file), was refused
    deletion while running (409), and was deleted after Stop.
  - easbirdnet workstream (two services, `additional_contexts: service:`):
    ordered builds, both volumes seeded, starts and serves.
  - `zombie-dodger`: its last commit doesn't compile (a Go type error). The
    build log shows that, and the project goes to `error`, as expected.
  - Loop restart: all stacks and sandbox pods keep running, and Loop restores
    their state. **Update agent CLIs**: about 21 s, new install swapped in,
    sessions restarted, stacks untouched. Startup cleanup removed a deleted
    project's registry image.
  - Second instance `k3stest2`: `install.sh` refused a port range
    overlapping `k3stest`'s, then ran alongside it. Its ServiceAccount can't
    read or delete the other instance's pods, read secrets, or create pods
    outside its namespace. `uninstall.sh --purge-root` removed it entirely
    (including root-owned files) and left `k3stest` alone.
  - NetworkPolicy from a sandbox: internet, npm and DNS work; this host
    (Loop, apps) works; the LAN router and Docker bridge networks are
    blocked.
  Found and fixed:
  - **Per-service restart policies.** With one pod-level policy, a one-shot
    `restart: "no"` service (easbirdnet's `birdnet`) was restarted forever
    next to an always-on one. Containers now carry their own `restartPolicy`
    (`ContainerRestartRules`, beta and enabled on k3s 1.37) when it differs
    from the pod's.
  - **Sandboxes couldn't reach their app's port.** A connection to a
    `hostPort` on this host is redirected to the stack pod's own address,
    which the private-range block refused. The policy now allows the
    instance's own pods.
  - **Git "dubious ownership".** Under k8s, Loop and sandboxes are host root,
    while migrated repos are owned by uid 1001, so git refuses to work in
    them. The shared gitconfig sets `safe.directory=*` under the k8s runtime
    (each sandbox only sees its own repo). This would have broken every git
    operation after migration.
  - Large images pay one extra pull: BuildKit pushes to the registry, then
    containerd pulls (42 s for a 1 GB image here). Podman had no such step.
    Acceptable for now; the alternative needs containerd's socket in the
    builder.
- **Stopped before Stage 5 (migration), as agreed.** Nothing about the Docker
  instances has changed: they still run the old images. The changes that
  reach them on their next rebuild are the runtime refactor (no behaviour
  change), the message-buffer fix, and the `docker-compose` binary in the
  image. The test instance `k3stest` is still running on port 9877
  (`./uninstall.sh --instance k3stest --purge-root .k3s-test/k3stest` removes
  it).

## Before Stage 5 (for Tim)

- **Rotate the GitHub PAT in `.env`.** It was printed in full into the
  working session's output during the credential-helper test (see the
  session notes).
- Review the decision on root-owned files in `./data` (*Decisions needed*
  above).
- Parity under podman, unverified until a Docker rebuild: the refactor is
  covered by argv tests and a boot test, but run the manual checklist once
  (Stage 1 exit) after rebuilding one Docker instance, ideally tasha first.
- Still to build in Stage 5: `install.sh --migrate-from-docker` (copy
  `claude_config`, optional podman volumes with uid conversion), splitting the
  two instances' `portRange`s (both are 22000-23000 today), and the GPU
  manifest (`k8s/shared/nvidia.yaml`, which `install.sh` already applies when
  present) for Stage 6.

## Stage 5 progress (2026-11-29)

- **claudeproj migrated to k3s** (instance `claudeproj`, port 9876, root =
  this checkout). Docker instance stopped with `docker compose stop` and its
  volumes kept for rollback (`kubectl -n loop-claudeproj scale deploy loop
  --replicas=0 && docker compose -p claudeproj start loop`).
- State copied by a one-off local script (not committed; only this machine
  had Docker instances): `claude_config` → `state/claudeconfig` (ownership
  kept, sockets skipped, all 12,680 entries verified), and the four podman
  volumes → `state/volumes/<project>/<vol>` with owners translated from
  rootless podman's mapping (poduser → 0, subuid 100000+k → k+1).
- The 6 stacks that were running under Docker were restarted under k8s and
  serve on their old ports; migrated volume data was kept (not reseeded) and
  is writable by the apps' own uids (e.g. chaser-game as node/1000).
- **Found: root's inotify instances.** Loop and every pod count against
  host root's `fs.inotify.max_user_instances` (user-namespaced pods too, since
  ucounts are charged up to the creating uid). Ubuntu's default 128 was
  already exhausted by the host's other services, so Loop died with `EMFILE`
  on its first watcher. Fixed with `fs.inotify.max_user_instances = 8192` in
  `/etc/sysctl.d/90-loop.conf`; `install.sh` now refuses to run below 8192 and
  prints the command.
- Next: tasha, after this instance has been used for a while. Its
  `portRange` must be moved off 22000-23000 first (install.sh's overlap check
  will insist), which reassigns its projects' ports.
- **tasha migrated** (instance `tasha`, port 6543, root `tasha/`). Its
  `portRange` moved to 23001-24000 and its five project ports were renumbered
  23001-23005 while it was stopped: Loop keeps a project's persisted port when
  the range changes, so changing the range alone would have left them on
  22000-22004, clashing with claudeproj's projects (two hostPorts on one node:
  the second stack pod would stay Pending). Its five podman volumes came across,
  including Postgres data (owner 999, recovered cleanly after the unclean stop).
  `install.sh` now takes the GitHub App key from the instance's own root only,
  so tasha doesn't get claudeproj's.
- Both Docker instances are stopped, not removed; their volumes remain.
- Remaining for Stage 5: remove the nested-podman path once both have been used
  for a while.
- **Nested-podman path removed** (Stage 5 exit). Gone: `podman/`, `podman-web/`
  (a prototype built on podman-base), the root `Dockerfile` and
  `docker-compose.yml`, `app-entrypoint.sh`, `start.sh`, `build.sh`,
  `init-server.js`, `runtime/podman/` and its tests. The runtime selector is
  k8s-only (no `LOOP_RUNTIME`), `safe.directory=*` is unconditional, the
  post-clone `chown -R` (for podman's uid mapping) is gone, and README /
  CLAUDE.md describe the k3s setup only. Both instances run the result.
  Rolling it out found that `install.sh` deployed `loop@` (an empty digest)
  when the image build failed; builds now fail the script instead.
- The old Docker containers and volumes (`claudeproj_*`, `tasha_*_tasha`) are
  still there; removing them is the last cleanup.

## Stage 6 prep (2026-11-29)

- **GPU design change: no NVIDIA device plugin.** Pods get GPUs the way
  Docker's `--gpus` does: `runtimeClassName: nvidia` plus
  `NVIDIA_VISIBLE_DEVICES` (sandboxes `all`; compose `count: N` = the first N,
  `all`, `device_ids`; `NVIDIA_DRIVER_CAPABILITIES` from the reservation's
  capabilities, default `compute,utility`). Every pod can use every GPU and
  they compete for VRAM, which is what was wanted, with no time-slicing config
  and no k8s accounting (irrelevant on one node). `k8s/shared/nvidia.yaml` is
  not needed. GPU pods run without a user namespace until the NVIDIA hook is
  confirmed to work in one (test on the GPU machine: flip it in
  `sessions.js`/`compose.js` and run `nvidia-smi` in a sandbox).
- k3s creates the `nvidia` RuntimeClass even with no NVIDIA runtime, so
  `install.sh` proves it: with `nvidia-smi` on the host it requires
  `nvidia-container-runtime`, then runs `nvidia-smi -L` in a test pod and
  fails fast with the kubelet's reason if that doesn't work (typically: the
  toolkit was installed after k3s started; restart k3s). `LOOP_NO_GPU=1`
  installs without GPU support.
- `install.sh` checks `/etc/rancher/k3s/registries.yaml` has the plain-HTTP
  mirror for `127.0.0.1:5005` (only printed before for a fresh k3s), and
  prints the fix.
- Untested on real hardware: the GPU path (this machine has no GPU). The
  failure path was exercised here with a fake `nvidia-smi`.
