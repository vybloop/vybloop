#!/usr/bin/env bash
# Install or update a Loop instance on the host's k3s (the k8s runtime; see
# docs/k3s-migration-plan.md). Safe to rerun: every step is idempotent, and it
# leaves other instances on the cluster alone.
#
#   ./install.sh [--instance NAME] [--root DIR] [--port PORT] [--yes] [--only-loop]
#
#   --instance   instance name (default: this checkout's directory name)
#   --root       directory holding data/, state/ and .env (default: this checkout)
#   --port       port Loop serves on (default: PORT from .env, else 9876)
#   --yes, -y    don't ask: keep the default settings and run the host setup
#   --only-loop  rebuild and roll out Loop's image only (what dev.sh does)
#
# On a new machine it sets the host up first, after showing what it will do
# and asking once: k3s (with Loop's registry configured), root's inotify limit
# and, with an NVIDIA GPU, nvidia-container-toolkit. Those steps use sudo, and
# each command is printed before it runs. Without a .env it asks for the few
# settings there are (Enter keeps the default) and writes one.
#
# Environment:
#   LOOP_NO_GPU      set to install without GPU support on a machine with one.
#   LOOP_APT_MIRROR  Ubuntu mirror for building the sandbox base image, e.g.
#                    http://mirrors.edge.kernel.org/ubuntu, when
#                    archive.ubuntu.com is unreachable. Baked into that image.
#   KUBECONFIG       defaults to ~/.kube/config.
set -euo pipefail

REPO=$(cd "$(dirname "$0")" && pwd)
export KUBECONFIG=${KUBECONFIG:-$HOME/.kube/config}
INSTANCE=""
ROOT=""
PORT_ARG=""
ONLY_LOOP=0
YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --instance) INSTANCE=$2; shift 2 ;;
    --root) ROOT=$2; shift 2 ;;
    --port) PORT_ARG=$2; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    --only-loop) ONLY_LOOP=1; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

slug() { tr '[:upper:]' '[:lower:]' <<<"$1" | sed -E 's/[^a-z0-9-]+/-/g; s/^-+|-+$//g'; }
INSTANCE=$(slug "${INSTANCE:-$(basename "$REPO")}")
ROOT=$(cd "${ROOT:-$REPO}" 2>/dev/null && pwd) || { echo "--root directory does not exist" >&2; exit 1; }
DATA_ROOT="$ROOT/data"
STATE_ROOT="$ROOT/state"
REGISTRY=127.0.0.1:5005
PREFIX="$REGISTRY/loop/$INSTANCE"
WORK_NS="loop-$INSTANCE-work"
BUILDCTL="$REPO/bin/buildctl"

step() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { printf '\033[31merror: %s\033[0m\n' "$*" >&2; exit 1; }
# Interactive unless --yes, or when there's no terminal to ask on.
interactive() { [ "$YES" = 0 ] && [ -t 0 ] && [ -t 1 ]; }

render() { # file → stdout, with this instance's values
  sed -e "s|__INSTANCE__|$INSTANCE|g" -e "s|__DATA_ROOT__|$DATA_ROOT|g" -e "s|__STATE_ROOT__|$STATE_ROOT|g" \
      -e "s|__PORT__|$PORT|g" -e "s|__NODE_IP__|${NODE_IP:-127.0.0.1}|g" \
      -e "s|__LOOP_IMAGE__|${LOOP_IMAGE:-}|g" -e "s|__BASE_IMAGE__|${BASE_IMAGE:-}|g" \
      -e "s|__USERNS__|${USERNS:-1}|g" -e "s|__KVM_WORLD_RW__|${KVM_WORLD_RW:-0}|g" \
      -e "s|__GPU_COUNT__|${GPU_COUNT:-0}|g" "$1"
}

