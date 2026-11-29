#!/usr/bin/env bash
# Install or update a Loop instance on the host's k3s (the k8s runtime; see
# docs/k3s-migration-plan.md). Safe to rerun: every step is idempotent, and it
# leaves other instances on the cluster alone.
#
#   ./install.sh [--instance NAME] [--root DIR] [--port PORT] [--only-loop]
#
#   --instance   instance name (default: this checkout's directory name)
#   --root       directory holding data/ and state/ (default: this checkout)
#   --port       port Loop serves on (default: PORT from .env, else 9876)
#   --only-loop  rebuild and roll out Loop's image only (what dev.sh does)
#
# Environment:
#   LOOP_APT_MIRROR  Ubuntu mirror for building the sandbox base image, e.g.
#                    http://mirrors.edge.kernel.org/ubuntu, when
#                    archive.ubuntu.com is unreachable. Baked into that image.
#   KUBECONFIG       defaults to ~/.kube/config.
#
# Needs sudo only if k3s isn't installed yet (it prints what it would run).
set -euo pipefail

REPO=$(cd "$(dirname "$0")" && pwd)
export KUBECONFIG=${KUBECONFIG:-$HOME/.kube/config}
INSTANCE=""
ROOT=""
PORT_ARG=""
ONLY_LOOP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --instance) INSTANCE=$2; shift 2 ;;
    --root) ROOT=$2; shift 2 ;;
    --port) PORT_ARG=$2; shift 2 ;;
    --only-loop) ONLY_LOOP=1; shift ;;
    -h|--help) sed -n '2,21p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

slug() { tr '[:upper:]' '[:lower:]' <<<"$1" | sed -E 's/[^a-z0-9-]+/-/g; s/^-+|-+$//g'; }
INSTANCE=$(slug "${INSTANCE:-$(basename "$REPO")}")
ROOT=$(cd "${ROOT:-$REPO}" 2>/dev/null && pwd) || { echo "--root directory does not exist" >&2; exit 1; }
DATA_ROOT="$ROOT/data"
STATE_ROOT="$ROOT/state"
ENV_FILE="$ROOT/.env"
[ -f "$ENV_FILE" ] || ENV_FILE="$REPO/.env"
env_value() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed -E 's/^"(.*)"$/\1/'; }
PORT=${PORT_ARG:-$(env_value PORT)}
PORT=${PORT:-9876}
REGISTRY=127.0.0.1:5005
PREFIX="$REGISTRY/loop/$INSTANCE"
WORK_NS="loop-$INSTANCE-work"
BUILDCTL="$REPO/bin/buildctl"

step() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { printf '\033[31merror: %s\033[0m\n' "$*" >&2; exit 1; }

render() { # file → stdout, with this instance's values
  sed -e "s|__INSTANCE__|$INSTANCE|g" -e "s|__DATA_ROOT__|$DATA_ROOT|g" -e "s|__STATE_ROOT__|$STATE_ROOT|g" \
      -e "s|__PORT__|$PORT|g" -e "s|__NODE_IP__|${NODE_IP:-127.0.0.1}|g" \
      -e "s|__LOOP_IMAGE__|${LOOP_IMAGE:-}|g" -e "s|__BASE_IMAGE__|${BASE_IMAGE:-}|g" \
      -e "s|__USERNS__|${USERNS:-1}|g" -e "s|__KVM_WORLD_RW__|${KVM_WORLD_RW:-0}|g" \
      -e "s|__GPU_COUNT__|${GPU_COUNT:-0}|g" "$1"
}

# ── Cluster ──────────────────────────────────────────────────────────────────
step "Checking the cluster"
if ! kubectl get nodes >/dev/null 2>&1; then
  if command -v k3s >/dev/null; then
    die "k3s is installed but kubectl can't reach it with KUBECONFIG=$KUBECONFIG.
    Copy the admin kubeconfig:  mkdir -p ~/.kube && sudo install -o \"\$USER\" -m 600 /etc/rancher/k3s/k3s.yaml ~/.kube/config"
  fi
  cat <<'EOF'
k3s isn't installed. Install it with (needs sudo):

  sudo mkdir -p /etc/rancher/k3s
  sudo tee /etc/rancher/k3s/config.yaml >/dev/null <<'CFG'
disable: [traefik, servicelb]
write-kubeconfig-mode: "0600"
CFG
  sudo tee /etc/rancher/k3s/registries.yaml >/dev/null <<'CFG'
mirrors:
  "127.0.0.1:5005":
    endpoint: ["http://127.0.0.1:5005"]
CFG
  curl -sfL https://get.k3s.io | INSTALL_K3S_CHANNEL=stable sh -
  mkdir -p ~/.kube && sudo install -o "$USER" -m 600 /etc/rancher/k3s/k3s.yaml ~/.kube/config

then rerun ./install.sh.
EOF
  exit 1
