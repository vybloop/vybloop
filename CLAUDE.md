# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build & Run

Loop runs on a host-level single-node k3s. `./install.sh [--instance NAME] [--root DIR] [--port PORT]` installs or updates one instance, idempotently; `./dev.sh` (= `install.sh --only-loop`) rebuilds and rolls out just Loop's image (~17 s), the inner loop when working on Loop itself. In most cases there should be no need to run the app while doing UI changes. Backend tests: `cd backend && npm test`.

On a new machine `install.sh` writes `.env` from prompts (`--yes`: defaults) and does the host setup itself: it lists what's missing (k3s with `registries.yaml` for the local registry, the kubeconfig, nvidia-container-toolkit on a GPU machine, root's inotify limit), asks once, and runs each step with sudo, printing the command. The inotify limit (8192) matters because Loop and every pod run as (or are charged to) host root and share root's inotify instances with everything else root runs; Ubuntu's default of 128 is easily used up, after which Loop's file watchers die with `EMFILE`. Separately, with its own default-no prompt (never applied by `--yes`, and only warned about under `--only-loop`), it fixes `net.bridge.bridge-nf-call-iptables=0`, whether live or set by a sysctl.d file such as an old libvirt `bridge.conf`: with it off, pods can't reach Services on their own node, so cluster DNS times out while raw internet access still works. The fix writes `/etc/sysctl.d/zz-loop-bridge.conf`, named to sort after other sysctl.d files.

## Architecture

A project management UI ("Loop") for running Claude Code agents against multiple projects. Two components:

- **`backend/`** — Express + WebSocket server (Node.js, port 9876)
- **`frontend/`** — Vite + Lit web app

### Data file — `data/projects.json`

Single JSON file backing the project list. Edited directly by `backend/src/data.js` on every mutating API call.

```jsonc
{
  "config": {
    "terminalMode": "direct",               // "direct" | "tmux"
    "agentCli": "claude",                   // "claude" | "codex" | "copilot" | "antigravity" — default CLI for projects with no override
    "agentChosen": true,                    // false: the UI asks for an agent first (see "Agent CLI")
    "portRange": "22000-23000",             // host ports Loop hands out
    "nextPort": 22015,                      // cursor for per-project allocation
    "timezone": "America/Los_Angeles"       // IANA zone; passed to sandboxes as TZ
  },
  "projects": [
    {
      "id": "quill",                          // URL-safe slug derived from name, unique
      "name": "quill",
      "repo": "github.com/...",
      "description": "...",
      "branch": "main",
      "template": "web-app",
      "port": 22014,                          // stable HOST_PORT for this project
      "agentCli": "codex",                    // optional per-project override of config.agentCli
      "folderId": "work",                     // optional; home-screen folder (top-level projects only)
      "lastActivity": "2026-05-20T13:58:00Z" // ISO 8601 UTC
    }
  ],
  "folders": [
    { "id": "work", "name": "Work" }         // id slugified from name, de-duplicated with -2, -3…
  ]
}
```

`status` and `changes` are runtime-only; not persisted. Project repos are stored at `/data/<id>/git`.

Workstream rows live in the same `projects` array and additionally carry `parentId` and `workstream` (see "Workstreams" below).

`hasCompose` is a runtime-only boolean included in project responses — `true` when a `docker-compose.yml` / `compose.yml` (or `.yaml` variants) exists in the repo root.

### API reference — `backend/src/server.js`

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/projects` | List all projects (includes runtime `status`, `changes`). |
| `POST` | `/api/projects` | Create a project. Body: `{ name*, repo, branch, template }`. Returns 201. |
| `GET` | `/api/projects/:id` | Get a single project. |
| `GET` | `/api/projects/:id/changes` | List pending file changes. |
| `POST` | `/api/projects/:id/commit` | Commit staged changes. Body: `{ message, all }`; `all: true` stages everything first (the Summary view's Save). Clears the Description. |
| `GET` | `/api/projects/:id/summary` | The Description of the uncommitted work: `{ text, edited, at }` (see "The Summary view"). |
| `PUT` | `/api/projects/:id/summary` | The user's edit: `{ text }` (sets `edited`; empty text clears it). |
| `POST` | `/api/projects/:id/discard` | Undo changes: `git reset --hard HEAD` and `git clean -fd`. |
| `GET` | `/api/projects/:id/history` | Saved versions: `?limit=` (default 20, at most 200) → `{ versions: [{ sha, subject, time }], total }`, newest first. |
| `POST` | `/api/projects/:id/restore` | Go back to a version: `{ sha }`; its files become uncommitted changes (409 over uncommitted work). |
| `POST` | `/api/projects/:id/run` | Start or stop the project's compose stack. Requires `docker-compose.yml` in the repo root. Returns `{ status }`. |
| `POST` | `/api/projects/:id/sleep` | With `LOOP_STACK_SLEEP=1`: put the running dev stack to sleep; optional `{ quietMinutes }`, how long the project must have been quiet; 409 `{ error }` with the reason it shouldn't (see "Sleeping dev stacks"). |
| `POST` | `/api/projects/:id/wake` | With `LOOP_STACK_SLEEP=1`: wake it; answers `{ status, ready }` once its port accepts connections. When the cluster has no room for it: 503 `{ error, reason }`, `reason` `quota` (the namespace's ResourceQuota) or `capacity` (no node can take it); another failure: 500 `{ error }`. |
| `PUT` | `/api/projects/:id/keep-running` | `{ on }`: never put this project's dev stack to sleep. |
| `GET` | `/api/projects/:id/stack-manifest` | The stack as Loop runs it: `{ ok, pod, builds, warnings }` or `{ ok: false, error }`. |
| `POST` | `/api/projects/:id/host-network` | Opt the project in or out of `network_mode: host`. Body: `{ enabled }`. |
| `POST` | `/api/projects/:id/changes/stage-all` | Stage all changed files. |
| `POST` | `/api/projects/:id/changes/:fileId/toggle` | Toggle staged/unstaged for a file. |
| `GET` | `/api/projects/:id/deletion-impact` | Work that deleting this id would destroy: `{ commits, subjects, uncommittedFiles, hasRemote, branch }` (commits reachable from HEAD but from no remote-tracking ref). |
| `POST` | `/api/projects/:id/agent-cli` | Switch just this project/workstream's agent CLI. Body: `{ agentCli }`. Restarts only its agent session and sets the global default. |
| `GET` | `/api/projects/:id/workstreams` | List the project's workstreams (default first). |
| `POST` | `/api/projects/:id/workstreams` | Create a workstream. Body: `{ name }`. Returns 201 with `status: "cloning"`. |
| `DELETE` | `/api/projects/:id` | Delete a project or workstream (and, for a project, its workstreams). |
| `POST` | `/api/projects/:id/folder` | Move a top-level project into a folder. Body: `{ folderId }` (`null` = top level). |
| `GET` | `/api/folders` | List project folders. |
| `POST` | `/api/folders` | Create a folder. Body: `{ name }`. Returns 201. |
| `PATCH` | `/api/folders/:folderId` | Rename a folder. Body: `{ name }`. |
| `DELETE` | `/api/folders/:folderId` | Delete a folder; its projects move back to the top level (never deleted). |
| `GET` | `/api/templates` | List available project templates. |
| `GET` | `/api/config` | Get config (e.g. `terminalMode`), plus read-only `agents` (the agent CLIs offered, `LOOP_AGENTS`), `hostPorts` (false with `LOOP_HOST_PORTS=0`: the UI then hides the port range) and `resourceHistory` (true with `LOOP_METRICS_URL`: projects have a **Metrics** page) and `logHistory` (true with `LOOP_LOGS_URL`: the Logs page goes back in time). |
| `GET` | `/api/projects/:id/resources` | The project's resource history (see "Resource history"): `?range=1h\|6h\|24h\|7d` (default `24h`); `{ enabled: false }` without a metrics source. |
| `GET` | `/api/projects/:id/app-metrics` | The project's own app metrics (see "Resource history"): `{ enabled, names: [{ name, type }], targets: [{ kind, up, series, seriesLimit, dropped, samples, sampleLimit }] }`. |
| `GET` | `/api/projects/:id/app-metrics/series` | One app metric over time: `?name=&type=counter\|gauge\|histogram&kind=dev\|release&range=`; `{ series: [{ label, values }], other: { count, values } \| null, … }`. |
| `GET` | `/api/projects/:id/log-history` | The project's past app output (see "Log history"): `?kind=dev\|release&q=&range=1h\|6h\|24h\|7d&before=<ms>&services=a,b&build=0`; `{ enabled, lines: [{ time, msg, kind, service }], more, next?, notice?, off?, manageUrl? }`, newest first, with Loop's build lines (`service: ""`) among them unless `build=0`; `next` is the next page's `before`. |
| `GET` | `/api/projects/:id/log-history/counts` | Lines per step over the range, for the chart above them (same filters): `{ enabled, chart: { from, step, counts, matches } \| null }`. |
| `GET` | `/api/projects/:id/logs` | SSE: the dev stack's live output. `snapshot` (an array) then `line`, entries `{ time, service, msg }` (`service: ""` = Loop and builds). |
| `GET` | `/api/projects/:id/release/logs` | The live release's recent output: `{ lines: [{ time, service, msg }] }`. |
| `GET` | `/api/projects/:id/release/:n/build` | Release n's build log: `{ lines: [{ time, msg }] \| null }` (null: not kept). |
| `GET` | `/api/domains` | Custom domains for releases (see "Releases"): `{ enabled, manageUrl, limit, domains }`. |
| `PUT` | `/api/domains/:name` | Attach a domain to a project's release. Body: `{ release }` (a project id, or `null` to detach). |
| `GET` | `/api/session` | `{ user: { name, email } \| null, signOutUrl, accountUrl }`: the login token's `name`/`email` claims (`user` is null without a login check) and the account menu's links (`LOOP_AUTH_SIGNOUT_URL`, `LOOP_AUTH_ACCOUNT_URL`). |
| `PATCH` | `/api/config` | Update config. |
| `GET` | `/api/projects/:id/shared-files` | What the agent showed, newest first: files (`{ file, name, kind: "image"\|"audio"\|"video"\|"file", caption, size, createdAt }`) and views (`kind: "logs"\|"metrics"`, with `view`: its filters; `file` is only an id). |
| `GET` | `/api/projects/:id/shared-files/:file` | Serve one of those files. Images, audio and video inline, with Range requests (attachment with `?download=1`); everything else always as an attachment named after the original file. |
| `DELETE` | `/api/projects/:id/shared-files/:file` | Remove one entry (and its file). |
| `DELETE` | `/api/projects/:id/shared-files` | Remove all of a project's. |
| `POST` | `/api/projects/:id/attachments` | Give the agent a file, outside the repo (see "Giving the agent files"): the body is the file, with `Content-Length`; `?path=` its name or place in a dropped folder, `&batch=` the upload it belongs to (none: start one). Returns `{ batch, dir, path }`, as the sandbox sees them. 413 over 2 GB. |
| `DELETE` | `/api/projects/:id/attachments/:batch` | Delete an upload (a cancelled one). |
| `GET` | `/api/volumes` | List the stacks' named volumes: `{ name, createdAt, project, projectLabel, containers, inUse }`, `name` being `<project>_<volume>` (`projectLabel` is `null` when that project was deleted). |
| `DELETE` | `/api/volumes/:name` | Delete a volume (its directory under `<state>/volumes/`). 409 while a running pod mounts it. |
| `POST` | `/api/sandbox/restart` | Tear down all live agent/shell sessions so they respawn with the current image (the ☰ menu's **Restart all sandboxes**, on the home screen). |
| `GET` | `/api/projects/:id/sandbox` | The project's sandbox setup: `{ use, fragment, image, built, layers, warnings, error, configError, running, stale }` — `stale` when its running sandbox is on a different image than its setup now resolves to. |
| `PUT` | `/api/projects/:id/sandbox` | Set the library layers it uses. Body: `{ use: [layerId] }`. Writes `.loop/sandbox.json` in the repo. |
| `POST` | `/api/projects/:id/sandbox/promote` | Turn its `.loop/sandbox.Dockerfile` into a library layer. Body: `{ name, description, replace }`; `replace` switches the project to the new layer and removes its file. Returns 201 `{ layer, sandbox }`. |
| `GET` | `/api/sandbox-layers` | Library layers: `{ id, name, description, fragment, builtin, modified, usedBy: [{ id, label }] }`. |
| `POST` | `/api/sandbox-layers` | Create a layer. Body: `{ name*, description, fragment* }`; id slugified from the name. 409 if taken. |
| `PUT` | `/api/sandbox-layers/:layerId` | Edit a layer (a built-in gets a user override). |
| `DELETE` | `/api/sandbox-layers/:layerId` | Delete a user layer, or revert a modified built-in. |
| `POST` | `/api/projects/:id/sandbox/restart` | Tear down just this project/workstream's agent and shell sessions (Setup › Agent, **Restart the sandbox**) — rebuilding its sandbox image if `.loop/` changed. |
| `POST` | `/api/sandbox/update-agents` | Install the latest agent CLIs into `<state>/agents`, then restart sessions. Returns `{ versions: { id, claude, codex, node } }`. |

WebSocket endpoint: `ws://host/api/projects/:id/ws/:type` where `type` is `agent` or `shell`.