# ── Settings (.env) ──────────────────────────────────────────────────────────
ENV_FILE="$ROOT/.env"
[ -f "$ENV_FILE" ] || [ ! -f "$REPO/.env" ] || ENV_FILE="$REPO/.env"
# Prints KEY's value from .env, or nothing. Always succeeds: under set -e a
# failing $(env_value …) would end the script silently (e.g. with no .env).
env_value() { [ -f "$ENV_FILE" ] || return 0; sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed -E 's/^"(.*)"$/\1/'; }
set_env() { # KEY VALUE: set (or uncomment) KEY in $ENV_FILE
  local tmp; tmp=$(mktemp)
  awk -v k="$1" -v v="$2" 'BEGIN{done=0} $0 ~ "^#?"k"=" && !done {print k"="v; done=1; next} {print} END{if(!done) print k"="v}' "$ENV_FILE" > "$tmp"
  cat "$tmp" > "$ENV_FILE"; rm -f "$tmp"
}
port_in_use() { ss -ltnH "sport = :$1" 2>/dev/null | grep -q .; }
ask() { # VAR PROMPT DEFAULT [secret]
  local reply
  if [ -n "${4:-}" ]; then read -rsp "  $2${3:+ [$3]}: " reply; echo; else read -rp "  $2${3:+ [$3]}: " reply; fi
  printf -v "$1" '%s' "${reply:-$3}"
}
if [ ! -f "$ENV_FILE" ] && [ "$ONLY_LOOP" = 0 ]; then
  step "Settings"
  port=${PORT_ARG:-9876}
  github="" anthropic="" openai="" gemini=""
  if interactive; then
    echo "  There's no .env yet, so here are the settings (Enter keeps the default)."
    echo "  They're saved to $ENV_FILE; edit it and rerun ./install.sh to change them."
    echo
    while :; do
      ask port "Port for Loop's web page" "$port"
      [[ "$port" =~ ^[0-9]+$ ]] && [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || { echo "    not a port number"; port=9876; continue; }
      port_in_use "$port" && { echo "    something is already listening on $port; pick another"; continue; }
      break
    done
    echo "  The next ones are optional; you can also set them up later."
    ask github "GitHub token, to push and use private repos (or set it in Loop's settings)" "" secret
    ask anthropic "Anthropic API key (or log in to Claude from the agent tab)" "" secret
    ask openai "OpenAI API key, for Codex (or log in from the agent tab)" "" secret
    ask gemini "Gemini API key, for Antigravity (or log in from the agent tab)" "" secret
  else
    port_in_use "$port" && die "port $port is taken; pass --port PORT"
  fi
  if [ -f "$REPO/.env.example" ]; then cp "$REPO/.env.example" "$ENV_FILE"; else : > "$ENV_FILE"; fi
  chmod 600 "$ENV_FILE"
  set_env PORT "$port"
  [ -z "$github" ] || set_env GITHUB_TOKEN "$github"
  [ -z "$anthropic" ] || set_env ANTHROPIC_API_KEY "$anthropic"
  [ -z "$openai" ] || set_env OPENAI_API_KEY "$openai"
  [ -z "$gemini" ] || set_env GEMINI_API_KEY "$gemini"
  note "wrote $ENV_FILE (port $port${github:+, GitHub token}${anthropic:+, Anthropic key}${openai:+, OpenAI key}${gemini:+, Gemini key})"
fi
PORT=${PORT_ARG:-$(env_value PORT)}
PORT=${PORT:-9876}

# ── Host setup ───────────────────────────────────────────────────────────────
# Everything here needs root. It collects what's missing, shows it, asks once,
# then runs each command with sudo, printing it first.
SUDO=sudo
[ "$(id -u)" = 0 ] && SUDO=""
run() { printf '    \033[2m$ %s\033[0m\n' "$*"; "$@"; }
sudo_sh() { printf '    \033[2m$ %s\033[0m\n' "$1"; ${SUDO:-} sh -c "$1"; }  # shown as run by root

K3S_CONFIG=/etc/rancher/k3s/config.yaml
K3S_REGISTRIES=/etc/rancher/k3s/registries.yaml
REGISTRY_ENTRY='  "127.0.0.1:5005":
    endpoint: ["http://127.0.0.1:5005"]'
has_gpu() { [ -z "${LOOP_NO_GPU:-}" ] && command -v nvidia-smi >/dev/null && nvidia-smi -L >/dev/null 2>&1; }
k3s_installed() { command -v k3s >/dev/null; }
cluster_reachable() { kubectl get nodes >/dev/null 2>&1; }

wait_for_cluster() {
  note "waiting for k3s to come up..."
  for _ in $(seq 60); do cluster_reachable && break; sleep 2; done
  cluster_reachable || die "k3s didn't come up; see: sudo journalctl -u k3s"
  kubectl wait node --all --for=condition=Ready --timeout=180s >/dev/null || die "the k3s node isn't Ready; see: kubectl describe nodes"
}

do_toolkit() {
  command -v apt-get >/dev/null || die "install nvidia-container-toolkit for this distribution, then rerun:
    https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html
  Or install without GPU support: LOOP_NO_GPU=1 ./install.sh"
  sudo_sh "curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | gpg --dearmor --yes -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg"
  sudo_sh "curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' > /etc/apt/sources.list.d/nvidia-container-toolkit.list"
  run ${SUDO:-} apt-get update -q
  run ${SUDO:-} apt-get install -y -q nvidia-container-toolkit
}
do_inotify() {
  sudo_sh "echo 'fs.inotify.max_user_instances = 8192' > /etc/sysctl.d/90-loop.conf"
  run ${SUDO:-} sysctl -q -w fs.inotify.max_user_instances=8192
}
do_k3s() {
  run ${SUDO:-} mkdir -p /etc/rancher/k3s
  if [ ! -f "$K3S_CONFIG" ]; then
    sudo_sh "printf '%s\n' 'disable: [traefik, servicelb]' 'write-kubeconfig-mode: \"0600\"' > $K3S_CONFIG"
  fi
  do_registry_file
  # The installer uses sudo itself when it isn't root.
  printf '    \033[2m$ curl -sfL https://get.k3s.io | INSTALL_K3S_CHANNEL=stable sh -\033[0m\n'
  curl -sfL https://get.k3s.io | INSTALL_K3S_CHANNEL=stable sh -
}
do_registry_file() {
  if [ ! -f "$K3S_REGISTRIES" ]; then
    sudo_sh "printf 'mirrors:\n%s\n' '$REGISTRY_ENTRY' > $K3S_REGISTRIES"
  elif grep -q '^mirrors:' "$K3S_REGISTRIES"; then
    sudo_sh "sed -i '/^mirrors:/a\\  \"127.0.0.1:5005\":\\n    endpoint: [\"http://127.0.0.1:5005\"]' $K3S_REGISTRIES"
  else
    sudo_sh "printf 'mirrors:\n%s\n' '$REGISTRY_ENTRY' >> $K3S_REGISTRIES"
  fi
}
do_restart_k3s() { run ${SUDO:-} systemctl restart k3s; }
do_kubeconfig() {
  mkdir -p "$(dirname "$KUBECONFIG")"
  if [ -f "$KUBECONFIG" ]; then
    run cp "$KUBECONFIG" "$KUBECONFIG.bak-$(date +%Y%m%d%H%M%S)"
  fi
  run ${SUDO:-} install -o "$(id -u)" -g "$(id -g)" -m 600 /etc/rancher/k3s/k3s.yaml "$KUBECONFIG"
}

if [ "$ONLY_LOOP" = 0 ]; then
  step "Checking the host"
  plan=() desc=()
  add() { plan+=("$1"); desc+=("$2"); }
  NEW_TOOLKIT=0
  if has_gpu && ! command -v nvidia-container-runtime >/dev/null; then
    add do_toolkit "Install nvidia-container-toolkit, so pods can use the NVIDIA GPU (from NVIDIA's apt repository)"
    NEW_TOOLKIT=1
  fi
  inotify=$(cat /proc/sys/fs/inotify/max_user_instances)
  if [ "$inotify" -lt 8192 ]; then
    add do_inotify "Raise root's inotify limit from $inotify to 8192 (Loop and every pod share it), in /etc/sysctl.d/90-loop.conf"
  fi
  if ! k3s_installed; then
    add do_k3s "Install k3s (stable channel), with Traefik and the service load balancer off and Loop's local registry (127.0.0.1:5005) allowed over HTTP"
    add do_kubeconfig "Copy k3s's admin kubeconfig to $KUBECONFIG, so kubectl works without sudo"
  else
    restart=0
    if ! grep -qs '127.0.0.1:5005' "$K3S_REGISTRIES"; then
      add do_registry_file "Allow Loop's local registry (127.0.0.1:5005) over HTTP in $K3S_REGISTRIES"
      restart=1
    fi
    # k3s registers the NVIDIA runtime only when it finds the toolkit at startup.
    [ "$NEW_TOOLKIT" = 1 ] && restart=1
    [ "$restart" = 1 ] && add do_restart_k3s "Restart k3s to pick that up"
    if ! cluster_reachable; then
      add do_kubeconfig "Copy k3s's admin kubeconfig to $KUBECONFIG, so kubectl works without sudo"
    fi
  fi

  if [ ${#plan[@]} = 0 ]; then
    note "ready"
  else
    echo "  This machine needs some setup first. install.sh will:"
    for i in "${!desc[@]}"; do printf '    %d. %s\n' $((i + 1)) "${desc[$i]}"; done
    if [ -n "$SUDO" ]; then echo "  These need root, so sudo may ask for your password."; fi
    if interactive; then
      read -rp "  Go ahead? [Y/n] " reply
      case "$reply" in ''|y|Y|yes|Yes) ;; *) echo "  Nothing changed."; exit 1 ;; esac
    elif [ "$YES" = 0 ]; then
      die "not running host setup without a terminal to confirm it; rerun with --yes"
    fi
    for i in "${!plan[@]}"; do
      step "${desc[$i]}"
      "${plan[$i]}"
    done
    wait_for_cluster
  fi
fi

# ── Bridge netfilter ─────────────────────────────────────────────────────────
# A pod reaching a Service whose backend is on the same node (cluster DNS, every
# lookup) needs bridged traffic to pass through iptables, or the reply skips the
# un-DNAT and is dropped: DNS times out while raw internet access still works.
# k3s turns net.bridge.bridge-nf-call-iptables on when it starts, but a sysctl.d
# file setting it to 0 (left over from libvirt/VM bridge setups) switches it off
# again whenever sysctl.d is reapplied. Turning it on affects every bridge on the
# host, VMs' included, so this gets its own approval and --yes doesn't apply it.
BRIDGE_NF_CONF=/etc/sysctl.d/zz-loop-bridge.conf  # sorts after other sysctl.d files
sysctl_files() { # in the order sysctl --system applies them (same name: /etc wins)
  local d f
  for d in /etc/sysctl.d /run/sysctl.d /usr/local/lib/sysctl.d /usr/lib/sysctl.d /lib/sysctl.d; do
    for f in "$d"/*.conf; do [ -f "$f" ] && echo "${f##*/} $f"; done
  done | LC_ALL=C sort -s -k1,1 | awk '!seen[$1]++ { print $2 }'
  [ -f /etc/sysctl.conf ] && echo /etc/sysctl.conf
}
bridge_nf_boot() { # → "VALUE FILE" of the last file setting bridge-nf-call-iptables, or nothing
  local f v last=""
  while read -r f; do
    v=$(sed -nE 's#^[[:space:]]*-?net[./]bridge[./]bridge-nf-call-iptables[[:space:]]*=[[:space:]]*([0-9]+).*#\1#p' "$f" 2>/dev/null | tail -1)
    [ -n "$v" ] && last="$v $f"
  done < <(sysctl_files)
  echo "$last"
}
bridge_nf_live() { cat /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null; }  # empty: br_netfilter not loaded
do_bridge_nf() {
  sudo_sh "printf '%s\n' '# Loop (k3s): pods reaching Services on this node, cluster DNS included, need this' 'net.bridge.bridge-nf-call-iptables = 1' 'net.bridge.bridge-nf-call-ip6tables = 1' > $BRIDGE_NF_CONF"
  run ${SUDO:-} modprobe br_netfilter
  run ${SUDO:-} sysctl -q -w net.bridge.bridge-nf-call-iptables=1 net.bridge.bridge-nf-call-ip6tables=1
  local v f; read -r v f <<<"$(bridge_nf_boot)"
  [ "$v" = 0 ] && printf '\033[33m    warning: %s still sets it to 0 and is applied after %s; edit it there\033[0m\n' "$f" "$BRIDGE_NF_CONF"
  return 0
}

