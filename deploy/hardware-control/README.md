# Hardware Runtime Configuration (Monitor + Control)

One runtime file configures both hardware capabilities of the Hardware Control
Panel. Telemetry topology and control origins describe the same fleet through
two capabilities, so they are never kept in two directories that can disagree
about which hosts exist.

Configuration and tokens are instance-owned under
`.runtime/hardware-control/` (git-ignored, never baked into the image) and are
mounted read-only at `/run/hardware-control` in the Hub container.

## Layout

```text
.runtime/hardware-control/
  config.json            # copy of config.example.json, adjusted per instance
  tokens/
    monitor/<target-id>.token   # read-only telemetry agent token
    control/<target-id>.token   # mode-controller token
```

`config.json` has two independently optional sections:

- `monitor`: fleet topology — ordered `groups` and `targets`, agent origins,
  token file paths, filesystem selection, and endpoint-id bindings.
- `control`: fixed host-controller origins for mode transitions.

A section is enabled by its own presence; a file with one section configures
only that capability, and a missing file disables both. `config.json` must
never contain token values themselves. Monitor and control tokens stay
separate secrets because they authenticate different agents with different
permissions.

Retired shapes fail at startup rather than silently disabling a capability:
top-level `groups`/`targets` (the pre-merge single-capability file) and an
unknown section name.

## Setup on a Hub instance

The Hub image runs as `USER node` (UID 1000), so every file under the mount
must be readable by UID 1000: `config.json` is `0644` (no secrets) and each
token file is `0600` owned by UID 1000.

```bash
cd <instance-dir>
mkdir -p .runtime/hardware-control/tokens/monitor .runtime/hardware-control/tokens/control
install -m 0644 $(git rev-parse --show-toplevel)/deploy/hardware-control/config.example.json \
  .runtime/hardware-control/config.json

# Monitor: one token per monitored target, matching that host's agent env.
for target in rebecca spark spark2; do
  openssl rand -hex 32 > ".runtime/hardware-control/tokens/monitor/${target}.token"
  chmod 0600 ".runtime/hardware-control/tokens/monitor/${target}.token"
done

# Control: one token per host controller. Register the same string in the
# host agent's token file; instances that may control the same host share it,
# because a host controller authenticates with a single token.
for target in rebecca spark2; do
  openssl rand -hex 32 > ".runtime/hardware-control/tokens/control/${target}.token"
  chmod 0600 ".runtime/hardware-control/tokens/control/${target}.token"
done
chown -R 1000:1000 .runtime/hardware-control
```

Delete the section you do not need when a panel is not wanted. Register the
matching token on each host agent
([`../hardware-monitor-agent/README.md`](../hardware-monitor-agent/README.md),
[`../hardware-control-agent/README.md`](../hardware-control-agent/README.md)),
then restart the Hub container: both sections load once at startup. The
Realtime view should then report targets as `fresh`.

The Sailor reference config reaches the monitor agents on visitor ports
`18192`-`18194`; the former control visitors `18195` (Rebecca) and `18196`
(Spark 2 head) are retired: the Hub now reaches every host controller through
the device-compat headscale hub-link ([`../hardware-control-agent/README.md`](../hardware-control-agent/README.md),
[`../../docs/spec/61-device-compat.md`](../../docs/spec/61-device-compat.md)).
Each host controller binds `127.0.0.1:8192`. Never expose these ports publicly
and never reuse a monitor token for control.

## Checking an instance, and adding control later

Every deployment path runs `deploy/scripts/verify-hardware-control.cjs` inside
the running Hub container. It reads the same sections and status path the Admin
panel uses, so it reports what the panel will show: telemetry configured with
no `control` section fails, and a configured controller that is unreachable
fails. An instance that intentionally does not control modes opts out with
`--allow-missing-control`.

Because the runtime directory is instance-owned, no deploy step creates it and
no deploy step copies it between instances. That is how Production ended up on
the same release as Preview with the mode switch absent: Preview was configured
for control when the feature landed, Production never was, and the legacy-layout
migration had no `control` file to fold there.

To add control to an instance that already has `monitor`, add the `control`
section from `config.example.json` plus one token per target under
`tokens/control/`, then restart the Hub container. A host controller
authenticates with a single token, so when two instances are both allowed to
control the same host they must **share** that host's token: copy the existing
one rather than generating a new one, or the instance that registered the old
value starts failing with `401`.

## Binding targets to self-host endpoints