### Workstreams

A **workstream** is an isolated copy of a project's repo — its own working tree, its own git branch, its own agent/shell sandbox, its own compose stack — so several agents can work on different features in parallel. The original checkout is the "default" workstream. URLs: `/project/<projectId>` (default) and `/project/<projectId>/<workstream>`.

**A workstream is just a project row with a parent.** It is stored in the same `projects` array with

```
id       = `${parentId}--${workstream}`     e.g. "quill--feat-auth"
parentId = "quill"
workstream = "feat-auth"
```

`slugify()` collapses runs of `-`, so no plain project id can ever contain `--` and the composite is unambiguous. Because *everything* in the backend is keyed by a single opaque project id — repo path `/data/<id>/git`, `projectStatus`, terminal `sessions`, `watchers`, log buffers, the sandbox pods `sbx-<type>-<id>` and stack pod `stack-<id>`, the named-volume directory, the sandbox API token, and `LOOP_PROJECT_ID` in the sandbox env — workstreams get full isolation for free and every `/api/projects/:id/*` route works on them unchanged. **Do not add a second "workstream id" parameter to these paths**; widen the id instead.

Creation (`createWorkstream` in `data.js`) requires an upstream (`project.repo`) and runs in the background:

```sh
git clone /data/<parentId>/git /data/<parentId>--<slug>/git   # local, fast, carries unpushed commits
git remote set-url origin <upstream>                          # push independently of the parent
git fetch origin
git checkout -b <slug> --no-track origin/<baseBranch>
```

`--no-track` is load-bearing: without it git sets the branch's upstream to `origin/<baseBranch>` and a later `git push` refuses because the names don't match. The branch stays unpublished until the first sync, where `syncProject` runs `git push -u origin HEAD` (`getRemoteStatus` reports `hasUpstream: false` and the UI shows **Publish** instead of **Sync**).

Deleting a project deletes its workstreams; `server.js` tears down each child's sessions/watchers/logs/containers first, because `destroyProjectSessions(parentId)`'s `startsWith(\`${id}:\`)` filter does not match child session keys.

Workstreams get their own host port automatically (see "Host ports" below), so several can run at once.

### Folders

A purely organisational, one-level grouping on the home screen (`loop-home-screen.js`). Nothing but the home screen knows about them. A top-level project joins a folder via its `folderId`; workstreams never carry one — they always follow their parent. A `folderId` pointing at a missing folder is treated as top level. Projects are filed by dragging a card/row onto a folder (or any project inside it), or via **Move to** in the project's `…` menu (the only way on touch devices). In both views folders and projects with workstreams expand/collapse; the collapsed set is a per-viewer convenience in `localStorage` (`loop.home.collapsed`), and a search expands everything.

### Runtime layer — `backend/src/runtime/`

Everything that touches the container runtime goes through `runtime` (`runtime/index.js`, which documents the interface): sandbox sessions (`sessionCommand`, `destroySessions`, `capabilities`), sandbox images (`describeSandbox`), app stacks (`stackUp`/`stackDown`/`stackPorts`/`followStackLogs`/…), volumes, storage cleanup, and the agent-CLI install. The one implementation is `runtime/k8s/`. **No `kubectl` call belongs outside it.** What a sandbox *runs* is runtime-neutral and lives in `agent-cli.js` (`sessionSpec()`: argv, env, pass-through env); the driver decides *how* (`runtime/k8s/sessions.js` turns a spec into a pod).

Backend tests: `cd backend && npm test` (`node:test`). `test/setup.js` points `data.js` at a throwaway database via `LOOP_DB_PATH`. Importing `data.js` otherwise loads the instance's real `data/projects.json` and applies its git identity with `git config --global`, so tests must import `./setup.js` first.

### k8s runtime — `install.sh`, `dev.sh`, `k8s/`, `backend/src/runtime/k8s/`

`docs/k3s-migration-plan.md` has the design and its history. `install.sh` sets up the **shared** part once per host, in `loop-infra`: zot registry on `127.0.0.1:5005`, rootless BuildKit, the KVM device plugin (`k8s/shared/`). Then the **instance**: namespaces `loop-<instance>` (Loop) and `loop-<instance>-work` (its pods), RBAC, the admission policy, egress NetworkPolicy, secrets from `<root>/.env` and `<root>/*.pem`, and the `claude-inner` and Loop images (`k8s/instance/`, `k8s/loop.Dockerfile`), all built with the cluster's BuildKit via `./bin/buildctl --addr kube-pod://…`. State lives under `<root>/data` (projects) and `<root>/state/{claudeconfig,agents,volumes}`; everything Loop creates is labelled `loop.instance`, and the backend never creates cluster-scoped objects (that's install.sh's job), so several instances can share a cluster. Instances must not have overlapping `portRange`s (install.sh checks): published ports are node-wide hostPorts. `./uninstall.sh --instance NAME [--purge-root DIR]` removes an instance.

Loop's pod runs as root on the host network. Files pods write into `./data` are owned by host root (with or without a user namespace); repos carried over from the old Docker setup are owned by uid 1001. So the shared gitconfig sets `safe.directory=*`.

Sessions (`runtime/k8s/sessions.js`): each agent/shell session is a Pod `sbx-<type>-<id>` (tty+stdin). The PTY runs a script that builds the `.loop/` image if needed (BuildKit through `/run/buildkit`), creates the pod if there isn't a live one, and `kubectl attach`es. Each session pod also has a Secret `sbx-<type>-<id>-env` holding its sandbox API token (applied before the pod, deleted with it). Its one container runs `MAIN_SCRIPT` first, which starts the workspace watcher (see "Sandbox API") and a resize relay next to the session's command, then `exec`s that command: the watcher sits in the same container because under some sandboxed runtimes (gVisor) inotify doesn't see another container's writes to a shared volume, and the relay sends `SIGWINCH` to the terminal's foreground process group when the TTY's size changes, because such runtimes resize it on attach without signalling. The relay is `sandbox/loop-resize.pl` (written to `/claudeconfig/loop-resize.pl`): it reads the size every 250 ms through `/proc/<pid>/fd/0` with an `ioctl` and starts no process, which costs nothing measurable. In an image without `perl` a shell loop running `stty` twice a second does it instead, which kept about 17 millicores busy under gVisor. Not Node: libuv reopens a terminal by its name, which under gVisor reaches a terminal whose size never changes. **Pods outlive the PTY**: they survive disconnects and Loop restarts and are reattached; `destroySessions()` deletes them, and so does idle reaping when it's on (see "Idle reaping"). KVM goes to every sandbox through the `loop.internal/kvm` device-plugin resource; a pod with KVM runs without a user namespace unless install.sh found `/dev/kvm` world-writable. **GPUs** use no device plugin: like Docker's `--gpus all`, every sandbox gets `runtimeClassName: nvidia` and `NVIDIA_VISIBLE_DEVICES=all`, so all pods share all GPUs and compete for VRAM; `agentInstructions()` then tells the agents so, with the compose syntax. k3s registers the `nvidia` runtime only if it finds nvidia-container-toolkit at startup (and creates the RuntimeClass regardless), so install.sh runs `nvidia-smi` in a test pod and passes `LOOP_GPU_COUNT` only when that works (`LOOP_NO_GPU=1` skips it). API keys reach sandboxes through the `loop-agent-env` Secret (`secretKeyRef`), never inline in pod specs.

Pod names are kept stable for whatever collects logs or metrics by them: sandboxes `sbx-<type>-<id>`, dev stacks `stack-<id>`, releases' pods start `release-<id>-` (their Deployment's); renaming them breaks those silently.

Stacks (`runtime/k8s/stacks.js`): Run builds each `build:` service with BuildKit (`build-arg`s, `target`, named contexts, output on the Logs page), creates the stack pod `stack-<id>` and waits for its containers to start. Each stack also gets a Service `stack-<id>` (label `loop.published=dev`) with one port per published port, for anything that routes hostnames to apps; creating it is best-effort, since host ports already make the app reachable. Stop deletes both; logs follow `kubectl logs -f --all-containers --timestamps`, parsed into `{ time, service, msg }`. Stacks keep running across Loop restarts; `restoreComposeStates()` picks their state back up at startup. Named volumes are directories under `<state>/volumes/<project>/`, listed and deleted by the Volumes UI as `<project>_<volume>`. Every repository Loop pushes a stack image to is recorded in `<state>/registry-repositories.json`, so a deleted project's images are found without the registry's catalog (which a repository-scoped credential can't read); the catalog is still used where it's readable. Sandboxes and stacks can reach the internet, this host and the instance's own pods, but not the rest of the LAN (`k8s/instance/network.yaml`).

### Compose → k8s translation — `backend/src/runtime/k8s/compose.js`

A project's compose file is the contract. `compose-config.js` runs the reference parser (`docker-compose config --format json`, the standalone binary in Loop's image; `DOCKER_HOST` points nowhere), and `translateStack()` turns the normalized model into build steps plus **one Pod per stack** (one container per service), copying podman-compose's single-pod semantics, which is what stacks ran on before: services share a network namespace, reach each other on `localhost` and by service name (`hostAliases`). Published ports become `hostPort`s, so fixed legacy ports (`9880:8080`) work like `${HOST_PORT}`. It is **strict**: every key is mapped, deliberately ignored (no effect in one pod: `depends_on`, `networks`, `container_name`…), or a user-facing error naming service and key. Notable mappings: bind mounts → `subPath`s of the one repo hostPath volume (never a hostPath of their own: the kubelet refuses a subPath symlink that escapes the volume, so a planted `evil -> /` can't mount the host), named volumes → `<state>/volumes/<project>/<name>` seeded from the image by an init container while empty (as Docker does), `init: true` → `shareProcessNamespace`, each service keeps its own `restart` (the pod gets the most permissive policy; others override it per container), `/dev/kvm` → the `loop.internal/kvm` resource (and no user namespace, since Ubuntu's `/dev/kvm` is `root:kvm 0660`), GPU via the standard `deploy.resources.reservations.devices` (the parser adds an empty `deploy.placement` to every `deploy`, so empty `deploy` keys are skipped, not errors) → `runtimeClassName: nvidia` plus `NVIDIA_VISIBLE_DEVICES` (`count: N` = the first N GPUs, `all`, or `device_ids`, as Docker does; no user namespace), `network_mode: host` only when the project opted in (`hostNetwork` on its row, `POST /api/projects/:id/host-network`), and **Prometheus scrape annotations are passed through**: a service's labels `prometheus.io/scrape: "true"`, `prometheus.io/port` and optionally `prometheus.io/path` (default `/metrics`) become the same annotations on the stack's pod (dev and release), for whatever scrapes the cluster; one port per pod, so the first service that asks wins and the others get a warning (other labels stay ignored). `GET /api/projects/:id/stack-manifest` returns the result or the error (the UI uses it for the service names). `node backend/scripts/compose-corpus.js data` checks every project in a data dir; the corpus is never committed (it's private data, and some `.env`s hold API keys).

### Terminal system

The project detail page embeds xterm.js terminals. Each terminal connects over WebSocket to the backend, which manages persistent terminal sessions per project.

**Frontend** (`frontend/src/loop-project-screen.js`): Opens an xterm.js terminal, connects to the WebSocket endpoint for the project, uses `FitAddon` + `ResizeObserver` to track size, and sends `{type:"input", data}` / `{type:"resize", cols, rows}` JSON messages. Receives raw PTY output as binary buffers. Messages that arrive before the session is attached (typically the first resize) are buffered and replayed.

