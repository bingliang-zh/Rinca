# ─── Build stage ────────────────────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS fleet-gateway-build
WORKDIR /src
COPY go.mod go.sum ./
COPY cmd/hub-fleet-gateway ./cmd/hub-fleet-gateway
COPY internal ./internal
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    set -eu; mkdir -p /fleet-gateway-binaries; \
    pids=""; \
    for target in darwin/arm64 darwin/amd64 linux/arm64 linux/amd64 windows/amd64; do \
      os=${target%/*}; arch=${target#*/}; suffix=; \
      if [ "$os" = windows ]; then suffix=.exe; fi; \
      (CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags='-s -w' \
        -o "/fleet-gateway-binaries/hub-fleet-gateway-$os-$arch$suffix" ./cmd/hub-fleet-gateway) & \
      pids="$pids $!"; \
    done; \
    for pid in $pids; do wait "$pid"; done

FROM node:22-slim AS build

WORKDIR /app

# pnpm via corepack (bundled with Node 22)
RUN corepack enable && corepack prepare pnpm@10.27.0 --activate

# 1) Install workspace deps (root + server + shared/agent-contract + proto +
# web/{shared,app,admin}). pnpm derives the workspace root from
# pnpm-workspace.yaml, so every workspace package needs its manifest copied here
# or the install fails. `shared/agent-contract` is a runtime dependency of the
# server, so it must be in the workspace AND in the pruned production tree.
# `proto` holds generated hardware wire contracts; its generated CommonJS
# payload is copied before the server build and is deployed as a workspace
# production dependency.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Frozen protocol test double of the retired Node gateway (e2e only; spec 63).
COPY e2e/vendor/hub-fleet-gateway-legacy/package.json ./e2e/vendor/hub-fleet-gateway-legacy/
COPY server/package.json ./server/
COPY shared/agent-contract/package.json ./shared/agent-contract/
COPY proto/package.json ./proto/
COPY web/shared/package.json ./web/shared/
COPY web/app/package.json    ./web/app/
COPY web/admin/package.json  ./web/admin/
# The root prepare lifecycle needs this script even without a Git checkout.
COPY scripts/install-system-tools.cjs ./scripts/install-system-tools.cjs
RUN pnpm install --frozen-lockfile

# 2) Build the two SPAs (output: /app/public/{app,admin}). Copy
#    only the server-owned browser-safe setup modules needed by the UI here;
#    unrelated server changes should not invalidate the web bundle layer.
COPY server/src/claudeCodeSetup.ts server/src/codexSetup.ts server/src/paths.ts server/src/modelCapabilityRegistry.ts server/src/providerTypes.ts server/src/pingTypes.ts server/src/settingsPatch.ts ./server/src/
COPY app-metadata.json ./app-metadata.json
# The SPAs compile against the shared Agent contract, so its generated entries
# must be on disk for both this bundle step and the server build below; the
# manifest copy above only registers the package in the workspace.
COPY shared ./shared
COPY web ./web
RUN pnpm -r --filter './web/*' --if-present run build:container

# 3) Build the server (output: /app/server/dist)
# Copy the complete server only after the web bundle step so backend-only
# changes can reuse the cached SPA bundle.
COPY hub-fleet-gateway ./hub-fleet-gateway
COPY server ./server
# Run the same lint gate used by local development and root builds.
COPY scripts ./scripts
RUN pnpm run lint
# The generated contract is checked in, but is not part of the dependency-only
# install layer above.
COPY proto/gen ./proto/gen
RUN cd server && ./node_modules/.bin/tsc && ./node_modules/.bin/tsc -p tsconfig.protocol.json

# 4) Deploy server with only its prod deps into a self-contained directory.
#    `pnpm deploy` flattens the workspace package + prod dependencies into
#    /app/runtime-package with a regular node_modules/ tree (no symlinks), which is
#    exactly what we want to copy into the runtime image.
RUN CI=true pnpm --filter @hub/server deploy --legacy --prod /app/runtime-package

# 5) Prove the production payload is readable before it can be published.
#    `pnpm deploy` copies the checkout's file modes, and the deploy script checks
#    out under a restrictive umask, so a mode regression ships an image the Hub
#    (uid 1000, never root) cannot read. 2026-11-04: an unreadable
#    @hub/agent-contract crash-looped preview with MODULE_NOT_FOUND. `chmod`
#    restores readability for everything and the check then runs AS UID 1000,
#    because `test -r` as root passes on anything.
COPY --chmod=644 deploy/scripts/check-image-payload-readable.cjs ./check-payload.cjs
RUN chmod -R a+rX /app/runtime-package \
    && cd /app/runtime-package \
    && node /app/check-payload.cjs --root /app/runtime-package --uid 1000 \
         --dir node_modules --file dist/server.js --file package.json \
         --module @hub/agent-contract


# ─── Optional single-container SearXNG bundle stage ─────────────────────────
# Opt-in build that puts SearXNG and the Hub in ONE image (see
# docker-compose.searxng-bundle.yml and docs/spec/22 "Single-container
# bundle"). This is NOT the default: it reuses the `build` stage above, then
# layers the Hub runtime onto the official SearXNG image. The `runtime` stage
# below stays the last stage so a plain `docker build .` keeps producing the
# lean Hub-only image; the bundle is selected explicitly via
# `docker build --target searxng-runtime .` (or the compose override file).
#
# Differences vs the Hub-only runtime stage:
#   * Base is the official SearXNG image (Void Linux, glibc) which already
#     ships Python 3.14 + granian + the SearXNG app; it has NO Node, so we
#     bring Node 22 in from node:22-slim (glibc, verified to run here).
#   * The Hub runs as uid 1000 (the `node` uid in node:22-slim), SearXNG runs
#     as uid 977 (`searxng`). The combined entrypoint drops privileges to both.
#   * SearXNG stays private: compose never publishes :8080 to the host; only
#     the Hub process (127.0.0.1) and the private Compose network reach it.
FROM ghcr.io/searxng/searxng@sha256:11a9b34cdc0b1ec2b991470a2762ecb5a1a531898289fb51dcd015260450729e AS searxng-runtime

