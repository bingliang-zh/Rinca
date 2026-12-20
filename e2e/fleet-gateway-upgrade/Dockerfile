# Hermetic Gateway download/upgrade E2E: a clean container runs the real hub, the
# real Gateway service and the real packaged updater, and installs through the real
# connect.sh. Nothing is taken from the host machine, and the image is identical to
# the Pi image E2E's so both scenarios share one docker layer cache.
FROM node:22-bookworm

# Toolchain for gateway's native node-pty build.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

# The real Pi, installed from the npm registry into this clean environment: the
# installer's prepare step refuses to swap in a Gateway whose Pi is unusable.
RUN npm install -g @earendil-works/pi-coding-agent

WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@10.27.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY hub-fleet-gateway/package.json ./hub-fleet-gateway/
# Frozen protocol test double of the retired Node gateway (e2e only; spec 63).
COPY e2e/vendor/hub-fleet-gateway-legacy/package.json ./e2e/vendor/hub-fleet-gateway-legacy/
COPY server/package.json ./server/
COPY shared/agent-contract/package.json ./shared/agent-contract/
COPY proto/package.json ./proto/
COPY web/shared/package.json ./web/shared/
COPY web/app/package.json ./web/app/
COPY web/admin/package.json ./web/admin/
COPY scripts/install-system-tools.cjs ./scripts/
RUN pnpm install --frozen-lockfile

# A plain container has no PID 1 systemd, so `systemctl --user` is provided by a
# shim that reads the unit file the Gateway itself wrote and runs its ExecStart.
# That keeps gateway/service-install.js on its real Linux path in this scenario.
COPY e2e/fleet-gateway-upgrade/systemctl-shim.sh /usr/local/bin/systemctl
RUN chmod 755 /usr/local/bin/systemctl

COPY . .