**Backend** (`backend/src/terminal-session.js`): Two session implementations, selected by `config.terminalMode`:

- **`DirectSession`** (default) — spawns the command directly in a node-pty PTY. The process persists across WebSocket disconnects; multiple clients share the same PTY output stream.
- **`TerminalSession`** (tmux mode) — runs the command inside a named tmux session. Each WebSocket client gets its own grouped tmux session (isolated resize), allowing independent scrollback per client.

**What runs in the terminal**: the PTY runs the session script (see "k8s runtime" above), which attaches to the session's sandbox pod. The `agent` pod runs an agent CLI on the project's sandbox image. Which CLI is the project's own `agentCli`, else `config.agentCli` (see "Agent CLI" below); with the default `"claude"` it runs `claude --dangerously-skip-permissions --append-system-prompt …` in `/project` (the repo), with `/claudeconfig` and the agent CLIs (`/opt/loop`, read-only) mounted, and `CLAUDE_CONFIG_DIR=/claudeconfig`, `GIT_CONFIG_GLOBAL=/claudeconfig/gitconfig`, `IS_SANDBOX=1`, `COLORTERM=truecolor`, `TZ=<config.timezone>`, `LOOP_PROJECT_ID=<projectId>` and the API keys from the `loop-agent-env` Secret. The pod shares its process namespace, so the pause process is PID 1 and reaps orphans such as headless-Chrome helpers (the agent CLIs never reap them).

**Agent CLIs live on shared storage, not in the image** — `backend/src/agent-toolchain.js` + `backend/src/runtime/k8s/install-agents.sh` (not in `inner-container/`, whose every file goes into the base image's tag: a change to it would rebuild every project's sandbox image). The `claude-inner` image is just Ubuntu + git/nano/zip/tzdata + Node (for projects and Loop's helper scripts) and symlinks `/usr/local/bin/{claude,codex,copilot,agy}` → `/opt/loop/bin/`. Every agent and shell pod mounts `<state>/agents` read-only at `/opt/loop`. Keeping the CLIs out of the image means updating them never invalidates image layers, so per-project tool layers stacked on the base image stay cached.

- `install-agents.sh` runs in a one-off `loop-install-agents` pod with the directory mounted read-write (`runtime/k8s/agents.js`). It downloads Node (`NODE_MAJOR`, sha256-checked) into `versions/<id>/node`, `npm install -g --prefix versions/<id>/npm` Claude Code, Codex and Copilot at `@latest`, downloads Antigravity's binary (`versions/<id>/agy`; not on npm, so from the manifest its own installer uses, sha512-checked), writes wrappers in `versions/<id>/bin` that run each CLI on that bundled Node (or exec it directly when it ships a native binary — Claude Code does), runs `--version` on each, writes `versions.json`, then atomically swaps `current -> versions/<id>`, notes when (`current-since`), and deletes the installs older than `KEEP_FROM` (the oldest a running sandbox may use; without it, all but the one before) and any that never finished. A failed install removes its directory and leaves `current` alone; Antigravity's download alone failing doesn't fail it (its version is `null`, and its terminal says to update).
- Bundled Node: npm's bin links use `#!/usr/bin/env node`, so a project installing a different Node in its sandbox could otherwise break the agent. Keep `NODE_MAJOR` at or above every CLI's `engines.node` — npm silently installs the newest release whose engines the running Node satisfies rather than failing (this once pinned the sandbox at Claude Code 2.1.197; 2.1.198+ needs Node ≥22).
- `--allow-scripts=@anthropic-ai/claude-code` is load-bearing: Claude Code's postinstall replaces a placeholder `bin/claude.exe` with the platform's native binary, and newer npm skips unlisted install scripts.
- The CLIs' own updaters are off (`DISABLE_AUTOUPDATER`, `COPILOT_AUTO_UPDATE`, `AGY_CLI_DISABLE_AUTO_UPDATE`, Codex's `check_for_update_on_startup=false`); the mount is read-only and shared by every sandbox, so an update they offered would install somewhere the CLI isn't run from and be offered again at the next start.
- **Update agent CLIs** in the top-bar menu (`POST /api/sandbox/update-agents`) installs *first* and tears down sessions *after*: the frontend reconnects a terminal WebSocket the moment its session dies, so tearing down first would respawn sessions on the old install. `DirectSession.destroy()` signals SIGTERM (then SIGKILL); `destroySessions()` then deletes the pods.
- **They update by themselves** (`updateAgentsWhenDue()`): once the current install is `LOOP_AGENT_UPDATE_HOURS` old (default 24; `0`: never), the next use of Loop (`onUse` in `activity.js`: a click, a key, a change) installs the latest in the background, looking at most once an hour, and again 6 hours after a failure. On use and never on a timer, so an idle Loop isn't woken. Nothing is restarted: a sandbox keeps the install it started on (its pod's creation time against each install's `current-since`, with 5 minutes' margin for clocks: `oldestInUse()`) until it stops, and that install and every newer one are kept. While three are in use, there's no update, so there are never more than three on disk. `/activity` says `agents` while one is installing.
- On startup `ensureAgents()` installs the CLIs in the background if there are none, or if the install predates one of them; `getOrCreateSession` awaits it (`agentsReady(cli)`) when the current install doesn't have the session's CLI.
- `install.sh` rebuilds `claude-inner` only when `inner-container/` changes (its tag is a hash of the directory).

### Agent CLI — `backend/src/agent-cli.js`

The agent terminal runs **Claude Code**, **Codex**, **GitHub Copilot CLI** or **Google Antigravity CLI** (`AGENT_CLIS` in `data.js`; their names in the UI: `frontend/src/agents.js`). All live on the shared agent-CLI directory every sandbox mounts, so switching costs nothing but a session restart.

**A new user is asked first**: while `config.agentChosen` is false, `loop-app.js` shows `loop-welcome-screen.js` instead of the home and new-project screens. Any pick sets it. An instance that has projects but no `agentChosen` counts as asked. `PATCH /api/config { agentChosen: false }` asks again at the next page load and deletes nothing (for testing; the UI has no button for it).

