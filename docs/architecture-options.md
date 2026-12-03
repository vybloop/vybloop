# Runtime architecture: options and recommendation

Status: decided 2026-11-29 — k3s (option C), parity first, Deploy deferred.
The staged plan is [k3s-migration-plan.md](k3s-migration-plan.md); where the
two differ (e.g. app volumes as hostPath directories rather than PVCs, IPC
kept on Unix sockets for now), the plan wins.

## Why this came up

Loop runs every agent sandbox and every project's compose stack under rootless
podman, inside one privileged Docker container. On a GPU host this broke: the
NVIDIA container toolkit mounts over `/proc/driver/nvidia` in the outer
container, and the kernel won't let a user namespace mount a fresh `/proc` while
parts of the existing one are covered. So crun fails with
`mount proc: Operation not permitted` for every inner container.

That bug alone doesn't justify a rewrite. It is a symptom of the outer
container's environment leaking into the inner one, which is the general cost
of nesting. The features planned next make this a good time to decide on the
runtime:

- **Deploy**: put a version of an app on `<app>.<domain>` behind a reverse
  proxy, with TLS and optional auth (oauth2-proxy), and manage its lifetime
  (restart, health, rollback) more like production.
- **Test versions** keep working as they do today: one stack per workstream.
- **Devices**: GPU and KVM for agent sandboxes and app containers.
- **Host isolation** stays a goal.

## What Loop depends on today

All runtime access is through the `podman` CLI: about 60 `execFile`/`spawn`
call sites across 9 backend files (`server.js` 28, `sandbox-image.js` 11,
`storage-gc.js` 9, `agent-cli.js` 5, and others). There is no abstraction
layer. They fall into six jobs:

| Job | Today | Files |
|---|---|---|
| Interactive sandboxes | `podman run --rm -it` in a node-pty PTY; persists across WS reconnects | `agent-cli.js`, `terminal-session.js`, `server.js` |
| Sandbox image builds | content-addressed `podman build` run inside the PTY, flock-shared | `sandbox-image.js`, `sandbox-layers.js` |
| App stacks | `podman compose -p <id> up/down/ps/logs`, `HOST_PORT` env | `server.js`, `log-manager.js`, `data.js` |
| Networking | host network; per-project `HOST_PORT` from `portRange`; `podman port`/TCP probe | `data.js`, `server.js` |
| Storage | named volumes, volumes UI, `loop-agents` volume, GC, start-up stash/restore | `storage-gc.js`, `server.js`, `start.sh` |
| Sandbox → Loop IPC | HTTP to Loop's sandbox API, with a per-project token (hooks, share tool, git credentials, workspace changes) | `sandbox-api.js`, `sandbox-client.js` |

A lot of `start.sh` and CLAUDE.md exists only to keep nested podman healthy:
lock renumbering, the sqlite→boltdb migration, orphaned c/storage containers,
the volume stash around `system reset`, fuse-overlayfs, and the `/dev/kvm` chmod.

### A note on isolation today

The outer container is `privileged: true`, which is effectively root on the
host. The isolation is real, but it comes from rootless podman *inside* that
container: agent processes run as subuids of an unprivileged user. Anything
that escapes podman lands in a privileged container. Options below that drop
`privileged` aren't a step down from today.

## Requirements each option has to meet

1. **Sandboxes**: long-lived interactive TTY per project/workstream, with a
   per-project image built from `.loop/`, GPU/KVM when asked for.
2. **Test stacks**: one isolated, reachable instance per workstream, built from
   the working tree, started and stopped from the UI.
3. **Deploy**: an immutable build of a chosen commit, run long-lived with its
   own data (separate from test data), on a stable hostname with TLS, optional
   SSO, restart-on-failure, and one-click rollback.
4. **Devices**: GPU (NVIDIA) and `/dev/kvm`, per sandbox/service, ideally
   shareable.