# Node 22 from the official image (glibc build runs fine on the SearXNG base).
COPY --from=node:22-slim /usr/local /usr/local

ENV NODE_ENV=production \
    PATH="/usr/local/bin:${PATH}" \
    # SearXNG listens on the Hub container for the pi-agent bridge (private
    # Compose network only; never published to the host in compose).
    SEARXNG_PORT=8080 \
    GRANIAN_HOST=0.0.0.0 \
    GRANIAN_PORT=8080

WORKDIR /app/server

# Self-contained server bundle: dist/, node_modules/, package.json, src/ (for setup).
COPY --from=build /app/runtime-package/dist          ./dist
COPY --from=build /app/runtime-package/node_modules  ./node_modules
COPY --from=build /app/runtime-package/package.json  ./package.json
COPY --from=build /app/runtime-package/src           ./src
# SPAs served by Express live one level up at /app/public.
COPY --from=build /app/public               /app/public
COPY --from=build /app/hub-fleet-gateway  /app/hub-fleet-gateway
COPY --from=fleet-gateway-build /fleet-gateway-binaries /app/fleet-gateway-binaries
ENV HUB_FLEET_GATEWAY_BUNDLED_DIR=/app/fleet-gateway-binaries
COPY --from=build --chmod=644 /app/app-metadata.json /app/app-metadata.json

COPY --from=build /app/server/engine/ ./engine/

# Hub command entrypoint + SearXNG config + bundle supervisor.
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY deploy/searxng/settings.yml /etc/searxng/settings.yml
COPY deploy/searxng/docker-entrypoint-bundle.sh /usr/local/bin/docker-entrypoint-bundle.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-entrypoint-bundle.sh \
    # The Hub runs as uid 1000 and reads its whole payload; keep it readable
    # even if the build context carried restrictive modes.
    && chmod -R a+rX /app/server /app/public /app/app-metadata.json \
    # Only the Hub data dir needs to be writable by uid 1000.
    && mkdir -p /app/server/data /var/cache/searxng \
    && chown 1000:1000 /app/server/data \
    # SearXNG runtime dirs are owned by the `searxng` uid (977).
    && chown -R 977:977 /var/cache/searxng /etc/searxng

# Prove the payload before publishing, as the uid the bundled Hub drops to.
# SearXNG has no `node` user, so the check switches uid explicitly.
COPY --from=build --chmod=644 /app/check-payload.cjs /app/check-payload.cjs
RUN node /app/check-payload.cjs --root /app/server --uid 1000 \
      --dir node_modules --file dist/server.js --file package.json --file engine/enroll.sh \
      --file /app/app-metadata.json --module @hub/agent-contract \
      --module @hub/proto/gen/hub/hardware/monitor/v1/snapshot_pb \
      --module @hub/proto/gen/hub/hardware/control/v1/control_pb

# Runs as the official image default (root) so the entrypoint can chown and
# drop privileges; Hub runs as uid 1000, SearXNG as uid 977.
EXPOSE 4000 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:4000/health', r => process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint-bundle.sh"]

# ─── Runtime stage ──────────────────────────────────────────────────────────
FROM node:22-slim AS runtime

ENV NODE_ENV=production

WORKDIR /app/server

# Self-contained server bundle: dist/, node_modules/, package.json, src/ (for setup).
COPY --from=build /app/runtime-package/dist          ./dist
COPY --from=build /app/runtime-package/node_modules  ./node_modules
COPY --from=build /app/runtime-package/package.json  ./package.json
COPY --from=build /app/runtime-package/src           ./src
# SPAs served by Express live one level up at /app/public.
COPY --from=build /app/public               /app/public
COPY --from=build /app/hub-fleet-gateway  /app/hub-fleet-gateway
COPY --from=fleet-gateway-build /fleet-gateway-binaries /app/fleet-gateway-binaries
ENV HUB_FLEET_GATEWAY_BUNDLED_DIR=/app/fleet-gateway-binaries
COPY --from=build --chmod=644 /app/app-metadata.json /app/app-metadata.json

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY --from=build /app/server/engine/ ./engine/
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh \
    # The Hub runs as uid 1000 and reads its whole payload; keep it readable
    # even if the build context carried restrictive modes.
    && chmod -R a+rX /app/server /app/public /app/app-metadata.json

# Run as the built-in unprivileged `node` user.
# Only server/data is writable at runtime. The image payload is read-only for
# the Node process, so avoid recursively chowning the full dependency tree.
RUN mkdir -p /app/server/data && chown node:node /app/server/data

# Last line of defence, as the real runtime user: load the payload the container
# requires at start. Failing here costs a build, failing later costs a deploy.
COPY --from=build --chmod=644 /app/check-payload.cjs /app/check-payload.cjs
USER node
RUN node /app/check-payload.cjs --no-drop \
      --root /app/server --dir node_modules --file dist/server.js --file engine/enroll.sh \
      --file package.json --file /app/app-metadata.json --module @hub/agent-contract \
      --module @hub/proto/gen/hub/hardware/monitor/v1/snapshot_pb \
      --module @hub/proto/gen/hub/hardware/control/v1/control_pb

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:4000/health', r => process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server.js"]
