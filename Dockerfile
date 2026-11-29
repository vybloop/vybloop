# syntax=docker/dockerfile:1
# Standalone docker-compose binary, checksum-pinned per architecture.
FROM scratch AS compose-amd64
ADD --chmod=755 --checksum=sha256:33b208d7e76639db742fae84b966cc01dacae58ca3fc4dabbc907045aefdf0c4 \
    https://github.com/docker/compose/releases/download/v5.1.4/docker-compose-linux-x86_64 /docker-compose
FROM scratch AS compose-arm64
ADD --chmod=755 --checksum=sha256:d4fb48b72857810314d3ee77123c89954101844efa4788031221f4c370495946 \
    https://github.com/docker/compose/releases/download/v5.1.4/docker-compose-linux-aarch64 /docker-compose
ARG TARGETARCH
FROM compose-${TARGETARCH} AS compose

FROM node:20-alpine AS frontend-builder
WORKDIR /build
COPY frontend/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY frontend/ ./
RUN npm run build

# Supplied by docker-compose.yml (additional_contexts), which builds podman/ first.
FROM podman-base
USER root

RUN apt-get update && apt-get install -y nodejs npm python3 python3-pip build-essential tmux catatonit \
    && pip3 install --break-system-packages podman-compose \
    && rm -rf /var/lib/apt/lists/*

# The reference compose parser, used only as `docker-compose config` to
# normalize compose files for the k8s runtime's translator (and the "will this
# run on k3s?" manifest preview). It never talks to a daemon.
COPY --from=compose /docker-compose /usr/local/bin/docker-compose

WORKDIR /app
COPY backend/package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev
COPY backend/src ./src
COPY backend/tmux.conf ./
COPY --from=frontend-builder /build/dist ./public
COPY inner-container/ ./inner-container/
COPY start.sh app-entrypoint.sh ./
RUN chmod +x start.sh app-entrypoint.sh && chown -R poduser:poduser /app

EXPOSE 9876
ENTRYPOINT ["/app/app-entrypoint.sh"]
CMD ["/app/start.sh"]
