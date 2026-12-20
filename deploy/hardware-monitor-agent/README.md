# Hardware Monitor Agent

Read-only hardware telemetry agent, defined by
[`docs/spec/24-hardware-monitor.md`](../../docs/spec/24-hardware-monitor.md).
Run one instance per monitored physical host, either as a systemd service
(in the reviewed Sailor deployment: Rebecca, Spark, and Spark 2) or as an
unprivileged Docker sidecar next to a containerized endpoint.

## Endpoint

The agent exposes one versioned, token-authenticated Connect RPC route that the
Hub polls:

```text
POST http://127.0.0.1:8191/hub.hardware.monitor.v1.HardwareMonitorService/GetSnapshot
Authorization: Bearer <per-host token>
```

The served bytes are the contract in
[`docs/spec/24-hardware-monitor.md`](../../docs/spec/24-hardware-monitor.md),
validated with Protovalidate before they leave the process.

There is no shell, arbitrary file access, process/container inventory,
service control, or mutation route. The process needs ordinary read access to
`/proc`, `/sys/class/hwmon`, local mount metadata, and `nvidia-smi`; it does
not need root, Docker access, or Linux capabilities.

## Binding and transport (Sailor deployment)

Agents bind only to `127.0.0.1:8191`. Sailor cannot directly reach the
monitored hosts' 10.x addresses, so each host publishes its local port through
the existing FRP STCP infrastructure onto a visitor port on Sailor's Docker
host gateway:

| Host | Local agent bind | FRP STCP visitor on Sailor | Hub origin |
| --- | --- | --- | --- |
| Rebecca | `127.0.0.1:8191` | `18192` | `http://host.docker.internal:18192` |
| Spark | `127.0.0.1:8191` | `18193` | `http://host.docker.internal:18193` |
| Spark 2 | `127.0.0.1:8191` | `18194` | `http://host.docker.internal:18194` |

Spark runs its own independent FRP client/producer tunnel; it is not reached
through Spark 2, so one node or tunnel failing degrades coverage instead of
suppressing the other. FRP credentials and per-host agent tokens are
deployment secrets and never appear in the repository.

## Install

1. Dedicated unprivileged user (the unit file uses it):

   ```bash
   sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin \
     hardware-monitor
   ```

2. Agent binary. Build it from the repository root for the target host
   architecture; the result is a static binary with no interpreter or shared
   library dependency:

   ```bash
   CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" \
     -o hardware-monitor-agent ./cmd/hardware-monitor-agent
   sudo install -d /opt/ai-proxy-hub/hardware-monitor-agent
   sudo install -o hardware-monitor -g hardware-monitor -m 0755 \
     hardware-monitor-agent \
     /opt/ai-proxy-hub/hardware-monitor-agent/hardware-monitor-agent
   ```

3. Per-host token and env file:

   ```bash
   sudo install -d -o root -g hardware-monitor -m 0750 /etc/ai-proxy-hub
   openssl rand -hex 32 |
     sudo tee /etc/ai-proxy-hub/hardware-monitor-agent.token > /dev/null
   sudo chown root:hardware-monitor /etc/ai-proxy-hub/hardware-monitor-agent.token
   sudo chmod 0640 /etc/ai-proxy-hub/hardware-monitor-agent.token
   ```

   `/etc/ai-proxy-hub/hardware-monitor-agent.env`:

   ```dotenv
   HARDWARE_AGENT_BIND=127.0.0.1
   HARDWARE_AGENT_PORT=8191
   HARDWARE_AGENT_TOKEN_FILE=/etc/ai-proxy-hub/hardware-monitor-agent.token
   HARDWARE_MEMORY_ARCHITECTURE=unified
   ```

   The GB10 Spark nodes use `unified` (system RAM and accelerator share one
   physical pool). Use `host-only` for machines with separate physical pools.

4. Unit and start:

   ```bash
   sudo install -m 0644 hardware-monitor-agent.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now hardware-monitor-agent
   ```

   The unit runs the agent as `hardware-monitor` with `NoNewPrivileges`, a
   restricted system-call surface, and read-only protected paths.

5. On the Hub host, register the same token string in
   `<instance-dir>/.runtime/hardware-control/tokens/monitor/<target-id>.token`
   and add the FRP STCP visitor for the visitor port (see
   [`deploy/hardware-control/README.md`](../hardware-control/README.md)),
   then restart the Hub container.

## Token rotation

Each target has an independent token; rotating one never interrupts the
others.

1. Generate a new token (`openssl rand -hex 32`) on the agent host.
2. Replace the local `HARDWARE_AGENT_TOKEN_FILE` contents and run
   `sudo systemctl restart hardware-monitor-agent`.
3. Replace the matching `<target-id>.token` file in the Hub's
   `.runtime/hardware-control/tokens/monitor/` and restart the Hub container.
4. Verify the target returns to `fresh` in Admin Hardware Monitor.

Short outages during steps 2-4 are acceptable: the Hub keeps the last valid
snapshot and marks the target `stale` until the next successful poll.

## Rollback

- Agent: `sudo systemctl disable --now hardware-monitor-agent` and restore
  the previous binary revision (keep the old file aside before upgrades; e.g.
  `hardware-monitor-agent.bak`). The contract is owned by
  [`docs/spec/24-hardware-monitor.md`](../../docs/spec/24-hardware-monitor.md).