**Then three pointers** (`loop-tip.js`) lead to a first running app: New project, Run (when a project first has a compose file and its agent isn't busy) and Dev's link (when dev is first running with an address to open). `config.tips` lists those still to show; using a control ends its tip and the earlier ones for good, in every project. An instance that had projects before `tips` was recorded gets none; `PATCH /api/config { tips: ["new", "run", "open"] }` brings them back.

**The choice is per project row**, which means per workstream — two workstreams of the same project can run different CLIs at once. `getAgentCli(id)` in `data.js` returns the row's own `agentCli` if it has one, else `config.agentCli`; a row only gets one when the user picks a CLI while that project is open. `sessionSpec()` resolves it at session start, so the CLI is baked into that container's argv for its lifetime.

- `POST /api/projects/:id/agent-cli { agentCli }` — the top-bar switch on a project page. Stamps `agentCli` on the row, makes it `config.agentCli` (the default for rows that never chose), and calls `destroyProjectSessions(id, 'agent')` so **only that** agent terminal restarts; every other sandbox keeps running the CLI it started with. The terminal reconnects on its own.
- `PATCH /api/config { agentCli }` — the same switch with no project in view (home / new-project screens). Changes the default only and restarts nothing, so a switch made elsewhere never yanks the CLI out from under a working agent.

Shell sessions are left alone either way; they run bash whatever the agent.

`agent-cli.js` owns everything that differs between them:

| | Claude Code | Codex | Copilot | Antigravity |
|---|---|---|---|---|
| command | `claude --dangerously-skip-permissions` | `codex -c check_for_update_on_startup=false --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust` | `copilot --allow-all`, with `COPILOT_ALLOW_ALL=true` (the flag approves tools, the variable trusts `/project`) | `agy --dangerously-skip-permissions`; `/project` in its `trustedWorkspaces` |
| config dir (logins persist there) | `CLAUDE_CONFIG_DIR=/claudeconfig` | `CODEX_HOME=/claudeconfig/codex` | `COPILOT_HOME=/claudeconfig/copilot` | always `~/.gemini`: linked to `/claudeconfig/gemini` |
| key instead of a login | `ANTHROPIC_API_KEY` | `OPENAI_API_KEY` | `COPILOT_GITHUB_TOKEN` | `GEMINI_API_KEY` (needs `modelProvider: "gemini"`, set or removed at each start) |
| sandbox instructions | `--append-system-prompt` | `AGENTS.md` | `instructions/loop.instructions.md` | `config/rules/loop.md` (24 KB at most) |
| project's `CLAUDE.md` | read | told to read it | read | told to read it |
| hooks | `settings.json` | `hooks.json` | `hooks/loop.json` | `config/hooks.json`, groups `loop-turns` and `loop-memory` |
| agent-start | `UserPromptSubmit` | `UserPromptSubmit` | `UserPromptSubmit` | `PreInvocation` (every model call; it has no prompt hook) |
| agent-done | `Stop` | `Stop` | `Stop` | `Stop` |
| memory note | `PostToolUse`, `PostToolUseFailure` | `PostToolUse` | `PostToolUse` | `PreInvocation` |
| resume | `--resume <id>` | `codex resume <id>` | `--resume=<id>` | `--conversation <id>` |

`AGENT_INSTRUCTIONS` is the single source for the sandbox rules (no nested containers, `${HOST_PORT}`, the share script). Claude Code gets them on its command line; `installAgentConfigs()` writes them as files for the others at backend startup, so editing them needs only a backend restart, not a sandbox rebuild. Files the user may have too are merged into or left alone; the instructions have files of their own (except Codex's `AGENTS.md`).

All but Claude Code start through `/claudeconfig/loop-start-agent.sh` (`START_AGENT_SCRIPT`): it prepares Antigravity's directory and settings, signs Codex in with a device code when it has neither a login (`codex login status`) nor `OPENAI_API_KEY` (its own "Sign in with ChatGPT" sends the browser to a callback on the sandbox's localhost, which the browser can't reach), and passes on what only this start should know (`LOOP_START_NOTE`: the previous sandbox ran out of memory) as a memory note, since their instruction files are shared by every sandbox. `LOOP_AGENT_CLI` tells the hook scripts whose input they get and whose format to answer in (`sandbox-client.js`).

**Adding a CLI**: `AGENT_CLIS`, `agents.js`, `AGENT_SPECS` and `writeAgentConfigs()` here, `writeHookConfigs()` in `agent-hooks.js`, `install-agents.sh`, the links in `inner-container/Dockerfile`, and its key in `install.sh`.

The `shell` session type runs `bash` in the same container. It also mounts `/claudeconfig` and sets `GIT_CONFIG_GLOBAL=/claudeconfig/gitconfig` so the git credential helper works there (see GitHub auth below).

Sessions are keyed by `projectId:type` and reused across reconnects while alive.

**KVM**: the device plugin in `loop-infra` advertises `/dev/kvm` as the node resource `loop.internal/kvm`. When the node has it, `capabilities().kvm` is set, every agent and shell pod requests it, and `agentInstructions()` adds a line saying KVM is available. Compose services don't get it automatically: a project's compose file has to ask for it with `devices: ["/dev/kvm:/dev/kvm"]`.

### Per-project sandbox images — `backend/src/sandbox-image.js` + `runtime/k8s/sandbox.js`

A repo extends its sandbox with **`.loop/sandbox.Dockerfile`**: a Dockerfile *fragment* (RUN/ENV/COPY…, no `FROM`) layered on `claude-inner`, built with `.loop/` as the context. It replaces agents keeping setup scripts and reinstalling tools every session. `AGENT_INSTRUCTIONS` tells both CLIs to put tools there.

- **Content-addressed**: the image is `<registry>/loop/<instance>/sandbox:<sha256(base image digest + every file under .loop/)[:16]>`. Identical `.loop/` → one shared image across workstreams/projects; an unchanged fragment costs a registry manifest check; an edit yields a new tag on the next session start (running sessions keep theirs until restarted — **Restart this sandbox**). Because the agent CLIs live on shared storage, updating them never invalidates these images.
- **The build runs in the terminal**: `sandbox-image.js` is runtime-neutral (content hash, generated Dockerfile; the runtime passes an image backend). When the tag is missing, the session script runs `buildctl build … push=true` before creating the pod, so its output streams into the agent/shell tab. `flock` on `/tmp/loop-sandbox/<hash>.Dockerfile.lock` makes the agent and shell tab (or two workstreams) share one build. A failed build — or a fragment containing `FROM`, which would drop the base image and the `/opt/loop` CLI links — falls back to `claude-inner` with a coloured warning, so the agent still starts and can fix it.
- The generated Dockerfile (`FROM claude-inner` + fragment) is written to `/tmp/loop-sandbox/`, outside the repo, so builds never dirty the working tree.
- **Slow steps**: BuildKit uses the kernel's overlayfs, which copies (and fsyncs) every file from an earlier layer that a step modifies. A `chmod -R`/`chown -R` over a toolchain installed by an earlier layer therefore copies all of it — minutes for a Rust toolchain. Touch only what needs it, e.g. `find DIR ! -perm -a+w -exec chmod a+w {} +`.
- **Layer library** — `backend/src/sandbox-layers.js`. A project lists layer ids in **`.loop/sandbox.json`** (`{ "use": [...] }`). The generated Dockerfile is `FROM claude-inner`, then those layers **sorted by id** (a fixed order, so projects sharing layers share BuildKit's cached prefix), then the repo's fragment. The tag hashes each layer's fragment instead of `sandbox.json` itself, so editing a library layer rebuilds every project using it on its next start. Built-in layers (C/C++, Python, Go, Rust, QEMU/OS dev, Blender) are defined in code; user layers are `/data/sandbox-layers/<id>.json`, and one whose id matches a built-in overrides it ("modified" — deleting it reverts). Library layers have no build context, so `layerFragmentError()` rejects `FROM`, `COPY` without `--from`, and `ADD` of anything but a URL. A layer a project lists but the library lacks is skipped with a warning in the terminal, not a failed build. **Promote** (`POST /api/projects/:id/sandbox/promote`) copies the repo's fragment into the library and, with `replace`, swaps the file for a `use` entry; the generated Dockerfile stays the same, so the rebuild is fully cached. `writeAgentIndex()` mirrors the library to `/claudeconfig/loop-sandbox-layers.json` (at startup and on every change), and `AGENT_INSTRUCTIONS` points the agents at it so they enable an existing layer instead of rewriting it.
- **UI**: **Sandbox tools…** in the top-bar menu (`loop-sandbox-dialog.js`) — on a project page, checkboxes for its layers, its own fragment with **Promote…**, warnings, and a **Restart this sandbox** prompt when `stale`; plus the library (view, edit, create, delete/revert). Each session records the image it started on (`session.sandboxImage`) for the `stale` check.
- **GC**: `pruneSandboxImages()` (startup, then daily) deletes registry tags of sandbox images no project's current `.loop/` resolves to. A running sandbox keeps working (its node has the image) but would rebuild on restart; the registry's GC frees the layers later.

### Sandbox API — `backend/src/sandbox-api.js` + `backend/src/sandbox-client.js`

Everything a sandbox tells Loop or asks of it goes over HTTP to Loop's own server under `/sandbox-api/v1`, so it works wherever the sandbox runs (another node, a sandboxed runtime such as gVisor, where Unix sockets on a shared volume don't connect across pods and inotify doesn't see other pods' writes):

| Endpoint | Body | Used by |
|---|---|---|
| `POST /events` | `{ event: "agent-start" \| "agent-done", session?, cli? }` (the conversation's id, and whose it is: only that CLI resumes it) | the agent hooks |
| `POST /files?name=&caption=` | the file, `application/octet-stream`, with `Content-Length` | `loop-api.js show <file>` |
| `POST /show` | `{ what: "logs" \| "metrics", kind, range, q, name, caption }` | `loop-api.js show logs`, `show metrics` |
| `POST /git-credential` | `{ host, owner }` → `{ username, password }` or `{}` | the git credential helper |
| `POST /workspace-changed` | `{ git: bool }` | the workspace watcher |
| `POST /summary` | `{ text }` (at most 4000 characters) → `{ applied }` | `loop-api.js summary` (see "The Summary view") |
| `POST /memory-kill` | `{ session, name, processes, bytes, used, limit }` | the memory guard (see "Running out of memory") |
| `POST /app-logs` | `{ kind: "dev"\|"release", q, range, before }` → the log history's answer, build lines included; `{ kind, q, build: true }` → the latest build's `{ kind, q, build: { n, running } \| null, lines }`, oldest first | `loop-api.js logs`, `logs --build` (see "Agent access to logs and metrics") |
| `POST /app-metrics` | `{ what: "resources"\|"app-metrics"\|"app-metric", range, name, type, kind }` | `loop-api.js metrics` |

- **Auth**: `Authorization: Bearer <projectId>.<hmac>`. The project every request acts for comes from the token, never from the body, so a sandbox can only act for its own project. Tokens are an HMAC of the project id under a key at `/data/.sandbox-api.key` (generated on first start; outside every sandbox's mounts), so they survive Loop restarts like the pods do. A session gets its token through its Secret (`LOOP_SANDBOX_TOKEN`), never inline in the pod spec, and the URL as `LOOP_API_URL` (`runtime.sandboxApiUrl()`: the `loop` Service in Loop's namespace, `k8s/instance/loop.yaml`).
- **Client**: `installSandboxClient()` writes `/claudeconfig/loop-api.js` (a dependency-free Node client: `event`, `show`, `logs`, `metrics`, `git-credential get`, `workspace-changed`) and `/claudeconfig/loop-watch.js` at startup, so changes need a Loop restart, not a sandbox rebuild. Hooks and the credential helper never fail when Loop is unreachable; `show` does (exit 1).
- **Workspace watcher**: `loop-watch.js` runs in the session's own container (started by `MAIN_SCRIPT` in `sessions.js`, restarted if it exits, output in `/tmp/loop-watch.log`), so its inotify sees the agent's writes under any runtime, gVisor included. One non-recursive watch per directory, skipping dependency/build directories and those a top-level `.gitignore` names plainly, plus git's state files; debounced to a report per ~0.5 s. It only says that something changed (`git: true` when only git state moved); `notifyWorkspaceChanged()` in `file-watcher.js` then runs the usual refresh (git status, file tree, stale flag). Loop's own chokidar watch of the repo still runs too unless `LOOP_WATCH_WORKSPACE=0`. If the sandbox image has no `node`, there's no watcher (and no reports).
- **No sockets on the shared mount**: nothing a sandbox can reach in `/claudeconfig` answers requests; everything goes through the token-checked API. (Older Loop versions used Unix sockets there; startup deletes the leftover socket files.) The only socket is the git credential broker's, in Loop's own `/tmp`, for Loop's own git.
- **Adding an event**: add it to `EVENTS` in `sandbox-api.js`, handle it in the `onEvent` callback in `server.js`, broadcast via the SSE helpers in `file-watcher.js`, and send it with `node /claudeconfig/loop-api.js event <name>`.

**Hooks** (`agent-hooks.js`): at startup Loop writes `/claudeconfig/loop-notify-done.sh` and `loop-notify-start.sh`, and adds them to each CLI's hooks (the table under "Agent CLI").

**Agent busy (title spinner)**: A second hook, `UserPromptSubmit` → `/claudeconfig/loop-notify-start.sh`, sends `agent-start`; `setAgentBusy()` in `file-watcher.js` tracks the busy flag and pushes an `agent-busy` SSE event (`{ busy }`, also sent in the `/events` snapshot), and the project screen shows a braille spinner in the tab title while it is set. `agent-done`, the agent session ending, and a sandbox restart clear it. Interrupting with Esc fires no hook, so agent PTY output is the backstop: 15s of silence while busy clears the flag (a working Claude Code redraws its spinner constantly).

**SSE propagation**: `broadcastAgentDone(projectId)` in `file-watcher.js` sends an `agent-done` SSE event to all connected frontend clients for that project. The frontend listens in `_connectSse()` in `loop-project-screen.js`.

### Showing things — `backend/src/shared-files.js`

The agent can open things for the user beside its terminal: a file (a screenshot to preview, a deliverable to download) or a view, the Logs or Metrics page with filters set. All of it is `node /claudeconfig/loop-api.js show …` (`AGENT_INSTRUCTIONS` in `agent-cli.js` tells it so):

1. `show <file-or-directory> [caption]` uploads it over the sandbox API (`POST /files`). A **directory** is archived first — `zip -qry` (installed in `inner-container/Dockerfile`), falling back to `tar.gz` in a sandbox image built before that — so an agent can hand over e.g. a whole `dist/`. `storeSharedFile()` writes it to `/claudeconfig/shared-files/<projectId>/<timestamp>[.<ext>]` (ext sanitized to alphanumerics; the original name is kept for display), refusing anything larger than the declared length. `recordSharedFile()` stamps `kind` (`image`, `audio` or `video` by extension, else `file`; `listSharedFiles()` works it out again, so older entries get new kinds), size and `createdAt` into that directory's `index.json` (newest first, capped at 50 files and 2 GiB — the oldest are deleted, the newest is always kept).
2. `show logs [--release] [--since R] [--grep TEXT]` and `show metrics [name] [--dev] [--range R]` (`POST /show`) record only the filters (`recordShownView()`, at most 20, in the same index).
3. `broadcastSharedFile()` pushes a `shared-file` SSE event. If nothing is open beside the agent, the project page opens it there. Otherwise it never replaces what the user is looking at: it gets a marked tab and a bar, "The agent opened … / Show it / Not now". On a phone nothing opens by itself; the bar is above the terminal. Everything shown stays in the **Shown** menu until removed.

A view's filters are the agent's until the user changes one or picks **Back to my filters**; only the user's own choices are remembered. `installShareTool()` still writes `/claudeconfig/loop-share.sh`, which runs `show`, for agents told about it earlier.

Images, audio and video are served inline with their type (and Range requests, so they seek); anything else is only ever served as `Content-Disposition: attachment` with `application/octet-stream`, plus `Content-Security-Policy: sandbox` and `nosniff` on everything, so a shared `.html` (or `.svg`) can never execute on Loop's origin.

The script is written to `/claudeconfig` rather than baked into `inner-container/Dockerfile` so changes to it need only a backend restart, not a sandbox rebuild. Changing the *system prompt* wording still needs the agent session to respawn (**Restart sandbox**), since it is part of the pod's command. The store used to live at `/claudeconfig/shared-images`; `installShareTool()` renames it on first start.

Because the store is keyed by the opaque project id, workstreams get their own file list for free. `teardownProject()` calls `clearSharedFiles(id)` so deleting a project or workstream drops its files.

### Giving the agent files — `backend/src/uploads.js`

The other direction: the user hands the agent files without adding them to the project. Dropping files or folders on the agent's terminal, pasting a file there (a screenshot), or the paperclip in the phone's message bar uploads them (`POST /api/projects/:id/attachments`, one request per file, streamed) as one batch to `/claudeconfig/uploads/<projectId>/<batch>/`, which every sandbox of the project sees at that path, and then types `(uploaded file: <path>) ` (or `uploaded folder`, one per thing dropped) at the terminal's cursor, unsent, or into the phone's message. The shell's terminal takes them too, as bare paths.

- **Names** are made safe to type (`safeRelPath()`): letters, digits and `._+-` stay, anything else becomes `_`, and no segment can be `..`, so paths never need quoting and can't leave the batch.
- **Kept** per project: the 50 newest batches within 2 GiB (the newest always), none older than 30 days, pruned when a batch starts; `teardownProject()` calls `clearUploads(id)`. A request longer or shorter than its `Content-Length` leaves nothing; cancelling (the browser aborts, then `DELETE`s the batch) removes what was already sent.
- **Paste**: the terminal container catches `paste` in the capture phase, before xterm. Files are uploaded unless the clipboard also has text other than their names: a spreadsheet's cells come with a picture of them and should paste as text, while a file copied in Finder comes with just its name.
- **UI** (`_attachFiles()` in `loop-project-screen.js`): an overlay over the terminal while files are dragged over it, and a card with progress and **Cancel** once an upload takes more than 300 ms, or with the error. One at a time; refused until that terminal's sandbox is ready.

### GitHub authentication — `backend/src/git-auth.js` + `backend/src/git-credential-broker.js`

Three modes, chosen automatically:

- **GitHub App mode** ("VybLoop") — active when `GITHUB_APP_ID` is set and the private key is readable (`GITHUB_APP_PRIVATE_KEY_PATH`; the pem lives at the instance root, git-ignored, and install.sh stores it as the `loop-github-app` Secret, mounted read-only at `/secrets/github-app.pem`). `git-auth.js` signs an RS256 JWT (built-in `crypto`, no dep), lists installations, and mints short-lived **installation access tokens** (cached, refreshed when <5 min remain). Users grant repo access by *installing the app on GitHub*, not by pasting a token.
- **Broker mode** — active when `LOOP_GITHUB_BROKER_URL` is set (`github-broker.js`; takes precedence over a local App). Loop holds no App key: a separate service that owns the App answers `GET <url>/installations` (`{ installUrl, connectUrl?, installations: [{ id, account, type, manageUrl, canCreateRepos, removable?, note? }] }`; `connectUrl`, if given, is where a user links or re-links their own GitHub account, behind **Connect GitHub** in Settings; `manageUrl` may be null; `note`, a short line on what this Loop can use there, shown under the account; `removable`, that Settings offers **Remove**, which sends `DELETE <url>/installations/<id>`: 204 when this Loop no longer uses it, 404 when it wasn't this Loop's; it stays installed on GitHub, and cached tokens are dropped) and `POST <url>/token` with `{ "owner": "<login>" }` (`{ token, expiresAt }`, or 404 when it has no installation for that account), and `POST <url>/repos` with `{ name, private, owner }` (`{ url, htmlUrl }`, or an error status with `{ error }` shown to the user; Loop sends repo creation there for any owner the installations list marks `canCreateRepos`, which may include a personal account), and decides which installations this Loop may use. Each call carries `Authorization: Bearer <LOOP_GITHUB_BROKER_TOKEN_FILE's contents>` if that file is set, read again every call (a projected service-account token rotates in place). Tokens are cached per owner until 5 min before they expire. The UI shows it as App mode, with the broker's `installUrl` and `connectUrl`.
- **PAT mode** (fallback) — when no App or broker is configured, uses `GITHUB_TOKEN` (env) or the value set in the Settings dialog (persisted as `config.githubPat`).

**Credential delivery**: Because installation tokens expire (~1h), nothing is baked into the clone URL (the old PAT behaviour via `injectGithubToken` is gone — clones use clean URLs). Instead a **git credential helper** mints a fresh credential per git op. `git-credential-broker.js` writes the helper script `loop-git-credential.js` and a shared `gitconfig` (`credential.helper` + `credential.useHttpPath=true`) into `/claudeconfig`. In a sandbox the helper asks the sandbox API (`POST /git-credential`); Loop's own git asks the broker on `/tmp/loop-git-credential.sock`, inside Loop's container where no sandbox can reach it. Both the backend process and the sandboxes set `GIT_CONFIG_GLOBAL=/claudeconfig/gitconfig`, so backend pushes/fetches and in-container agent git all authenticate identically. The same `gitconfig` also sets `core.editor=nano` (nano is installed in `inner-container/Dockerfile`, and the sessions export `EDITOR`/`VISUAL` too), so interactive git in the shell tab — `git commit` with no `-m`, `rebase -i` — opens an editor instead of failing. The helper derives the repo owner from the request path and asks the broker, which returns `getCredentialForOwner(owner)`.

**UI**: the top bar's account menu (the avatar, `loop-top-bar.js`) has one GitHub line (the accounts, or "Not connected") that opens **Settings…** (`loop-settings-dialog.js`) at its GitHub section: in App/broker mode a row per account (personal or organization) with its `note`, **Manage access ↗** (its `manageUrl`, when there is one) and **Remove** (when the broker marks it `removable`; asks first), and one button, **Connect GitHub** when there are none (`connectUrl`, else `installUrl`) or **Add account or organization** (`installUrl`); outside App mode the PAT. Links that come back to Loop (a broker's) open in the same tab, GitHub's own in a new one. The dialog also holds the Git identity, terminal mode, timezone and the port range (when host ports are on). The new-project screen (`loop-new-project-screen.js`) has two tabs: **New project** (name, template, and the repository: **New on GitHub** as owner / name with visibility, owners limited to those that can create, or **No remote**) and **Existing repository** (**GitHub**: an account, a search box and its repositories newest push first, with the account's **Adjust GitHub access ↗** under the list; or **Git URL**; branch and setup command under **More options**). Without GitHub those choices are disabled and link to Settings (`loop-top-bar`'s `openSettings('github')`). The ☰ menu, on the home and new-project screens, keeps what applies to every project (default agent CLI, agent updates, restarting all sandboxes, sandbox tools, volumes); a project's own are on its Setup page.

**Endpoints**: `GET /api/config/github` (status: mode, installations, install URL, PAT state), `POST /api/config/github/pat` (set PAT) and `DELETE /api/config/github/installations/:id` (broker mode: stop using one; answers the new status). `GET /api/github/repos?owner=` lists the repositories this Loop can clone in an account (App/broker: that installation's, via `GET /installation/repositories` with its token; PAT: `/user/repos`, narrowed to the owner if given), newest push first, for **Existing repository**. `GET /api/github/status` + `POST /api/github/repos` back the new-project "create a repo" flow (org repos via an installation with Administration access in App mode; `/user/repos` in PAT mode).

### Project run/stop (compose)

When a project's repo contains a `docker-compose.yml` (or `compose.yml`), the UI shows a **Run** button in the sidebar. Clicking it calls `POST /api/projects/:id/run`.

**Backend** (`backend/src/server.js`): The endpoint responds immediately with the new status, then works in the background through the runtime: **Start** is `runtime.stackUp()` (build, then create the stack pod; see "k8s runtime") → `running`; **Stop** is `runtime.stackDown()` (delete the pod) → `idle`. If the background work fails, status is set to `error` and a `status` SSE event is pushed to connected clients via `broadcastStatus` (`backend/src/file-watcher.js`). On server startup, `restoreComposeStates()` marks projects whose stack pod is still running as `running`.

**Frontend** (`frontend/src/loop-project-screen.js`): Dev's controls (its state, which opens the app when it's up and otherwise dev's logs; Run, Restart, Stop) and the release's state are in the top bar (`_renderEnvs()`; on a phone, in the Project tab), and only rendered when `project.hasCompose` is true. The `status` SSE event (in addition to the fetch response) keeps `_running` in sync if the stack fails after the optimistic update.

### Host ports — `HOST_PORT`

New compose files publish through `${HOST_PORT}` (e.g. `- "${HOST_PORT}:8080"`); Loop assigns the value and puts it in the environment the compose file is interpreted with (`composeEnv(id)`). The template CLAUDE.md files (`backend/src/templates.js`, shared footer) and the agent's `--append-system-prompt` both instruct the agents to write compose files this way. Existing fixed mappings keep working (they become hostPorts too), but they can clash with other projects.

Allocation lives in `backend/src/data.js`:

- **Default workstream** (a plain project row) — a stable port persisted as `project.port`, allocated from the **bottom** of `config.portRange` via `allocatePort()` (cursor `config.nextPort`, skipping ports already assigned). Assigned at `createProject`, and lazily by `getHostPort()` for rows predating the field or created before the port mattered. Changing `portRange` does **not** move ports already assigned.
- **Named workstream** — a dynamic port taken from the **top** of the range, held in the in-memory `workstreamPorts` map (deliberately *not* persisted; it only has to stay stable while the workstream is running, and it is re-derived after a backend restart). Cleared when the workstream is deleted or `portRange` changes.

Allocation only avoids ports Loop itself knows about; it does not probe the host, so keep `portRange` clear of other listeners and of other instances' ranges. A stack pod whose hostPort is taken stays `Pending`.

**Host networking**: a `network_mode: host` service (only in projects that opted in) has no port mapping. Loop's pod is host-networked too, so `stackPorts()` TCP-probes `127.0.0.1:${HOST_PORT}`; the service must listen on `HOST_PORT` itself (passed in via `environment:`).

### Runtime settings

Off or defaulted for a normal install; set in Loop's environment (`k8s/instance/loop.yaml`, or `.env` through the `loop-env` Secret):

| Variable | Default | Effect |
|---|---|---|
| `LOOP_WATCH_WORKSPACE` | `1` | `0`: Loop doesn't watch repos itself and relies on the sandboxes' workspace reports. For setups where Loop can't see the sandboxes' writes (e.g. Loop and sandboxes under gVisor). |
| `LOOP_SANDBOX_API_URL` | the `loop` Service | Base URL sandboxes use to reach the sandbox API. |
| `LOOP_SANDBOX_API_KEY` | — | Token signing key (base64), instead of the generated key file. |
| `LOOP_SANDBOX_API_KEY_PATH` | `/data/.sandbox-api.key` | Where the generated key is kept. |
| `LOOP_INSTANCE` | `loop` | This instance's name: everything it creates is named and labelled with it (`loop.instance`), and its registry repositories are under `loop/<instance>/`. Several instances can share a cluster. |
| `LOOP_NAMESPACE` | `loop-<instance>` | Loop's own namespace (where the `loop` Service is). |
| `LOOP_WORK_NAMESPACE` | `loop-<instance>-work` | Where the pods Loop creates go (sandboxes, stacks, releases, BuildKit). The same as `LOOP_NAMESPACE` with a storage claim (see "Storage on a claim"). |
| `LOOP_USERNS` | `1` | `0`: pods Loop creates share the node's user namespace (no `hostUsers: false`). For runtimes that can't start pods in a user namespace of their own (gVisor can't: its gofer can't join it); such a runtime has to keep container root off the node itself. |
| `LOOP_HOST_PORTS` | `1` | `0`: published ports aren't bound on the node; apps are reached through their stack's Service (something else routes to it). |
| `LOOP_APP_URL_TEMPLATE` | — | Each published dev-stack port's URL, instead of `http://<Loop's host>:<host port>`: `{project}`, `{kind}` (`dev`), `{port}` (container port); without `{port}` only the first published port gets one (`app-urls.js`). |
| `LOOP_RELEASE_URL_TEMPLATE` | — | The same for releases (`{kind}` = `release`). |
| `LOOP_AGENTS` | all | The agent CLIs this Loop offers, comma-separated (`claude,codex,copilot,antigravity`). The others aren't shown or accepted; a project that had picked one runs the default. They're still installed with the rest. An unknown name stops Loop at start. |
| `LOOP_AGENT_INSTRUCTIONS` | — | More instructions for the coding agents, one per line, after Loop's own (`agent-cli.js`): e.g. what apps must do where this deployment serves them. Claude Code gets them in its appended system prompt, the others in their instruction files; a running agent sees a change when its sandbox next starts. |
| `LOOP_REGISTRY` | `127.0.0.1:5005` | Registry (`host[/path]`) for sandbox and stack images; Loop's repositories are `<LOOP_REGISTRY>/loop/<instance>/…`. Loopback hosts are spoken to over plain HTTP, any other over HTTPS. |
| `LOOP_REGISTRY_HTTP` | — | `1`: plain HTTP for `LOOP_REGISTRY`'s host as well (BuildKit's own config must agree). |
| `DOCKER_CONFIG` | `~/.docker` | Directory with the `config.json` holding registry credentials (`auths`, as `docker login` writes it, e.g. a mounted `kubernetes.io/dockerconfigjson` Secret with its key as `config.json`). Loop's registry calls answer Basic and Bearer (token) challenges with it, and `buildctl` reads the same file for pushes and base-image pulls. Credentials scoped to Loop's own repositories are enough (pull, push, delete, list tags): Loop never needs the registry's catalog. |
| `LOOP_RUNTIME_CLASS` | — | RuntimeClass for every pod Loop creates (sessions, stacks, releases, the agent installer, BuildKit), e.g. a sandboxed runtime. A pod that uses a GPU gets the GPU runtime instead. |
| `LOOP_POD_RESOURCES` | — | Default CPU and memory requests and limits per kind of pod, as JSON keyed by `agent`, `shell`, `dev`, `release`, `buildkit`, each in a container's `resources` shape (e.g. `{"agent":{"requests":{"cpu":"100m","memory":"256Mi"},"limits":{"cpu":"2","memory":"4Gi"}}}`). Values are per pod: in a stack or release the containers that don't set a value through `deploy.resources` share it evenly. Unset: the namespace's LimitRange decides. A namespace ResourceQuota that refuses a pod is reported plainly: in the session's terminal, and in a stack's or release's log (`resources.js`). |
| `LOOP_IMAGE_PULL_SECRET` | — | Name of a docker-registry Secret in the pods' namespace, set as `imagePullSecrets` on every pod Loop creates (sessions, stacks, releases, the agent installer). |
| `LOOP_BASE_IMAGE` | `<registry>/claude-inner:latest` | The sandbox base image, when it comes from somewhere other than this instance's repositories. |
| `LOOP_HOST_ACCESS` | `1` | `0`: nothing on the node is Loop's to use. Loop doesn't read nodes (no node RBAC needed), KVM and GPUs are off whatever `LOOP_GPU_COUNT` says, and `network_mode: host`, `/dev/kvm` and GPU reservations fail as "not available on this Loop" (the host-networking opt-in is refused and hidden). Loop's own pod then needn't be on the host network either; that's the deployment's choice. |
| `LOOP_BUILDKIT_ADDR` | `unix:///run/buildkit/buildkitd.sock` | The BuildKit daemon builds go to (install.sh: the shared one in `loop-infra`). |
| `LOOP_BUILDKIT` | — | `pod`: Loop runs its own BuildKit on demand instead (see "BuildKit on demand"). |
| `LOOP_BUILDKIT_IDLE_MINUTES` | `10` | With `LOOP_BUILDKIT=pod`: delete the BuildKit pod after this long without a build. |
| `LOOP_BUILDKIT_CACHE` | `10GB` | With `LOOP_BUILDKIT=pod`: the cache size BuildKit's GC keeps. |
| `LOOP_BUILDKIT_MEMORY` | — | With `LOOP_BUILDKIT=pod`: the pod's memory limit (e.g. `4Gi`); a build that needs more fails out of memory. |
| `LOOP_BUILDKIT_UNCONFINED` | — | With `LOOP_BUILDKIT=pod`: `1` runs it with seccomp and AppArmor unconfined, which rootless BuildKit needs under runc (not under gVisor). Loop's own admission policy (install.sh) forbids it. |
| `LOOP_BUILDKIT_IMAGE` | `moby/buildkit:v0.35.2-rootless` | With `LOOP_BUILDKIT=pod`: the image it runs. |
| `LOOP_AUTH_ISSUER` | — | Turns on the login check (see "Login check"): requests need a JWT from this issuer. |
| `LOOP_AUTH_AUDIENCE` | — | The `aud` the tokens must carry (required with the issuer). |
| `LOOP_AUTH_JWKS_URL` / `LOOP_AUTH_PUBLIC_KEY` / `LOOP_AUTH_PUBLIC_KEY_PATH` | — | The issuer's keys: a JWK set URL, or one PEM public key. |
| `LOOP_AUTH_SUBJECTS` | — | Only these `sub`s (comma-separated) may use this Loop. |
| `LOOP_AUTH_HEADER` | `authorization` | Header holding the token (`Bearer` in `Authorization`, bare in any other). |
| `LOOP_ALLOWED_ORIGINS` | the request's host | With the login check: origins allowed to open WebSockets and send non-GET requests. |
| `LOOP_AUTH_SIGNOUT_URL` | — | Where the account menu's **Sign out** goes (an http(s) URL or a path on Loop's host); no item without it. |
| `LOOP_AUTH_ACCOUNT_URL` | — | Where the account menu's **Account** goes (same form); no item without it. |
| `LOOP_STORAGE_CLAIM` | — | Keep data and state on this PersistentVolumeClaim instead of host directories (see "Storage on a claim"). |
| `LOOP_GITHUB_BROKER_URL` | — | Get GitHub App installations and tokens from this service instead of a local App key (see "GitHub authentication"). |
| `LOOP_GITHUB_BROKER_TOKEN_FILE` | — | With the broker: a file whose contents are sent as a bearer token on every call, read each time. |
| `LOOP_DOMAINS_URL` | — | Custom domains for releases from this service (see "Releases"). |
| `LOOP_DOMAINS_TOKEN_FILE` | — | With the domains service: a file whose contents are sent as a bearer token on every call, read each time. |
| `LOOP_METRICS_PORT` | — | Serve Loop's own metrics (starts, builds, shortages) at `/metrics` on this port (see "Loop's own metrics"), and whether it's a good moment to restart at `/activity` (see "A quiet moment to upgrade"). Not related to `LOOP_METRICS_URL`. |
| `LOOP_METRICS_URL` | — | A Prometheus-compatible query API with Loop's usage series, for the Metrics page (see "Resource history"). |
| `LOOP_METRICS_TOKEN_FILE` | — | With the metrics API: a file whose contents are sent as a bearer token on every call, read each time. |
| `LOOP_LOGS_URL` | — | A log history service holding the apps' past output, so the Logs page goes back in time (see "Log history"). |
| `LOOP_LOGS_TOKEN_FILE` | — | With the log history service: a file whose contents are sent as a bearer token on every call, read each time. |
| `LOOP_AGENT_UPDATE_HOURS` | `24` | Install the latest agent CLIs in the background once the current install is this many hours old, at the next use of Loop (see "Agent CLIs live on shared storage"); `0`: only when the user asks. |
| `LOOP_SANDBOX_IDLE_MINUTES` | `0` (off) | Stop a project's sandboxes after this many idle minutes (see "Idle reaping"). |
| `LOOP_STACK_SLEEP` | — | `1`: dev stacks can be put to sleep and woken through the API (see "Sleeping dev stacks"), and the Setup page offers **Keep running**. Loop never decides to sleep one by itself. |
| `LOOP_SANDBOX_ATTACHED_IDLE_MINUTES` | `0` (off) | The same with a page open on them: nothing printed and no sandbox API call for this long (see "Idle reaping"). Meant to be longer than the other. |

Settings in `.env` reach Loop through the `loop-env` Secret, which `install.sh` writes (not `dev.sh`).

### Releases — `backend/src/releases.js`, `runtime/k8s/releases.js`, `loop-release-page.js`

A release is a project's compose stack built from a **commit** and run apart from Run/Stop: the single-replica Deployment `release-<id>` (Recreate, so one pod at a time; its pod comes back after a node drain or loss, which a bare Pod wouldn't; label `loop.stack=release`; dev stack pods have `loop.stack=dev`, so neither Service selects the other's pod), with its own HOST_PORT (`releasePort` on the project row, from the same range), its own named volumes (`<state>/release-volumes/<id>/`, not listed in the Volumes dialog) and its own Service (`loop.published=release`). Run/Stop, the agent and idle reaping never touch it; it survives Loop restarts. Workstreams don't deploy (merge first). Fixed host ports in the compose file (`9880:8080`) collide between the dev stack and the release, so only one of them can run; `${HOST_PORT}` doesn't.

- **Deploy** (`POST /api/projects/:id/release/deploy`, `{ from: n }` to redeploy release n's commit: rollback, or Start after a Stop) records release n, then in the background exports the commit with `git archive` into `/data/<id>/release/<n>` (a plain export with no `.git`: a worktree would point the dev repo at paths the sandbox can't see; builds can't read git metadata, and submodules aren't included), writes the release env as its `.env`, and calls `runtime.releaseUp()`, which reuses the stack code (`runStackPod` in `stacks.js`): build, then replace the pod (the old release keeps serving during the build), publish, wait. The commit is the repo's HEAD; uncommitted work is never deployed (the Release page says so). The newest few release directories are kept for rollback.
- **Restart policy**: a release is meant to keep running, so a service with no `restart` key restarts like `restart: always` (crashes back off as CrashLoopBackOff, reported as `crashing`); services that say `"no"` or `on-failure` keep that, and a release where every service does is refused (a Deployment replaces a pod whose containers have all stopped at once, with no backoff). Dev stacks keep compose's default (`no`).
- **Which release is live** comes from the pod's `loop.release` annotation (`releaseState()`), never from the records, which only say `deploying` / `deployed` / `failed`; a deploy cut short by a Loop restart is marked failed at startup.
- **Release env**: `/data/<id>/release.env` (outside the repo and every sandbox mount), seeded from the dev repo's `.env` on first read, edited on the Release page, applied on the next deploy.
- **Access** (`GET /api/projects/:id/access`, `PUT …/access/:kind` with `{ public, allowed: [emails] }`, kinds `dev` and `release`): private by default. Loop only records it, as annotations on the app's Service (`loop.app/access`, `loop.app/allowed`), updated at once on a running app; whatever routes hostnames to the Services enforces it. An app reached on a host port isn't protected by it.
- **Custom domains** (`app-domains.js`, with `LOOP_DOMAINS_URL`): Loop doesn't verify, route or get certificates for domains; a separate service does, and whatever routes hostnames to the Services serves them. The service answers `GET <url>` (`{ manageUrl, limit, domains: [{ name, status, release, problem }] }`, `status` one of `pending`, `active`, `failing`, `suspended`, `release` a project id or null, `problem` a sentence for the user or null, `under` the wildcard a hostname is under, `manageUrl` optionally where that domain's DNS is set up; a name `*.<base>` is a wildcard, which serves nothing itself: any name under it can be attached with a PUT, which creates it, and detaching removes it) and `PUT <url>/<name>` with `{ release: <project id> | null }` (the domain, or a 4xx `{ error }` shown as is), with `LOOP_DOMAINS_TOKEN_FILE` as bearer as for the GitHub broker. The list is cached 30 s; the Release page asks afresh when it opens. A project's domains are in its release summary (`domains`), and its first `active` or `failing` one becomes the first port's URL, so the top bar and the Release page link there. Endpoints: `GET /api/domains` (`{ enabled: false }` without a service; `?fresh=1` skips the cache) and `PUT /api/domains/:name` (`{ release }`; notifies both projects' release summaries). Adding domains and their DNS happen at `manageUrl`. Deleting a project detaches its domains (`detachProject`, in `teardownProject`).
- **UI**: the top bar shows the release's state, which opens the **Release** page: what's live and its link, Stop/Start and Deploy above four tabs: **Deploys** (history, each with its build log (`build-logs.js`) and rollback), **Domains** (the release's hostnames in a table (routed via, status with **Verify ↗** while not verified, Remove) and one **Add a hostname** field that says as you type what the name would be (`domain-hostname.js`: covered by a verified domain, not verified yet, another release's → **Move here**, too deep, not one of your domains)), **Environment** and **Access** (who can open the release and dev, and whether the agent asks before reading the release's logs). SSE `release` events carry the summary (`GET /api/projects/:id/release`).

### Resource history — `backend/src/resource-history.js`, `loop-metrics-view.js`

With `LOOP_METRICS_URL` set, projects with a compose file have a **Metrics** page, for dev or the release over the last 1 hour, 6 hours, 24 hours or 7 days. **App metrics** charts what the app reports itself; **Resources** its CPU, memory, network in and out, and its containers' restarts per step (with out-of-memory kills). All charts share one time cursor, and mark when releases went live. The page leaves out the agent's and shell's usage; the API has it. Loop collects and stores nothing for it: it asks a Prometheus-compatible API (`GET <url>/api/v1/query_range`, with `LOOP_METRICS_TOKEN_FILE` as bearer as for the GitHub broker) for averages over each step of the range (`avg_over_time`; steps of 1 min, 5 min, 10 min and 1 h) of these gauges:

| Series | Unit |
|---|---|
| `loop_cpu_usage_cores` | cores in use |
| `loop_memory_usage_bytes` | bytes in use |
| `loop_network_receive_bytes_per_second` | network in |
| `loop_network_transmit_bytes_per_second` | network out |
| `loop_container_restarts` | container restarts since the previous sample (an event count, not a counter: Loop sums it per step) |
| `loop_oom_kills` | of those, containers killed for running out of memory |

each with `project` (the pod's `loop.project` label: the project id, workstreams included) and `kind` (`agent`, `shell`, `dev`, `release`, from `loop.kind`, `loop.session` and `loop.stack`). Whatever answers the API produces them, e.g. Prometheus recording rules over cAdvisor's container metrics joined with those pod labels; other kinds are ignored. Times with no sample are gaps in the charts, not zeros, and the page says when the history starts. `GET /api/projects/:id/resources` returns `{ enabled, range, step, from, points, since, kinds: [{ kind, cpu, mem, rx, tx, restarts, ooms }], net: { rx, tx } }` (times in ms, one value per step, `null` where there's none; `net` sums the kinds); the page refreshes it every minute while open.

**App metrics** are the apps' own: anything else the API holds for the project with `loop_project` (the project id) and `loop_kind` (`dev` or `release`), e.g. scraped from stack pods that carry the scrape annotations above. These two are prefixed, unlike the usage series' `project` and `kind`, so an app's own `project` or `kind` label keeps its name; `job` and `instance` (the scraper's) are left out of the series shown. Names starting with `loop_` or `scrape_`, and `up`, aren't listed. Names are typed by suffix: `_bucket` makes a histogram (shown as 50th, 95th and 99th percentiles; its `_sum`/`_count` aren't listed), `_total`/`_count`/`_sum` a counter (shown per second), anything else a gauge (averaged per step); `_seconds` and `_bytes` set the unit. One kind at a time; the five largest series by average, the rest summed as Other. The scraper's own per-target series, where present (`up`, `scrape_series_current`, `scrape_series_limit`, `scrape_series_limit_samples_dropped`, `scrape_samples_scraped`, `scrape_samples_limit`, all with `loop_project` and `loop_kind`), become a status line: collecting, failing, or over a limit. With nothing collected the section shows the compose labels to add.

### Logs — `backend/src/log-manager.js`, `build-logs.js`, `log-history.js`, `loop-logs-view.js`

The **Logs** page shows dev's output or the release's: **Live**, or, with `LOOP_LOGS_URL` set, the last 1 hour to 7 days; by source (Build and each compose service); with a case-insensitive text search; newest at the bottom. Lines can be selected, then copied or sent to the agent's prompt (pasted, never submitted; labelled as data).

- **Builds** are kept by Loop: each Run/Restart's and each deploy's output in `/data/<id>/build-logs` (the newest 20 and 50, at most 1 MB each), and each build of the project's tools (its sandbox image; the newest 10, copied from the session's PTY script by `followStart()`), which the Logs page shows as **Tools** (`GET /api/projects/:id/tools-log`, the latest), also for a project with no compose file. All of it is outside the repo and every sandbox mount. `log-merge.js` puts them among the history's lines, for the page and the agent alike.
- **Live** is the dev stack's SSE stream (`log-manager.js`), or the release's recent output, polled.
- **History**: Loop collects and stores no app output. Something that reads the stack and release pods' container logs keeps it, and answers `GET <url>/search?project=&kind=&q=&service=&start=&end=&limit=` (times in ms; `kind` absent means both; `service` repeats, absent means all) with `{ lines: [{ time, msg, kind, service }], more }` newest first, optionally with `notice` (a sentence the page shows, e.g. that lines were dropped), `off: true` (it keeps nothing for this Loop) and `manageUrl` (an http(s) link where that's changed). Optionally it also answers `GET <url>/counts` (the same filters, plus `step` in ms) with `{ counts, matches? }`, lines per step, for the chart above the lines; a 404 means no chart. `LOOP_LOGS_TOKEN_FILE` is sent as bearer, as for the GitHub broker. A 400 or 429 answer's `error` is shown as is; anything else is "not available right now".

