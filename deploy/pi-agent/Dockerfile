# Pi agent bridge container (deploy/SPEC.md "Pi Agent Sidecar Contract").
#
# Build context must be the REPOSITORY ROOT (pnpm workspace + lockfile):
#   docker build -f deploy/pi-agent/Dockerfile -t ai-proxy-hub-pi-agent .
#
# The image runs the private /turn + /health bridge as PID 1 under the
# unprivileged `node` user with NO runtime package installation. Root exists
# only to install/build; the runtime stage copies the `pnpm deploy` output.
# The operator mounts a read-only rootfs + bounded tmpfs, drops capabilities,
# and publishes no host port (see deploy/SPEC.md). The checked-in pi-web-access
# config is baked at /etc/pi-agent/web-search.json and materialized into the
# writable PI_CODING_AGENT_DIR (/tmp/pi-agent) by the image entrypoint.

# ─── Shared dependency installation ─────────────────────────────────────────
FROM node:22-slim AS dependencies

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.27.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY deploy/pi-agent/package.json ./deploy/pi-agent/
COPY shared/agent-contract/package.json ./shared/agent-contract/
# The root prepare lifecycle needs this script even without a Git checkout.
COPY scripts/install-system-tools.cjs ./scripts/install-system-tools.cjs
RUN pnpm install --frozen-lockfile

# The bridge imports the shared Agent contract, so its generated entries must be
# on disk after install; the manifest copy above only registers the package in
# the workspace. Placed after install so the dependency layer stays cached, and
# in this stage so both the compile and production stages see the code.
COPY shared/agent-contract ./shared/agent-contract

# ─── TypeScript compilation ─────────────────────────────────────────────────
# This stage keeps dev dependencies and is independent of production pruning.
FROM dependencies AS compile
COPY deploy/pi-agent ./deploy/pi-agent
RUN pnpm --filter @hub/pi-agent build

# ─── Production dependencies ────────────────────────────────────────────────
# Keep this stage dependent only on manifests/config, not Pi source. Building
# the flattened production dependency tree is relatively expensive, so source
# changes should never invalidate it.
FROM dependencies AS production
COPY deploy/pi-agent/config ./deploy/pi-agent/config
RUN CI=true pnpm --filter @hub/pi-agent deploy --legacy --prod /app/pideploy

# Runtime needs installed code, not vendored package docs, examples, test
# fixtures, source maps, or demo videos. Keep the bridge's own dist source maps
# for actionable production stack traces.
RUN find /app/pideploy/node_modules -type d \( \
      -name docs -o -name examples -o -name test -o -name tests \
    \) -prune -exec rm -rf '{}' + \
    && find /app/pideploy/node_modules -type f \( \
      -name '*.map' -o -name '*.mp4' \
    \) -delete

# ─── Runtime stage ──────────────────────────────────────────────────────────
FROM node:22-slim AS runtime

ENV NODE_ENV=production \
    # Writable agent dir (compose mounts a tmpfs at /tmp): the Pi SDK
    # persists ${PI_CODING_AGENT_DIR}/auth.json on AgentSession creation and
    # pi-web-access reads ${PI_CODING_AGENT_DIR}/web-search.json from here.
    # The baked /etc/pi-agent/web-search.json is materialized into this dir
    # by docker-entrypoint.sh at container start (a read-only rootfs at
    # /etc/pi-agent would make every turn fail with EACCES).
    PI_CODING_AGENT_DIR=/tmp/pi-agent

WORKDIR /app

# Self-contained bridge: dist/, prod node_modules/, package.json, and the
# checked-in locked-down pi-web-access config (read-only at runtime).
COPY --chown=node:node --from=production /app/pideploy ./pideploy
COPY --chown=node:node --from=compile /app/deploy/pi-agent/dist ./pideploy/dist
COPY --chown=node:node --from=production /app/pideploy/config/pi-web-access.config.json /etc/pi-agent/web-search.searxng.json
COPY --chown=node:node --from=production /app/pideploy/config/pi-web-access.exa.config.json /etc/pi-agent/web-search.exa.json
COPY deploy/pi-agent/docker-entrypoint.sh /usr/local/bin/pi-agent-entrypoint.sh
RUN chmod +x /usr/local/bin/pi-agent-entrypoint.sh

# Non-root, read-only FS, no privileges. /tmp is a bounded tmpfs mount.
USER node

# Catch restrictive checkout/deploy file modes before the image is published.
RUN node --input-type=module -e "await import('node:fs').then(fs => fs.readFileSync('./pideploy/package.json'))"

EXPOSE 4317

# Lightweight health check: HTTP GET /health only. No vLLM or SearXNG call.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:4317/health', r => process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/pi-agent-entrypoint.sh"]
CMD ["node", "--enable-source-maps", "pideploy/dist/main.js"]