- Hub: restore `.runtime/hardware-control` from a production backup or from
  the pre-change copy, or delete the `monitor` section from its `config.json`
  and restart the Hub to disable monitoring entirely. Stored history under
  `server/data` is untouched by either path.

## Uninstall (complete removal)

To remove the agent completely from one host, run the checked-in
`uninstall.sh` from this directory:

```bash
sudo uninstall.sh --dry-run   # review what would be removed first
sudo uninstall.sh
```

It stops and disables the unit, removes the unit file and its enable link,
removes the `hardware-monitor-agent.token` and `hardware-monitor-agent.env`
files (and `/etc/ai-proxy-hub` only when it becomes empty), removes
`/opt/ai-proxy-hub/hardware-monitor-agent/` (and `/opt/ai-proxy-hub` only
when it becomes empty), and finally removes the dedicated user. It is
idempotent and fails closed while any process still runs as the dedicated
user. It never touches FRP configuration, the Hub instance's
`.runtime/hardware-control` directory, or stored history.

Scope notes:

- Remove the target from the Hub topology config and restart the Hub first,
  or expect the target to show `stale`/`unavailable` in Admin afterwards.
- The host's FRP STCP producer entry is left in place; remove it from that
  host's frpc configuration (and the matching visitor on Sailor) when the
  tunnel is no longer wanted.
- Hub-side removal follows the Rollback steps above: delete the target from
  the `monitor` section of `.runtime/hardware-control/config.json` and remove
  its token under `.runtime/hardware-control/tokens/monitor/`.

## Docker sidecar form (containerized endpoints)

Status: implemented. `Dockerfile` builds the Go binary into a `scratch` image,
and `HARDWARE_AGENT_ROOTFS` re-roots every probe inside the container.

For endpoints deployed as a `docker compose` stack (for example vLLM), run
the agent as an unprivileged sidecar container next to the service instead
of the systemd unit. The Hub side is identical to the systemd form: the same
per-target token file in the Hub's `.runtime/hardware-control/tokens/monitor/`, the
same `baseUrl` scheme, and the same FRP STCP visitor on the endpoint host;
only the host-local listener placement changes.

Build the image from the repository root. The checked-in `Dockerfile` is a
multi-stage build whose runtime stage is `scratch`, so the image ships one
static binary and no interpreter:

```bash
docker build -f deploy/hardware-monitor-agent/Dockerfile \
  -t <your-registry>/ai-proxy-hub-hardware-monitor-agent:<version> .
```

Add a `hw-monitor-agent` service to the endpoint's compose file:

```yaml
  hw-monitor-agent:
    image: <your-registry>/ai-proxy-hub-hardware-monitor-agent:<version>
    environment:
      HARDWARE_AGENT_TOKEN_FILE: /run/hw-agent/token
      HARDWARE_AGENT_ROOTFS: /host           # probe /host/... inside the container
      HARDWARE_MEMORY_ARCHITECTURE: unified   # GB10/unified-memory nodes; host-only elsewhere
    volumes:
      - /:/host:ro                            # read-only host root
      - ./hw-agent/token:/run/hw-agent/token:ro
    ports:
      - "127.0.0.1:<port>:8191"               # host loopback only
    restart: unless-stopped
```

`./hw-agent/token` holds the same token string that is registered in the
Hub's `.runtime/hardware-control/tokens/monitor/<target-id>.token`.

### How the container reads host info

| Signal | How the sidecar sees it |
| --- | --- |
| CPU utilization, load, logical cores, system memory, uptime, boot id | host-global `/proc` counters; no mounts needed |
| local filesystems (mount points, capacity, disk ids) | `/:/host:ro` bind plus `HARDWARE_AGENT_ROOTFS=/host`; the host mount table is read from `/host/proc/1/mountinfo` (the container's own mountinfo shows the container namespace, not the host); `statvfs` runs on `/host/<mount point>` |
| hwmon / NVMe / storage temperatures | `/host/sys/...` inside the same root bind |
| GPU (`nvidia-smi`) | the sidecar needs GPU device access from the platform runtime (for example `--gpus all`); without it the accelerator collector reports its usual unsupported error |

Reported filesystem mount points keep their host paths (the prefix is
removed), so Hub `filesystems` selection and stored series are identical in
both agent forms.

### Reaching the sidecar from the Hub

- Endpoint host with FRP (the current fleet pattern): point that host's
  frpc `stcp` producer at `127.0.0.1:<port>` (the compose `ports` mapping
  above). The Sailor visitor port and the Hub target `baseUrl` work exactly
  as with the systemd agents.
- Endpoint sharing the Hub host: use
  `baseUrl: http://host.docker.internal:<port>`.

### Migrating a systemd host to the sidecar form

Stop the unit first (see Uninstall below), add the sidecar with the same
token and FRP visitor port, then restart the Hub container. The Hub
configuration only needs the optional `endpoints` binding change.

## Test

```bash
go test ./internal/hardwaremonitor/... ./cmd/hardware-monitor-agent/...

# Cross-language contract gate: builds the agent, serves it, and validates the
# bytes against the shared contract and the deployed Hub parser.
pnpm --dir server exec vitest run tests/hardwareAgentContract.test.ts \
  tests/hardwareAgentHubPoll.test.ts
```