5. **Isolation**: an agent can't reach the host, other projects, or Loop's
   secrets beyond what it is given.
6. **Ops**: installing on a new machine stays close to "clone, `docker compose
   up`" or one script.

## Deploy looks the same in every option

The parts that make up "deploy" don't depend much on the runtime, so it's
worth fixing them first:

- **Artifact**: build an image from a commit (not from the working tree), tag
  it `<project>:<sha>`, and keep the last N for rollback.
- **Edge**: one reverse proxy owns ports 80/443. Wildcard TLS for
  `*.<domain>` needs DNS-01 (Let's Encrypt with a DNS-provider token); without
  that, HTTP-01 per hostname works only if the host is reachable from the
  internet. Internal-only setups can use a private CA instead.
- **Auth**: oauth2-proxy as a forward-auth target. The proxy asks it before
  routing (Traefik `ForwardAuth`, Caddy `forward_auth`). Each deployment has an
  auth toggle and an allowed-users/groups list.
- **Data**: deployments get their own volumes, never the workstream's.
  "Promote test data to prod" is an explicit, separate action, if it exists at
  all.
- **Test versions can use the same edge**: `feat-auth.quill.dev.<domain>`
  instead of `host:22017`. That would eventually retire `HOST_PORT` and
  `portRange`, with all routing going through one place.

## Options

### A. Keep nested podman, add the edge, fix GPU inside

Keep the architecture. Add Caddy (or Traefik) and oauth2-proxy as sibling
compose services on host networking. Loop writes their routes through the admin
API or a file provider. Deploy becomes a second compose project per app
(`<id>--deploy`), pinned to an image tag, with `restart: unless-stopped`.

GPU: don't let Docker's NVIDIA hook touch the outer container. Instead pass
the `/dev/nvidia*` nodes (already visible because it's privileged) and
bind-mount the host's driver libraries read-only. Then run
`nvidia-ctk cdi generate` at start-up inside the outer container, and give
inner containers `--device nvidia.com/gpu=all`.

- **+** Least work; nothing that works today changes.
- **+** Compose stays the project contract, which templates and agents already know.
- **−** The GPU path is unproven. The driver library set must match the host
  kernel module exactly, and the CDI spec has to be regenerated on every driver
  update. Needs a spike on the GPU machine before committing.
- **−** Keeps all the nested-podman maintenance (renumber, orphans, stash) and
  its ability to surprise on each new host.
- **−** "Production" lifetime is only compose restart policies, plus
  healthchecks that podman-compose honours unevenly.

### B. Rootless podman directly on the host (de-nest)

Run Loop as a service on the host under a dedicated unprivileged user (e.g.
`loop`) with its own rootless podman. Same CLI, same compose, no outer
container. Edge, oauth2-proxy and deployments run as podman **quadlets**, so
systemd supervises them, with restarts, start-on-boot and `podman auto-update`.

- **+** GPU works the supported way: rootless podman + CDI, with
  `nvidia-ctk cdi generate` on the host (NVIDIA documents this). KVM is a group
  membership. No `/proc` surprises.
- **+** Probably *better* isolation than today: no privileged container
  anywhere, everything under an unprivileged host user with subuids.
- **+** Most of the backend stays the same. `start.sh`'s recovery logic mostly
  goes away (runRoot and locks behave normally on a real host).
- **+** Quadlets give deployments real supervision without a cluster.
- **−** Install goes from `docker compose up` to an install script (user,
  subuids, linger, systemd units). Updating Loop itself needs a story (a
  quadlet for Loop, or a self-update).
- **−** Single host only, permanently.
- **−** Port 80/443 for a rootless proxy needs
  `net.ipv4.ip_unprivileged_port_start=80` or a socket-activated/rootful proxy.

### C. k3s, with Loop as a controller

Install k3s on the host. Loop runs as a Deployment with a ServiceAccount and
talks to the API through `@kubernetes/client-node`. Every runtime job maps
onto a k8s primitive:

| Job | k3s mapping |
|---|---|
| Sandboxes | A Pod per session with `tty: true`, `stdin: true`; Loop attaches over the attach/exec WebSocket. The pod outlives WS disconnects, so DirectSession semantics carry over; tmux mode runs tmux in the pod. |
| Sandbox images | BuildKit (rootless) in-cluster plus a local registry; k3s `registries.yaml` mirrors it. The `.loop/` content hash still names the tag. |
| Deploy | Loop generates Deployment + Service + Ingress (Traefik ships with k3s) + optional oauth2-proxy `ForwardAuth` middleware; cert-manager for TLS. Rollback = previous image tag. Probes, restarts, resource limits are native. |
| Test stacks | The hard part. See below. |
| Storage | PVCs on the local-path provisioner (ships with k3s). The volumes UI lists PVCs. |
| IPC | Replace the Unix sockets with an HTTP endpoint on Loop's Service, authenticated by a per-session token in the pod env. (A hostPath socket works on one node but locks it to one node.) |
| GPU | NVIDIA container toolkit on the host (k3s detects it) + a `nvidia` RuntimeClass + the NVIDIA device plugin; pods request `nvidia.com/gpu: 1`. Time-slicing shares one GPU across several pods. |
| KVM | A device plugin for `/dev/kvm` (e.g. generic-device-plugin); pods request it without being privileged. |
| Isolation | A namespace per project; agent pods unprivileged, with pod user namespaces (`hostUsers: false`, needs containerd 2 and kernel ≥ 6.3), a NetworkPolicy default-deny with allow-to-internet, and no API token unless given one. Optional: Kata or gVisor RuntimeClass for agents (Kata needs KVM; GPU passthrough with Kata is hard). |

**Test stacks under k3s.** Projects describe their apps with
`docker-compose.yml` today, and the templates, the agent instructions and
the agents' habits all assume it. Three ways to handle this:

1. **Translate compose to k8s** in Loop for a supported subset (`build`,
   `image`, `ports`, `environment`, named volumes, `depends_on` ignored,
   `devices`). Each service becomes Deployment + Service, the published port
   becomes an Ingress host. `kompose` shows this is feasible but lossy:
   `network_mode: host`, bind mounts, and build args with context outside
   the repo don't translate. Clear errors for unsupported keys are essential.
2. **Change the project contract** to k8s manifests or a small Loop-specific
   format that Loop renders to both. Agents can write k8s YAML well, and a
   namespace-scoped kubeconfig in the sandbox would let them iterate on their
   own stack (`kubectl apply` into their namespace only). This is a real change
   for every existing project and template.
3. **Keep compose for test stacks only**, run by podman inside a dedicated
   dev pod. This brings nesting back, along with the `/proc` problem on GPU
   nodes; it would only be a stopgap.

The recommendation below goes with (1) first, keeping (2) as an option for
projects that outgrow it.

- **+** Deploy, TLS, auth, health, rollback, GPU and KVM are all solved,
  well-documented problems.
- **+** No privileged container; isolation per pod, per namespace, per network
  policy, and stronger options (Kata) if wanted.
- **+** Can grow to more than one node (e.g. a GPU box joining as an agent node).
- **−** The largest change: a new runtime driver for every job above, an
  in-cluster build pipeline, compose translation, and a new install story
  (`k3s` install plus a Loop manifest/Helm chart).
- **−** More moving parts to keep alive (k3s, Traefik, cert-manager, BuildKit,
  registry, device plugins). Upgrades are now cluster upgrades.
- **−** Rootful containerd on the host: k3s itself is root. The host is
  protected by pod security, not by running everything as an unprivileged user
  as in B.

### D. Any of the above inside a VM

The strongest host isolation: Loop, its runtime and all agents live in a VM.
It conflicts directly with the device requirements, though. GPU needs VFIO
PCI passthrough (the host loses the GPU, and it's per-VM), and KVM for agents
needs nested virtualization. Worth keeping as a deployment choice for
hosts that don't need devices, not as the architecture.

## Comparison

| | A. nested + edge | B. host rootless podman | C. k3s | D. VM |
|---|---|---|---|---|
| Effort | S | M | L | +M on top |
| GPU | spike, fragile | supported (CDI) | supported (device plugin) | passthrough only |
| KVM | works today | works | device plugin | nested virt |
| Deploy/TLS/auth | DIY on compose | quadlets + proxy | native | inherits |
| Prod lifetime (health, rollback) | weak | decent (systemd) | strong | inherits |
| Host isolation | privileged outer container | unprivileged user | pod security + userns | strongest |
| Compose as contract | yes | yes | translated | inherits |
| Multi-node later | no | no | yes | — |
| Nested-podman upkeep | all of it | none | none | — |

## Recommendation

**Target C (k3s), in stages, starting with a runtime abstraction that pays
off whichever option wins.** If running a cluster turns out to be more ops than
it's worth, B is the fallback, and stage 1 makes switching to it cheap.

Planned deployments with SSO, production-style lifetimes, GPU and KVM are
exactly what k8s already does. The alternatives would build each of those
again on top of compose. The real cost of C is test stacks, and that can wait
until last.

1. **Runtime interface (no behaviour change).** Move the ~60 podman call
   sites behind a `runtime/` module with a small interface:
   `startSession / attach / destroySession`, `ensureImage`,
   `stackUp / stackDown / stackStatus / stackLogs / stackEndpoints`,
   `listVolumes / removeVolume`, `gc`. The first implementation is today's
   podman code. This also makes A and B easy if C stalls.
2. **IPC over HTTP** (done: `sandbox-api.js`). Replace the three Unix sockets with authenticated HTTP
   endpoints. It works with the current runtime too: inner containers can
   already reach Loop on the host network. This removes the "everything shares
   `/claudeconfig`" coupling, which no multi-node or pod design can keep.
3. **Edge + deploy on k3s, alongside today's runtime.** Install k3s on the
   host. Loop gains a k8s client used only for deployments: build the commit's
   image (BuildKit), push to the local registry, apply
   Deployment/Service/Ingress, with optional oauth2-proxy middleware and
   cert-manager. Agents and test stacks stay on nested podman for now. This
   ships the Deploy button and exercises the cluster on its own before
   anything depends on it.
4. **Agent sandboxes as pods.** Implement the session part of the runtime
   interface on k8s (attach WebSocket, PVC for the repo, `loop-agents` as a
   read-only volume). GPU and KVM arrive here through device plugins, and this
   is the stage that fixes the GPU machine for agents.
5. **Test stacks as pods.** Compose-subset translation, an Ingress host per
   workstream, retiring `HOST_PORT`. Then remove the outer privileged
   container, nested podman, and the matching sections of `start.sh` and
   CLAUDE.md.

Stages 1–2 are worth doing even if the answer turns out to be B or A.

## Open questions

- **Domain and DNS.** Is there a domain with a DNS provider API (for wildcard
  DNS-01), or is this LAN/Tailscale-only (private CA, or Tailscale certs)?
- **Who logs in through oauth2-proxy?** One provider (GitHub, since the App
  exists already) or several; per-deployment allow lists.
- **Repo storage under k3s.** `/data/<id>/git` as hostPath (simple, one node)
  versus a PVC per project (portable). This decides whether "multi-node" is
  real or theoretical.
- **Compose features in use.** Survey existing projects for
  `network_mode: host`, bind mounts and `devices` before committing to the
  translation subset.
- **GPU sharing.** One GPU time-sliced across all sandboxes, or claimed
  exclusively per sandbox?
- **Is GPU urgent?** If the GPU machine needs to work before stage 4, spike
  option A's CDI-inside approach (about a day) as a bridge, knowing it's thrown
  away later.