Each monitor target may carry an optional `endpoints` array of self-host
endpoint ids (lowercase alphanumerics and hyphens, at most 64 characters, or
`device-compat:<lowercase UUID>`). The ids come from the Hub's live endpoint
registry: the LLM catalog page manages the endpoints, and
`GET /admin/api/providers/self-host/endpoints` lists their ids. When several physical
nodes serve one endpoint (a vLLM cluster), list the same id under every
target that serves it, so the endpoint's Admin tab shows all of those devices.

Rules: an id that no longer exists in the registry is tolerated and simply
produces no tab; an id outside the stable-id format fails Hub startup like
any other configuration error; the legacy `SELF_HOST_BASE_URL` environment
endpoint has no stable id and therefore cannot be bound (Fleet-only view).

An enrolled Compat endpoint automatically appears in the hardware card when its
Tailnet origin exactly matches one configured monitor target; see the
[hardware binding contract](../../docs/spec/24-hardware-monitor.md#deployment-configuration).
Use explicit IDs only when the device is reached through a different monitor origin.

## Monitoring a containerized (Docker) endpoint

For endpoints that run as a `docker compose` stack (for example vLLM), run
the agent as an unprivileged sidecar container next to the service instead
of the systemd unit. The Hub side is identical: create the per-target token
file, add the target with the `baseUrl` of the mapped visitor port, add the
`endpoints` binding, and restart the Hub container. The compose snippet, the
agent image build, and how the container reads host information are
documented in [`../hardware-monitor-agent/README.md`](../hardware-monitor-agent/README.md)
(section "Docker sidecar form").

## Migrating a pre-merge instance

Instances created before the merge keep two directories:

```text
.runtime/hardware-monitor/config.json   # top-level groups/targets
.runtime/hardware-monitor/tokens/
.runtime/hardware-control/config.json   # top-level targets only
```

The Hub reads both capabilities from `hardware-control/config.json`, so the
legacy shape fails at startup rather than silently disabling a capability.
Fold the old files into the merged one with the checked-in migration:

```bash
python3 deploy/hardware-control/migrate-legacy-layout.py <instance-dir>/.runtime --dry-run
python3 deploy/hardware-control/migrate-legacy-layout.py <instance-dir>/.runtime
```

It is additive on purpose: it copies tokens into
`hardware-control/tokens/{monitor,control}/` and rewrites each `tokenFile` to
the merged path, but leaves the legacy monitor config and tokens in place. A
Hub image built before the merge still reads them, so the runtime directory can
be migrated ahead of the image and either side can roll back independently.
Rerunning the script is a no-op.

Once an instance runs an image with the merged reader, the legacy directory and
any pre-merge top-level token files are dead: the compose mount is
`hardware-control` only, so nothing reads them. Remove them after archiving a
copy, because on an instance that predates the merge those are the only copies
of the original tokens. Confirm the archived monitor tokens match
`tokens/monitor/` first, then delete `.runtime/hardware-monitor` and any
`tokens/<target>.token` sitting directly under `tokens/`.

The migration runs as the UID that owns the runtime directory. On an instance
whose `.runtime/hardware-control` is root-owned (the Sailor preview layout),
run it with `sudo -n` and then restore ownership: `tokens` and its
subdirectories stay mode `0700`, token files `0600`, `config.json` `0644`.

After migrating, remove the retired `HARDWARE_MONITOR_CONFIG_FILE` and
`HARDWARE_MONITOR_RUNTIME_DIR` keys from the instance `.env`; the merged reader
ignores them, and keeping them describes a layout that no longer exists.

## Backup and restore

`.runtime/hardware-control` is part of the instance directory, so production
backups and the production deployment candidate copy preserve it. Preview data
refresh purges only `server/data` and must leave `.runtime` untouched. Preview
and production keep independent files; only a shared host-controller token is
shared deliberately.

## Matrix private instance

Matrix uses the transport contract in the owner spec's
[Deployment Configuration](../../docs/spec/24-hardware-monitor.md#deployment-configuration).
Its instance-owned `docker-compose.matrix.yml` includes the
`hardware-monitor-visitors` service, whose listener ports feed both sections of
`config.json`. The separate transport secret
`.runtime/hardware-monitor-transport/frpc.toml` is mode `0600`, outside the
Hub's read-only mount. Keep both runtime paths and the Matrix override when
redeploying; `deploy-matrix-local.sh` already preserves them.

After initial setup, start the visitor service with the same Compose file set
as the Matrix deploy script, then restart only the Hub to load its topology.
Verify `/admin/api/hardware/topology` reports every configured target and
`/admin/api/hardware/status` reports fresh independently sampled targets.
Bind Rebecca to Matrix's Strata endpoint id and both Spark nodes to Matrix's
shared TensorFold endpoint id; do not copy endpoint ids or runtime directories
from another instance.