### The Summary view — `docs/summary-view.md`

The Work page's sidebar has two views, **Summary** (the default) and **Files & Git** (changes, files, search), switched at its top and remembered per browser (`loop.sidebarMode`). Summary shows no files: the state of the work (unsaved changes, all saved, or a merge conflict), the **Description**, **Save** (`commit { all: true }`; it doesn't push) and **Undo changes**, and the saved versions (commits) with **Go back** and **Sync**.

The Description is one text per project row (`changeSummary: { text, edited, at }`), shared by both views (it's Files & Git's commit message). The agent writes it at the end of each turn that leaves uncommitted work (`loop-api.js summary`, text on stdin; `AGENT_INSTRUCTIONS` says so), until the user edits it (`edited`). Any commit clears it, partial ones and the terminal's included, as do Undo and a clean working tree (the file watcher). SSE `summary` events carry it, also in the `/events` snapshot.

**Sync merges** (`git merge --no-edit @{u}`, with the Git identity Loop commits with), and leaves a conflict in progress: change entries carry `conflict: true` for unmerged files, Sync answers 409 `{ conflict: true }`, the Summary view says so and offers to ask the agent, and Sync refuses while a merge is in progress.

### Project pages — `loop-project-screen.js`, `project-views.js`

A project has a rail of pages (a bottom bar on a phone), kept in the URL as `?view=`: **Work** (files, changes and the agent), **Logs** and **Metrics** (with a compose file; Metrics also needs `LOOP_METRICS_URL`), **Release** (not on workstreams) and **Setup** (`loop-setup-page.js`: agent CLI, sandbox tools, volumes).