live=$(bridge_nf_live)
read -r boot boot_file <<<"$(bridge_nf_boot)"
if [ "$live" = 0 ] || [ "$boot" = 0 ]; then
  if [ "$live" = 0 ]; then
    why="net.bridge.bridge-nf-call-iptables is 0, so pods can't reach cluster DNS (agents can't resolve api.anthropic.com)"
  else
    why="$boot_file sets net.bridge.bridge-nf-call-iptables=0; whenever sysctl.d is reapplied, pods lose cluster DNS"
  fi
  [ "$boot" = 0 ] && [ "$live" = 0 ] && why="$why. It comes from $boot_file"
  fix="Set it (and the ip6tables one) to 1 now and in $BRIDGE_NF_CONF. This sends traffic on every bridge on this host, VMs' included, through iptables"
  if [ "$ONLY_LOOP" = 1 ]; then
    printf '\033[33mwarning: %s.\n  Rerun ./install.sh without --only-loop to fix it.\033[0m\n' "$why" >&2
  else
    step "Bridge netfilter"
    note "$why."
    note "Fix: $fix."
    reply=n
    if interactive; then read -rp "  Apply this? [y/N] " reply; fi
    case "$reply" in
      y|Y|yes|Yes) do_bridge_nf ;;
      *) printf '\033[33m    Skipped. Sandboxes will have no DNS until you run:\n      sudo sysctl -w net.bridge.bridge-nf-call-iptables=1 net.bridge.bridge-nf-call-ip6tables=1\n    (and fix %s)\033[0m\n' "${boot_file:-the sysctl.d file}" ;;
    esac
  fi
