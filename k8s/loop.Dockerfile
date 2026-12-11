# syntax=docker/dockerfile:1
# Loop's image. Built by install.sh / dev.sh with the cluster's BuildKit, with
# the repo root as the context. There's no container runtime in here:
# sandboxes and stacks are pods, created with kubectl through Loop's
# ServiceAccount.
#
# Base images are pinned by digest and tools by version, so a build gives the
# same thing everywhere and updates are commits. A tag's digest now:
#   docker buildx imagetools inspect node:22-bookworm-slim --format '{{.Manifest.Digest}}'

# Standalone docker-compose, used only as the compose parser (`config`).
FROM scratch AS compose-amd64
ADD --chmod=755 --checksum=sha256:33b208d7e76639db742fae84b966cc01dacae58ca3fc4dabbc907045aefdf0c4 \
    https://github.com/docker/compose/releases/download/v5.1.4/docker-compose-linux-x86_64 /docker-compose
FROM scratch AS compose-arm64
ADD --chmod=755 --checksum=sha256:d4fb48b72857810314d3ee77123c89954101844efa4788031221f4c370495946 \
    https://github.com/docker/compose/releases/download/v5.1.4/docker-compose-linux-aarch64 /docker-compose
ARG TARGETARCH
FROM compose-${TARGETARCH} AS compose

# kubectl within one minor version of the cluster (k3s v1.37).
FROM registry.k8s.io/kubectl:v1.37.4 AS kubectl
FROM moby/buildkit:v0.35.2 AS buildkit

FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS frontend-builder
WORKDIR /build
COPY frontend/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY frontend/ ./
RUN npm run build

# node-pty is a native module: build it with the toolchain, ship without it.
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS backend-builder
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY backend/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
# git: clones, commits and pushes run in Loop itself. tmux: terminalMode=tmux.
# util-linux: flock, shared by two sessions building the same sandbox image.
RUN apt-get update && apt-get install -y --no-install-recommends git tmux ca-certificates util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY --from=compose /docker-compose /usr/local/bin/docker-compose
COPY --from=kubectl /bin/kubectl /usr/local/bin/kubectl
COPY --from=buildkit /usr/bin/buildctl /usr/local/bin/buildctl

WORKDIR /app
COPY --from=backend-builder /app/node_modules ./node_modules
COPY backend/package*.json ./
COPY backend/src ./src
COPY backend/tmux.conf ./
COPY --from=frontend-builder /build/dist ./public

ENV GIT_CONFIG_GLOBAL=/claudeconfig/gitconfig \
    HOME=/root
EXPOSE 9876
CMD ["node", "src/server.js"]