fi
# Loop and every pod run as root (or in a user namespace charged to root), so
# they share root's inotify instances with everything else root runs on the
# host. Ubuntu's default of 128 is often already used up, and Loop's file
# watchers (and agents' dev servers) then fail with EMFILE.
INOTIFY=$(cat /proc/sys/fs/inotify/max_user_instances)
if [ "$INOTIFY" -lt 8192 ]; then
  die "fs.inotify.max_user_instances is $INOTIFY; Loop needs more (pods share root's). Raise it with:
    echo 'fs.inotify.max_user_instances = 8192' | sudo tee /etc/sysctl.d/90-loop.conf && sudo sysctl --system"
fi
NODE_IP=$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')
note "node $(kubectl get nodes -o jsonpath='{.items[0].metadata.name}') ($NODE_IP), $(kubectl version -o json | sed -n 's/.*"gitVersion": "\(v[^"]*\)".*/\1/p' | tail -1)"

# ── Shared infrastructure (once per host, shared by every instance) ─────────
if [ "$ONLY_LOOP" = 0 ]; then
  step "Shared infrastructure: registry, BuildKit, device plugins"
  kubectl apply -f "$REPO/k8s/shared/namespace.yaml" -f "$REPO/k8s/shared/registry.yaml" -f "$REPO/k8s/shared/buildkit.yaml" >/dev/null
  if [ -c /dev/kvm ]; then
    kubectl apply -f "$REPO/k8s/shared/kvm-device-plugin.yaml" >/dev/null
    note "KVM device plugin applied"
  fi
  if command -v nvidia-smi >/dev/null && [ -f "$REPO/k8s/shared/nvidia.yaml" ]; then
    kubectl apply -f "$REPO/k8s/shared/nvidia.yaml" >/dev/null
    note "NVIDIA runtime class and device plugin applied"
  fi
  kubectl -n loop-infra rollout status deploy/zot --timeout=300s >/dev/null
  kubectl -n loop-infra rollout status deploy/buildkitd --timeout=300s >/dev/null
fi

if [ ! -x "$BUILDCTL" ]; then
  step "Downloading buildctl"
  mkdir -p "$REPO/bin"
  curl -fsSL "https://github.com/moby/buildkit/releases/download/v0.35.1/buildkit-v0.35.1.linux-$(dpkg --print-architecture 2>/dev/null || echo amd64).tar.gz" \
    | tar -xz -C "$REPO/bin" --strip-components=1 bin/buildctl
fi
BUILDKIT_POD=$(kubectl -n loop-infra get pod -l app=buildkitd -o jsonpath='{.items[0].metadata.name}')
build() { # name context dockerfile-dir dockerfile [extra buildctl args...] → prints image@digest
  local name=$1 context=$2 dfdir=$3 dockerfile=$4; shift 4
  local meta; meta=$(mktemp)
  "$BUILDCTL" --addr "kube-pod://$BUILDKIT_POD?namespace=loop-infra" build \
    --frontend dockerfile.v0 --local context="$context" --local dockerfile="$dfdir" --opt filename="$dockerfile" \
    --output "type=image,name=$name,push=true" --metadata-file "$meta" "$@" >&2 || { rm -f "$meta"; die "building $name failed"; }
  local digest; digest=$(sed -n 's/.*"containerimage.digest": *"\([^"]*\)".*/\1/p' "$meta")
  rm -f "$meta"
  [ -n "$digest" ] || die "building $name produced no image digest"
  printf '%s@%s\n' "${name%:*}" "$digest"
}

# ── Instance ─────────────────────────────────────────────────────────────────
step "Instance \"$INSTANCE\": data $DATA_ROOT, state $STATE_ROOT, port $PORT"
[ -d "$DATA_ROOT" ] || { mkdir -p "$DATA_ROOT"; note "created $DATA_ROOT"; }
mkdir -p "$STATE_ROOT/claudeconfig" "$STATE_ROOT/agents" "$STATE_ROOT/volumes"

# Another instance with an overlapping port range would hand out the same
# HOST_PORTs, and hostPorts are node-wide.
RANGE=$(sed -n 's/.*"portRange": *"\([0-9]*-[0-9]*\)".*/\1/p' "$DATA_ROOT/projects.json" 2>/dev/null | head -1)
RANGE=${RANGE:-22000-23000}
for other in $(kubectl get deploy -A -l app=loop -o jsonpath='{range .items[*]}{.metadata.labels.loop\.instance}{"="}{.spec.template.spec.volumes[?(@.name=="data")].hostPath.path}{"\n"}{end}'); do
  oname=${other%%=*}; odata=${other#*=}
  [ "$oname" = "$INSTANCE" ] && continue
  orange=$(sed -n 's/.*"portRange": *"\([0-9]*-[0-9]*\)".*/\1/p' "$odata/projects.json" 2>/dev/null | head -1)
  orange=${orange:-22000-23000}
  if [ "${RANGE%-*}" -le "${orange#*-}" ] && [ "${orange%-*}" -le "${RANGE#*-}" ]; then
    die "port range $RANGE overlaps instance \"$oname\" ($orange). Set a different portRange in Loop's settings (or $DATA_ROOT/projects.json) first."
  fi
done

if [ "$ONLY_LOOP" = 0 ]; then
  USERNS=1
  KVM_WORLD_RW=0
  if [ -c /dev/kvm ] && [ "$(stat -c %a /dev/kvm)" = 666 ]; then KVM_WORLD_RW=1; fi
  GPU_COUNT=$(command -v nvidia-smi >/dev/null && nvidia-smi -L 2>/dev/null | wc -l || echo 0)

  render "$REPO/k8s/instance/namespaces.yaml" | kubectl apply -f - >/dev/null
  render "$REPO/k8s/instance/rbac.yaml" | kubectl apply -f - >/dev/null
  render "$REPO/k8s/instance/policy.yaml" | kubectl apply -f - >/dev/null
  render "$REPO/k8s/instance/network.yaml" | kubectl apply -f - >/dev/null
  kubectl -n "$WORK_NS" get configmap loop-policy >/dev/null 2>&1 \
    || kubectl -n "$WORK_NS" create configmap loop-policy --from-literal=hostNetworkProjects= >/dev/null
  note "namespaces, RBAC, admission policy, network policy"

  # .env → Loop's environment; agent API keys → a secret sandboxes reference.
  if [ -f "$ENV_FILE" ]; then
    kubectl -n "loop-$INSTANCE" create secret generic loop-env --from-env-file=<(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$ENV_FILE" | grep -v '^PORT=') \
      --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  fi
  agent_env=()
  for k in ANTHROPIC_API_KEY OPENAI_API_KEY; do
    v=$(env_value "$k" || true); [ -n "$v" ] && agent_env+=(--from-literal="$k=$v")
  done
  kubectl -n "$WORK_NS" create secret generic loop-agent-env "${agent_env[@]}" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  PEM=$(ls "$ROOT"/*.pem 2>/dev/null | head -1 || true)   # the instance's own key, never another's
  if [ -n "$PEM" ]; then
    kubectl -n "loop-$INSTANCE" create secret generic loop-github-app --from-file=pem="$PEM" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  fi
  note "secrets from $(basename "$ENV_FILE")${PEM:+ and $(basename "$PEM")}"

  step "Sandbox base image (inner-container/)"
  HASH=$(cat "$REPO/inner-container/"* | sha256sum | cut -c1-16)
  BASE_TAG="$PREFIX/claude-inner:$HASH"
  if curl -fsI -o /dev/null -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
      "http://$REGISTRY/v2/loop/$INSTANCE/claude-inner/manifests/$HASH"; then
    note "unchanged ($BASE_TAG)"
  else
    extra=()
    if [ -n "${LOOP_APT_MIRROR:-}" ]; then
      # Swap the Dockerfile's `FROM ubuntu:24.04` for a copy pointed at the
      # mirror (a named-context override), without editing the Dockerfile.
      tmp=$(mktemp -d)
      printf 'FROM ubuntu:24.04\nRUN sed -i "s|http://archive.ubuntu.com/ubuntu|%s|g; s|http://security.ubuntu.com/ubuntu|%s|g" /etc/apt/sources.list.d/ubuntu.sources\n' \
        "$LOOP_APT_MIRROR" "$LOOP_APT_MIRROR" > "$tmp/Dockerfile"
      MIRRORED=$(build "$PREFIX/ubuntu-mirrored:24.04" "$tmp" "$tmp" Dockerfile) || exit 1
      rm -rf "$tmp"
      extra=(--opt "context:ubuntu:24.04=docker-image://$MIRRORED")
      note "using apt mirror $LOOP_APT_MIRROR"
    fi
    build "$BASE_TAG" "$REPO/inner-container" "$REPO/inner-container" Dockerfile "${extra[@]}" >/dev/null
  fi
  BASE_IMAGE=$BASE_TAG
else
  BASE_IMAGE=$(kubectl -n "loop-$INSTANCE" get deploy loop -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="LOOP_BASE_IMAGE")].value}')
  USERNS=$(kubectl -n "loop-$INSTANCE" get deploy loop -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="LOOP_USERNS")].value}')
  KVM_WORLD_RW=$(kubectl -n "loop-$INSTANCE" get deploy loop -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="LOOP_KVM_WORLD_RW")].value}')
  GPU_COUNT=$(kubectl -n "loop-$INSTANCE" get deploy loop -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="LOOP_GPU_COUNT")].value}')
  [ -n "$BASE_IMAGE" ] || die "instance \"$INSTANCE\" isn't installed yet; run ./install.sh without --only-loop first"
fi

step "Loop image"
LOOP_IMAGE=$(build "$PREFIX/loop:latest" "$REPO" "$REPO/k8s" loop.Dockerfile) || exit 1
note "$LOOP_IMAGE"

step "Rolling out Loop"
render "$REPO/k8s/instance/loop.yaml" | kubectl apply -f - >/dev/null
kubectl -n "loop-$INSTANCE" rollout status deploy/loop --timeout=300s
printf '\n\033[1;32mLoop "%s" is running: http://%s:%s/\033[0m\n' "$INSTANCE" "$NODE_IP" "$PORT"
