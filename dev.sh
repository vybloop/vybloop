#!/usr/bin/env bash
# Rebuild Loop's image from this checkout and roll it out to an installed k8s
# instance (the inner loop for working on Loop itself). Layers are cached, so a
# change to backend/ or frontend/ source rebuilds only what it touches.
#
#   ./dev.sh [--instance NAME] [--root DIR] [--port PORT]
exec "$(dirname "$0")/install.sh" --only-loop "$@"
