# Hermetic Fleet Pi image E2E: NOTHING is taken from the host machine.
# Pi, the gateway dependencies and the hub runtime are all installed fresh
# inside this image, then the full device chain is exercised in one container.
FROM node:22-bookworm

# Toolchain for gateway's native node-pty build.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

# The real Pi, installed from the npm registry into this clean environment.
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

COPY . .