fi

# ── Cluster──────────────────────────────────────────────────────────────────
step "Checking the cluster"
if ! cluster_reachable; then
  if k3s_installed; then
    die "kubectl can't reach k3s with KUBECONFIG=$KUBECONFIG. Rerun ./install.sh without --only-loop to set that up."
  fi
  die "k3s isn't installed. Run ./install.sh without --only-loop first."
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
  kubectl -n loop-infra rollout status deploy/zot --timeout=300s >/dev/null
  kubectl -n loop-infra rollout status deploy/buildkitd --timeout=300s >/dev/null
fi

# GPUs: no device plugin. Pods get them like Docker's --gpus: the NVIDIA runtime
# (RuntimeClass nvidia, set up by k3s when it finds nvidia-container-toolkit)
# exposes what NVIDIA_VISIBLE_DEVICES names. k3s creates the RuntimeClass even
# without the toolkit, so check it for real: run nvidia-smi in a pod.
GPU_COUNT=0
if [ "$ONLY_LOOP" = 0 ] && has_gpu; then
  step "NVIDIA GPU"
  gpus=$(nvidia-smi -L | grep -c '^GPU ')
  command -v nvidia-container-runtime >/dev/null || die "found $gpus NVIDIA GPU(s) but not nvidia-container-toolkit; rerun ./install.sh to install it.
  Or install without GPU support: LOOP_NO_GPU=1 ./install.sh"
  gpu_check() { # → 0 when nvidia-smi works in a pod; sets $why otherwise
    kubectl -n loop-infra delete pod gpu-check --ignore-not-found --wait=true >/dev/null
    kubectl -n loop-infra apply -f - >/dev/null <<'POD'
{"apiVersion": "v1", "kind": "Pod", "metadata": {"name": "gpu-check", "namespace": "loop-infra"},
 "spec": {"restartPolicy": "Never", "runtimeClassName": "nvidia",
  "containers": [{"name": "gpu-check", "image": "docker.io/library/ubuntu:24.04", "command": ["nvidia-smi", "-L"],
   "env": [{"name": "NVIDIA_VISIBLE_DEVICES", "value": "all"}, {"name": "NVIDIA_DRIVER_CAPABILITIES", "value": "utility"}]}]}}
POD
    for _ in $(seq 90); do # up to 3 min, mostly the image pull
      case "$(kubectl -n loop-infra get pod gpu-check -o jsonpath='{.status.phase}')" in Succeeded|Failed) break ;; esac
      # A missing or broken runtime doesn't fix itself; don't wait it out.
      kubectl -n loop-infra get events --field-selector involvedObject.name=gpu-check,reason=FailedCreatePodSandBox -o name | grep -q . && break
      sleep 2
    done
    local out; out=$(kubectl -n loop-infra logs gpu-check 2>/dev/null || true)
    why=$( { printf '%s\n' "$out"; kubectl -n loop-infra get events --field-selector involvedObject.name=gpu-check \
      -o jsonpath='{range .items[*]}{.message}{"\n"}{end}'; } | grep . | tail -1 || true)
    kubectl -n loop-infra delete pod gpu-check --ignore-not-found >/dev/null
    grep -q '^GPU ' <<<"$out"
  }
  if ! gpu_check; then
    # The usual cause: the toolkit was installed after k3s started, and k3s only
    # registers the NVIDIA runtime at startup.
    if grep -q 'no runtime for "nvidia"' <<<"$why"; then
      step "Restart k3s so it registers the NVIDIA runtime (it was started before nvidia-container-toolkit was installed)"
      if interactive; then
        read -rp "  Go ahead? [Y/n] " reply
        case "$reply" in ''|y|Y|yes|Yes) ;; *) die "GPU support needs that restart. Or install without it: LOOP_NO_GPU=1 ./install.sh" ;; esac
      fi
      do_restart_k3s
      wait_for_cluster
      gpu_check || die "a pod with the nvidia runtime still couldn't use the GPU:
    $why
  Or install without GPU support: LOOP_NO_GPU=1 ./install.sh"
    else
      die "a pod with the nvidia runtime couldn't use the GPU:
    $why
  Or install without GPU support: LOOP_NO_GPU=1 ./install.sh"
    fi
  fi
  GPU_COUNT=$gpus
  note "$gpus GPU(s), shared by every sandbox and by stacks that reserve them"
