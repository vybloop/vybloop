#!/usr/bin/env bash
# Remove a Loop instance from the cluster: its pods (sandboxes, stacks), Loop
# itself, its namespaces, RBAC and admission policy. Shared infrastructure
# (registry, BuildKit, device plugins) and other instances are left alone.
#
#   ./uninstall.sh --instance NAME [--purge-root DIR]
#
#   --purge-root  also delete DIR/data and DIR/state, the instance's files. Pods
#                 write them as root, so this runs `rm` in a short-lived pod
#                 rather than needing sudo. Refuses anything but a directory
#                 holding data/ (or state/) that this instance used.
set -euo pipefail
export KUBECONFIG=${KUBECONFIG:-$HOME/.kube/config}
INSTANCE=""
PURGE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --instance) INSTANCE=$2; shift 2 ;;
    --purge-root) PURGE=$2; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[ -n "$INSTANCE" ] || { echo "--instance is required" >&2; exit 2; }

if [ -n "$PURGE" ]; then
  PURGE=$(cd "$PURGE" && pwd)
  used=$(kubectl -n "loop-$INSTANCE" get deploy loop -o jsonpath='{.spec.template.spec.volumes[?(@.name=="data")].hostPath.path}' 2>/dev/null || true)
  [ "$used" = "$PURGE/data" ] || { echo "refusing to purge $PURGE: instance \"$INSTANCE\" uses ${used:-nothing} as its data root" >&2; exit 1; }
fi

kubectl delete ns "loop-$INSTANCE-work" --ignore-not-found --wait=true
if [ -n "$PURGE" ]; then
  # Runs in the instance's own namespace (not policy-restricted) before it goes.
  kubectl -n "loop-$INSTANCE" run purge --rm -i --restart=Never --image=docker.io/library/busybox:1.37 \
    --overrides="{\"spec\":{\"automountServiceAccountToken\":false,\"containers\":[{\"name\":\"purge\",\"image\":\"docker.io/library/busybox:1.37\",\"command\":[\"rm\",\"-rf\",\"/purge/data\",\"/purge/state\"],\"volumeMounts\":[{\"name\":\"r\",\"mountPath\":\"/purge\"}]}],\"volumes\":[{\"name\":\"r\",\"hostPath\":{\"path\":\"$PURGE\",\"type\":\"Directory\"}}]}}" >/dev/null
  echo "purged $PURGE/data and $PURGE/state"
fi
kubectl delete ns "loop-$INSTANCE" --ignore-not-found --wait=true
kubectl delete validatingadmissionpolicybinding "loop-$INSTANCE-pods" --ignore-not-found
kubectl delete validatingadmissionpolicy "loop-$INSTANCE-pods" --ignore-not-found
kubectl delete clusterrolebinding "loop-$INSTANCE-nodes" --ignore-not-found
kubectl delete clusterrole "loop-$INSTANCE-nodes" --ignore-not-found
echo "instance \"$INSTANCE\" removed (its images stay in the registry until it's garbage-collected)"