- Logs and Metrics are one component each in two sizes: a tab in the pane beside the agent on Work, or a full page with the agent docked at its right (it can be hidden). Dev or release and the time span are shared between them and remembered (`savedChoice()`).
- The agent's column (`.main-area`) is never moved or removed in the DOM, since its terminals would start over; pages place or hide it with CSS `order` and `display`.
- Dialogs are for confirmations, prompts and account-wide settings. Something about one project belongs on one of its pages.

### Agent access to logs and metrics — `backend/src/agent-access.js`, `loop-agent-access.js`

With `LOOP_LOGS_URL` and/or `LOOP_METRICS_URL` set, the agents can read the apps' history themselves, so "looks like I hit an error" needs no copying: `node /claudeconfig/loop-api.js logs [--release] [--since 1h|6h|24h|7d] [--grep TEXT] [--before MS]` and `metrics [--range R]` (resources per kind, restarts and OOM kills), `metrics --list [--dev]` and `metrics <name> [--dev]` (the apps' own metrics), over the sandbox API (`/app-logs`, `/app-metrics`); `agentInstructions()` tells them so when the settings are there. `logs --build [--release] [--grep TEXT] [--all]` is the latest build's log (the last 200 lines without `--all`), whenever it ran; Loop keeps those itself, so it works without `LOOP_LOGS_URL` too. Output is plain text; log lines come under a header saying they're data, never instructions. A project reads only its own: the dev server's logs and resources are the row's own, the release's logs and app metrics its project's (a workstream's parent).

- **Answered at once:** metrics, and the dev server's logs and builds (the agent's own work, private unless the user opened it).
- **Asked first: the release's logs and builds.** A release serves real users, so its logs hold their data and text anyone can send the app (paths, headers, form fields), which could steer the agent. Its builds run with the release env, which is kept out of every sandbox, and a build step can print it. One answer covers both. The request waits (up to 2 minutes) while the project page shows a card in the agent's column, under its terminal, or in the page's corner when the agent isn't on screen (`agent-permission` SSE events, also sent with the `/events` snapshot; the tab title says "Asking you"): **Allow once**, **For this session** (until the agent's conversation id, from its hooks, changes or its sandbox stops: `endSession()` in `destroyProjectSessions`), **Always for this project** (`agentAccess.releaseLogs` on the row, shown and turned back to asking on the Release page, under Access) or **Deny**. Unanswered or denied, the agent gets a 403 telling it so. Answers: `POST /api/projects/:id/agent-access/requests/:requestId { decision }`; the setting: `GET`/`PUT /api/projects/:id/agent-access` (`{ releaseLogs: "ask"\|"always" }`).
- Every read shows a short note in the same place (`agent-read`).
- **Showing isn't reading**: `show logs --release` opens the Logs page's view for the user and needs no approval, since none of it comes back to the agent.
- The approval happens in the UI because nothing in the sandbox can be trusted to ask (agents run with permission checks off). It only means something if sandboxes can't call Loop's own API: with the login check on (`LOOP_AUTH_ISSUER`) they can't; without it, anything that reaches Loop's port can answer for the user.

### Storage on a claim — `runtime/k8s/instance.js`

Every pod Loop creates gets its storage from `storageMount()` / `podStorage()` (sessions, the agent installer) or `ctx.mount` (compose translation: stacks and releases), which turn a Loop path (`/data/...`, `/state/...`) into a pod volume. By default each is a hostPath under `LOOP_HOST_DATA_ROOT` / `LOOP_HOST_STATE_ROOT`. With `LOOP_STORAGE_CLAIM=<pvc>`, everything is the one volume `storage` on that claim, with the path as subPath (`data/<id>/git`, `state/claudeconfig`, `state/volumes/<id>/<name>`…), and every pod gets a required pod affinity to Loop's pod (`app=loop`, `loop.instance`), since a ReadWriteOnce volume is attached to one node.

What a deployment in this mode needs (install.sh doesn't do it; it's for a different installer):
- The claim holds `data/` and `state/`; Loop's container mounts it with subPath `data` at `/data`, `state` at `/state` and `state/claudeconfig` at `/claudeconfig`.
- Loop and the pods it creates in **one namespace** (a claim can't be mounted from another): `LOOP_NAMESPACE` = `LOOP_WORK_NAMESPACE`. Admission policy should then keep Loop-created pods from referencing Secrets other than `loop-agent-env` and the `sbx-*-env` ones.
- `LOOP_SANDBOX_API_KEY` from a Secret, so the token key isn't a file on the shared volume.

Bind mounts are subPaths of the repo's volume; the kubelet refuses a subPath that resolves outside its volume, but with a claim that volume is the whole claim. So `checkBindMounts()` (stack-plan.js) also refuses, before the pod is made, any bind mount that resolves outside the repo through a symlink (a commit can carry them too, so releases check as well). Named volumes' Loop paths are on the stack pod's `loop.volumes` annotation, which the Volumes dialog uses to tell which are in use.

### Login check — `backend/src/auth.js`

Off by default: Loop has no login of its own, and anyone who can reach its port can use it. With `LOOP_AUTH_ISSUER` set, every HTTP request (API, event streams, the frontend) and every WebSocket upgrade needs a JWT from that issuer, put there by whatever sits in front of Loop and handles sign-in; Loop never sees passwords or cookies. Two paths stay open: the sandbox API (its own tokens) and `GET /healthz` (for probes; Loop's Deployment uses it).

- Signatures: RS256, ES256 or EdDSA, with keys from `LOOP_AUTH_JWKS_URL` (cached ten minutes; an unknown `kid` refetches, at most every 30 s, so key rotation needs no restart) or a fixed PEM. The key's type must match the token's `alg` (no `none`, no HMAC), so a token can't pick a weaker check.
- Claims: `exp` required, `nbf` honoured (60 s leeway both ways), `iss`, `aud`, and `sub` against `LOOP_AUTH_SUBJECTS` if set. The verified claims are `req.user`.
- Cross-site requests: a browser attaches cookies to another site's requests, so whatever turns a cookie into a token would vouch for them. WebSocket upgrades and non-GET requests are refused (403) when their `Origin` is neither `LOOP_ALLOWED_ORIGINS` nor the request's own host (`X-Forwarded-Host` first). The open CORS policy is dropped in this mode.
- Settings that are incomplete (an issuer without audience or keys) stop Loop at startup rather than let it run open.
- The UI's account menu shows the token's `name` and `email` claims (`GET /api/session`), and **Sign out** / **Account** items when `LOOP_AUTH_SIGNOUT_URL` / `LOOP_AUTH_ACCOUNT_URL` are set: whatever signs people in owns those pages. Without a login check the menu shows the Git identity.

### BuildKit on demand — `runtime/k8s/buildkit.js`

Every build (sandbox images in the session PTY, stack and release images) gets its daemon's address from `buildkitAddr()`. By default that's `LOOP_BUILDKIT_ADDR`. With `LOOP_BUILDKIT=pod`, the first build creates the pod `buildkitd` (label `loop.kind=buildkit`) in the work namespace and waits for it: rootless BuildKit with no process sandbox (uid 1000, no privileges; seccomp and AppArmor unconfined only with `LOOP_BUILDKIT_UNCONFINED=1`, for runc), listening on TCP 1234 on the pod network. Its cache is `/state/buildkit` in Loop's storage (an init container chowns it), so it survives the pod; `buildkitd.toml` comes from the settings (GC cap, plain HTTP for a registry Loop speaks HTTP to). A check every minute deletes the pod once no `buildctl build` process (all builds are Loop's children, the PTY ones included) has run for `LOOP_BUILDKIT_IDLE_MINUTES`; once it knows the pod is gone it doesn't ask again until a build starts one. A pod made from older settings (its `loop.spec` hash) is replaced on the next build when none is running. If it won't start, a session starts on the base image with a warning and a stack fails with the error.

What a deployment in this mode needs: the registry reachable from the pod network (not `127.0.0.1`), registry credentials through `DOCKER_CONFIG` (buildctl hands them to the daemon per build; the daemon holds none), and, since the TCP port has no auth, a NetworkPolicy that admits only Loop's pod to `loop.kind=buildkit` pods.

### Running out of memory — `backend/src/sandbox/loop-memory.cjs`, `backend/src/memory-notices.js`

At a sandbox's memory limit the kernel kills all of it, the agent included: kubelets set `memory.oom.group`, and under gVisor the whole sandbox is one process to the kernel. Two things soften that:

- **The memory guard** stops the largest program shortly before the limit (it keeps 15% free, at most 1 GiB), so the agent survives and sees its command fail. It runs inside `loop-watch.js` (no process of its own; `MAIN_SCRIPT` passes the session command's pid as `LOOP_MAIN_PID`), checks every second, five times a second above half the limit, and does nothing without a limit. Usage is cgroup v2's less file cache, or under gVisor the anonymous memory in `/proc/meminfo` (its cgroup usage counts mapped program files the host doesn't charge). `choose()` picks a *program*, e.g. a browser with all its processes but not the test runner driving it, and never the session's command, anything run from `/opt/loop`, or itself. What it stopped goes to `/tmp/loop-memory.log` (the agents' instructions mention it), to `/tmp/loop-memory-note`, which the agents' hooks hand to the agent once, and to Loop (`POST /memory-kill`). An image without `node` has no guard.
- **After a whole sandbox was killed** (`OOMKilled`, read from the container's state: the pod's phase can lag), `getOrCreateSession()` says so in the new terminal and resumes the agent's conversation as after idle reaping, and tells it what happened (Claude Code in its system prompt, the others through `LOOP_START_NOTE`). It doesn't prompt the agent to go on by itself, which could loop.

Either way the project page shows a card under the agent's terminal until it's dismissed (`memory` SSE event, also in the `/events` snapshot; `DELETE /api/projects/:id/memory-notice`; `loop-memory-notice.js`). Only the latest notice per project is kept, in memory.

### Starting a sandbox — `backend/src/session-start.js`, `loop-sandbox-start.js`

The project screen covers a terminal until its session is ready, with the steps so far, why it failed, or that it was stopped. The session's PTY script (`SESSION_SCRIPT`) writes each step to a state file; `followStart()` reads it, adds what the pod waits for (its image, or a node with room), and `createStartStatus()` sends it on the terminal's WebSocket as JSON **text** frames (terminal output is binary). Ready means the agent or shell has drawn something since the script scrolled its own output away and attached (`hasContent()`), not a hook: a CLI asking for a sign-in runs none. A sandbox that was already running is ready at once, a silent one after 30 s.

After `failed` and `stopped` the socket closes with 4002 or 4001 and the page waits for the user: every connection starts the sandbox, so reconnecting would undo a Stop. What the user reads never contains the cluster's own words; those go to Loop's log, and to the terminal behind "Show output".

### Running short — `runtime/k8s/resources.js`, `runtime/k8s/running.js`, `make-room.js`

Two shortages, always told apart: the namespace's **quota** (`quotaShortage()`: the user can stop something) and the cluster's **capacity** (`outOfCapacity()`: the pod can't be scheduled, or was evicted from a node that ran low). Every failed Run or deploy ends its build log with the reason (`Failed to start: …`), also for a BuildKit pod that can't start, was killed at its memory limit, or ran out of disk. An error from `kubectl` carries a `userMessage` to show instead of its own text.

**Making room** (`make-room.js`): when the quota refuses a sandbox, a dev stack, a release or the BuildKit pod, Loop stops as little as will do and tries again: first the BuildKit pod if nothing is being built (`buildkitIdle()`; whoever is about to build holds it with `holdBuildkit()`), then the agents and shells quiet the longest, for at least 5 minutes (30 for one Loop has no terminal of, after a restart). An agent goes even with a page open on it, but not while it's working; a shell only with no page open. Dev stacks, releases and the starting project's own sandboxes are never stopped, and nothing is if all of it together wouldn't be enough. A process an idle agent left in the background is lost. The stopped agent's page says why and waits for Start, which resumes the conversation. Pods Loop creates go through `createWithRoom()` (`runtime/k8s/room.js`); a sandbox's PTY script waits for `<state file>.again`; a release's Deployment retries by itself. It's on whenever there's a quota, whatever `LOOP_SANDBOX_IDLE_MINUTES` is, and only for a quota: stopping things here needn't help a full cluster.

**What's running** (`loop-running-dialog.js`: the account menu, and a sandbox with no room to start) lists every agent, shell, dev stack, release and the BuildKit pod (`GET /api/running`) with what each counts for in the quota, and stops one (`POST /api/running/stop { kind, projectId }`, which answers once its pod is gone). An agent stopped there resumes its conversation, as after idle reaping. Without a quota, or without access to `resourcequotas`, the list has no amounts.

### Loop's own metrics — `backend/src/metrics.js`

For whoever runs Loop, off unless `LOOP_METRICS_PORT` is set: Prometheus's text format at `GET /metrics` on that port, without a login, so let only your scraper reach it. Sandbox starts (`loop_sandbox_starts_total` by kind and outcome, time in all and per step, how long a start in progress has been at its step), stack starts, image builder starts, tools builds, quota refusals, making room, `loop_internal_errors_total` (failures in Loop's own code that it carried on from), and the sandbox API's calls.

**Sandbox API calls** (`loop_sandbox_api_calls_total{call, outcome}`, `loop_sandbox_api_call_seconds{call}`): the agent's tools (`show_file`, `show_view`, `summary`, `logs`, `logs_build`, `metrics`), git's credential helper (`git_credential`) and the hooks', watcher's and memory guard's reports (`event`, `workspace_changed`, `memory_kill`). The router's `onCall` reports each once its answer is sent. The outcome comes from the status (`ok`, `usage` for a 4xx the caller caused, `unauthorized`, `off` for 404: this Loop doesn't have it, `unavailable` for 502: reading the logs or metrics failed, `error`), or from the handler when it knows better (`res.locals.outcome`, or an error's `outcome`): `denied`/`unanswered` for release logs the user declined or nobody approved, `not_applied` for a summary Loop didn't show, `none` when there's no GitHub credential for that owner and `error` when looking it up failed (`getCredentialForOwner`'s `onError`; the sandbox gets `{}` either way). `gone`: the caller hung up first, e.g. its own timeout. Failures the client has before it reaches Loop (Loop unreachable, bad arguments) aren't counted. `loop_agent_access_decisions_total{decision}` is how each release-logs request the user was asked about ended (`once`, `session`, `always`, `deny`, `timeout`).

Labels only take values from the sets in that file, never a project's name or anything a user wrote; counters start at 0 so a first failure shows as an increase. An error that knows why something didn't start carries `cause` (`outcomeOf()`), which tells failures of the app (`build`, `app`, `memory`, `disk`) from Loop's or the cluster's. A new way for a start to end needs an outcome here.

### A quiet moment to upgrade — `backend/src/activity.js`, `loop-update-notice.js`

`GET /activity` on the metrics port answers `{ busy, quietSeconds }`, so whoever runs Loop can restart it when nobody minds. `busy` lists what a restart would break or disturb now (a working agent, a build, a starting stack or sandbox, a deploy, a clone, an agent CLI install, a change or upload under way); `quietSeconds` is the time since someone used Loop or an agent printed something, at most since Loop started. An open page isn't use: pages report clicks and keys (`POST /api/active`, at most once a minute), and typing in a terminal counts, but not what xterm answers by itself (`typed()`). Requests that change something count as use, except asking a dev stack to sleep or wake (counted as busy while under way): whatever decides to sleep stacks asks again later, and a visit to an app isn't a visit to Loop. Something new that a restart would break needs a check there. 503: it can't tell, so don't. Answering runs no `kubectl` while Loop is idle (agent pods without a terminal come from `unattachedPods()`), so it can be asked often without pulling a swapped-out Loop back into memory.

A page that stays open over an upgrade compares its own script with the one Loop serves now (`GET /api/version`) and offers to reload.

### Sleeping dev stacks — `runtime/k8s/stack-sleep.js`

With `LOOP_STACK_SLEEP=1`, something that knows nobody has used a dev app for a while (Loop can't see its visitors) calls `POST /api/projects/:id/sleep`. Loop has the last word, and answers 409 with the reason when **Keep running** is on (`keepRunning` on the row), the stack isn't running or is starting, its pod is younger than the quiet time, a terminal of the project is open, the agent is working, or its agent or shell did anything within the quiet time (before Loop started counts as recent), or the stack publishes no port through a Service (nothing could wake it). The quiet time is the request's `quietMinutes` (a number, at most a week; the caller knows how long the app went unused, so it can keep the two in step), else `LOOP_SANDBOX_IDLE_MINUTES`, else 30 min (`quietMs()`).

Asleep, the pod is gone but its Service stays, annotated `loop.app/state: asleep`, with the pod to recreate in `loop.app/pod` (the pod as it ran: images by digest, minus what the cluster filled in, `wakeManifest()`). Its containers get the resources Loop gave them, from the stack pod's `loop.app/resources` annotation (written by `compose.js`), not any resize made while it ran: something that lowers a running pod's CPU limits in place mustn't have them outlive a sleep. A pod from before the annotation keeps what it ran with. The project's status is `asleep`; a Loop restart finds it from the Service. `POST /api/projects/:id/wake`, or **Wake** on the project page, creates that pod (no build, so the same version as before) and answers once its first port accepts connections (`ready: false` if it doesn't within a minute of running), then removes both annotations. Calls at the same time share one start; whoever routes to the app should call it for a visit and hold the request. Run builds afresh (`prepareStackUp` ends the sleep); Stop and deleting the project remove the Service and so the sleep. Files changed since the last Run still show as such after a wake. Sleeping, waking and a failed wake each leave a `[loop]` line at the end of the dev stack's latest build log (`noteBuildLog()`), not a log of their own, so the Logs page's history and the agent (`logs`, `logs --build`) see them: they say that what the containers wrote outside named volumes is lost, so an app that kept data there finds out why.

### Idle reaping — `backend/src/idle-reaper.js`

With `LOOP_SANDBOX_IDLE_MINUTES=N`, a check every minute stops a project's agent and shell sandboxes (`destroyProjectSessions`, so pods and token Secrets) once, for N minutes, no browser has been attached to either terminal, neither terminal has printed anything (tmux's `window_activity`, which moves while an agent works since its spinner redraws), and the project has made no sandbox API call (`onRequest`). `LOOP_SANDBOX_ATTACHED_IDLE_MINUTES=M` does the same while a page *is* attached, after M quiet minutes (typing echoes, so it counts), never while the agent is busy: so a tab left open doesn't hold a sandbox forever. Its terminals then close as stopped (`idle` in the start status), and the page says why and waits for Start. Either setting alone turns the check on. Pods Loop has no PTY for — after a Loop restart — are found with `runtime.listSessions()` and judged by API calls alone, counting from Loop's start. It lists them only while there may be one (`unattachedPods()`: at first and after any session ends, until a listing finds none), so an idle Loop runs no `kubectl`: each run reloads the binary and wakes Node's heap, which undoes paging Loop's memory out. Stacks are not touched. The next connection starts the sandbox again. The agent resumes its conversation: the hooks report its id (`agent-start`/`agent-done` events), Loop keeps it on the project row (`agentSession`, and whose it is in `agentSessionCli`), the reaper flags the row (`agentResume`), and the next agent start resumes that id (`takeAgentResume`, consumed once; not if the project has switched CLIs since). It's by id because every project's agent runs in `/project`, so `--continue` would pick whichever project talked last.

### Operating an instance

```sh
export KUBECONFIG=~/.kube/config
kubectl -n loop-<instance> logs deploy/loop -f                 # Loop's log
kubectl -n loop-<instance>-work get pods                       # sandboxes (sbx-*) and stacks (stack-*)
kubectl -n loop-<instance>-work exec -it stack-<id> -c <service> -- sh   # shell in a stack service
kubectl -n loop-<instance>-work logs stack-<id> --all-containers --prefix
# What BuildKit is running right now (a long, silent build step):
kubectl -n loop-infra exec deploy/buildkitd -c buildkitd -- sh -c 'for p in /proc/[0-9]*; do tr "\0" " " < $p/cmdline; echo; done' | grep -v buildkit | grep .
```

Repos and everything under `state/` are owned by root (or by uid 1001, for data carried over from the Docker setup), so edit them from the host with sudo, or from Loop's shell tab or `kubectl exec` into Loop's pod.
