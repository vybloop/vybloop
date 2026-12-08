# VybLoop

A vibe coding IDE: sandboxed coding agents per project (Claude Code, Codex, GitHub Copilot or Google Antigravity), plus a web UI for git, running projects, and parallel workstreams.

![Screenshot of the app](.github/images/readme-ss1.png)

## Quick start

VybLoop runs on a single-node [k3s](https://k3s.io) on the host (Linux).

```sh
./install.sh
```

Then open http://localhost:9876.

On a new machine `install.sh` first asks for a few settings (the port, and optionally a GitHub token and agent API keys; Enter keeps the default) and saves them to `.env`. Then it lists the host setup it needs, asks once, and does it with sudo, printing each command: install k3s, raise root's inotify limit (Loop and every sandbox share it), and with an NVIDIA GPU install nvidia-container-toolkit. `./install.sh --yes` skips the questions and uses the defaults. To change a setting later, edit `.env` and rerun `./install.sh`.

The first install takes a few minutes while the sandbox base image builds and the agent CLIs install. `install.sh` is idempotent: rerun it to update. Project data lives in `./data` and the rest of the instance's state (agent config and logins, agent CLIs, app volumes) in `./state`.

- **Working on Loop itself:** `./dev.sh` rebuilds and rolls out just Loop's image (~20 s).
- **Several instances on one host:** `./install.sh --instance NAME --root DIR --port PORT`, each with its own `data/` and `state/` under `DIR` and a `portRange` that doesn't overlap another instance's.
- **Removing an instance:** `./uninstall.sh --instance NAME [--purge-root DIR]`.

**GitHub credentials:** If you want to push to github or access private repos, you'll need to set up [GitHub authentication](#github-authentication).

## How projects are isolated

Each project's agent and shell run in their own **sandbox pod**, and its `docker-compose.yml` stack runs as one pod too, in the instance's work namespace. An admission policy keeps those pods unprivileged: no privileged mode or added capabilities, no host namespaces (host networking only for projects you opt in), and host directories only from the instance's data and state. A network policy lets them reach the internet, the host and each other, but not the rest of your LAN. KVM is passed through as a device resource, and NVIDIA GPUs (with nvidia-container-toolkit installed before k3s) are shared by every sandbox, as with Docker's `--gpus all`.

Loop itself is the trusted part: it runs as root on the host network and creates those pods, and every agent can do anything its sandbox can, including pushing with your GitHub credentials. **Do not expose VybLoop to untrusted networks.** It has no built-in authentication.

## GitHub authentication

There are two auth modes. For simple personal projects, using a PAT is the simplest approach. For shared projects, you probably want to set it up as a GitHub App.

### Which one to use

| What you want to do | Personal Access Token | GitHub App |
|---|---|---|
| Commit to a repo in your own account | ✅ | ✅ if the App is installed on your account |
| Commit to a repo in another account or org | ❌ | ✅ if the App is installed on that account |
| Create a repo in your own account | ✅ | ❌ |
| Create a repo in an organization | ❌ | ✅ if the App is installed on that org (with Administration: write) |

Other differences:

- **Setup.** A PAT is one token to paste. An App has to be registered and installed on each account it should reach.
- **Credential lifetime.** A PAT lives until it expires or is revoked, and you rotate it yourself. App installation doesn't require periodic PAT updates.

In short: **use a PAT** if you work only in your own account, especially if you want VybLoop to create repos there. **Use a GitHub App** if you work in organizations or across several accounts.

### PAT setup

1. On GitHub: avatar → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens**.
2. Choose the resource owner and repositories, then grant **Contents: Read and write** (commit and push). Add **Administration: Read and write** if you want to create repos from VybLoop.
3. Put it in `.env` as `GITHUB_TOKEN=github_pat_...`, or paste it into the settings screen in the UI. That value is stored in `data/projects.json`; the env var takes precedence.

### GitHub App setup

1. On GitHub: **Settings** → **Developer settings** → **GitHub Apps** → **New GitHub App**. Repository permissions: **Contents: Read and write**, plus **Administration: Read and write** to create repos in orgs.
2. Generate a private key and save it in the repo root (the instance's `--root`) as `vybloop.private-key.pem`. It is git-ignored; `install.sh` stores it as a Kubernetes secret mounted read-only into Loop.
3. In `.env`, set `GITHUB_APP_ID` to the App ID and `GITHUB_APP_SLUG` to the App's URL name.
4. Install the App on each user or org whose repos VybLoop should reach. The settings screen links to the install page and lists the current installations.