fi

if [ ! -x "$BUILDCTL" ]; then
  step "Downloading buildctl"
  mkdir -p "$REPO/bin"
  curl -fsSL "https://github.com/moby/buildkit/releases/download/v0.35.2/buildkit-v0.35.2.linux-$(dpkg --print-architecture 2>/dev/null || echo amd64).tar.gz" \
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
  for k in ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY COPILOT_GITHUB_TOKEN; do
    v=$(env_value "$k"); if [ -n "$v" ]; then agent_env+=(--from-literal="$k=$v"); fi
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
      # Swap the Dockerfile's ubuntu for a copy pointed at the mirror (a
      # named-context override, by exactly its FROM), without editing the
      # Dockerfile.
      tmp=$(mktemp -d)
      UBUNTU=$(awk '$1 == "FROM" { print $2; exit }' "$REPO/inner-container/Dockerfile")
      printf 'FROM %s\nRUN sed -i "s|http://archive.ubuntu.com/ubuntu|%s|g; s|http://security.ubuntu.com/ubuntu|%s|g" /etc/apt/sources.list.d/ubuntu.sources\n' \
        "$UBUNTU" "$LOOP_APT_MIRROR" "$LOOP_APT_MIRROR" > "$tmp/Dockerfile"
      MIRRORED=$(build "$PREFIX/ubuntu-mirrored:24.04" "$tmp" "$tmp" Dockerfile) || exit 1
      rm -rf "$tmp"
      extra=(--opt "context:$UBUNTU=docker-image://$MIRRORED")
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
