# Hardware Control Panel Spec

Status: Telemetry implemented on 2026-08-27; fixed-profile mode control
implemented locally. Both agents run the Go contract implementation and speak
the single Connect encoding (see
[Wire Contract, Agent Revision, and Release Gate](#wire-contract-agent-revision-and-release-gate));
the legacy JSON encodings and the Python agents are retired. Host runtime
installation and Preview deployment pending.

This document owns hardware telemetry collection, aggregation, retention,
Admin APIs, and the Admin Hardware Control Panel at `/admin/hardware`. It also
owns fixed-profile Strata and Spark mode control on that page. ComfyUI queue,
job, plugin, and service-operation behavior remains owned by
`22-comfyui-operations-and-plugins.md`. Persistent table definitions remain
owned by `02-storage-db-schema.md`. General Admin layout rules remain owned by
`40-web-admin-clients.md`.

The approved engine-monitoring slots and SparkDash-inspired Realtime device
cards are owned by [`56-sparkdash-companion.md`](./56-sparkdash-companion.md).
Its independent inference sampler leaves the physical telemetry and history
contracts below unchanged. The control agent is a separate mutation boundary;
the read-only Hardware Monitor agent remains read-only.

## Decision Summary

TARGET: Hardware monitoring becomes a standalone, read-only domain instead of
an extension of the ComfyUI Ops agent.

- A small hardware agent runs on every monitored physical host.
- The Hub polls all configured agents in parallel and stores one independently
  timestamped sample per target. For enrolled engine devices
  ([hub-engine-daemon](61-device-compat.md)), the same GetSnapshot request and
  response run as frames over the daemon's persistent Hub-authenticated
  connection instead of a Hub-dialed Bearer endpoint; attempt classification,
  cadence, and availability semantics are identical.
- Static Hub configuration defines the fleet, groups, target display names,
  ordering, agent URLs, and per-target credentials. An agent cannot rename or
  regroup itself.
- The browser talks only to authenticated Hub Admin APIs. It never receives an
  agent URL or token and never contacts a host directly.
- The UI has one shared row of level-one tabs: `Realtime` (default) and
  `History`. Realtime uses `/admin/hardware`; History uses
  `/admin/hardware/history`. Legacy `view` query links are accepted and
  replaced with the matching canonical path.
- The scope and series breakdown are URL-only shareable state; the page
  exposes no scope or series control. The single in-page selector is the
  History `Range` presets, pinned to the top left of the page body in the
  History view only. Every card and chart, including Power and GPU
  utilization, uses the same scope and series state.
- Static configuration can bind each target to self-host endpoint ids; the
  Hub joins those bindings with the live endpoint registry on every read to
  form endpoint views, with no storage or collector changes.
- The agent can additionally run as an unprivileged Docker sidecar next to a
  containerized endpoint service, reading the host through a read-only root
  bind mount; systemd deployments are unchanged.

This split is preferred over extending the ComfyUI Ops agent because the Spark
nodes do not need ComfyUI plugin/container privileges. A generic read-only
agent gives every host the same least-privilege contract and prevents
ComfyUI-specific concepts from leaking back into Hardware Monitor.

### Alternatives Not Chosen

- **Extend the ComfyUI Ops agent**: rejected because it couples Spark hardware
  to a ComfyUI-specific, mutation-capable service and widens its privilege
  boundary.
- **Run SSH or `nvidia-smi` from Hub requests**: rejected because HTTP request
  handlers must not own general remote execution credentials or commands.
- **Let the browser contact each agent**: rejected because it leaks private
  topology/credentials, complicates CORS, and makes aggregation dependent on
  the Admin workstation's network path.
- **Have agents push into the Hub**: deferred because a small fixed fleet is
  simpler to schedule centrally; push would add an ingest authentication,
  replay, and backpressure surface.
- **Add Prometheus/Grafana as a required runtime**: deferred because the
  bounded three-target product view does not justify another required
  datastore and UI. The normalized agent contract can gain an exporter later
  without changing Hardware Monitor semantics.
- **Run the agent as a second process inside the vLLM/endpoint container**:
  rejected because it pollutes third-party images and couples agent lifecycle
  to the service; the sidecar keeps the agent on its own minimal image and
  release cycle.
- **lxcfs or cgroup-v2 metrics in the sidecar**: rejected because host-global
  `/proc` counters already expose correct host CPU, memory, uptime, and boot
  id values inside containers; the remaining host mount/metadata probes are
  covered by the read-only root bind mount without extra dependencies.

## Hardware Control Panel and Mode Control

TARGET: The Admin page and navigation label are **Hardware Control Panel**;
the route remains `/admin/hardware` and the existing Realtime and History
monitoring views remain available.

TARGET: Realtime hardware cards expose agent-reported operating profiles
in their title bars, immediately to the left of the existing hardware status
light. A card or list row displays the control catalog returned for its exact
target ID, including enrollment-generated IDs; devices without a matching
control status do not display a mode switch. Rebecca's catalog includes
**Hybrid** (Basalt + ComfyUI + BreezeTTS), **Basalt**,
**TensorFold**, and **Strata**. The Hybrid
confirmation title is `Switch to Hybrid mode (Basalt + ComfyUI + BreezeTTS)?`.
Spark 2's head card controls the Spark cluster profiles **GLM 5.3** and
**DS V4.1**. The switch reflects the last observed, verified mode, not
the requested mode. Hover/focus explains the observed mode. Clicking opens a
confirmation popover that describes the target profile and effects; a second,
explicit confirmation starts the transition. The shared DoubleConfirmDialog
has only a confirmation button; outside click or Escape dismisses it. While pending, the switch shows
a pending state and rejects duplicate requests. A failure displays safe
diagnostics and then refreshes the observed state; it never optimistically
changes the switch.

TARGET: The browser refreshes control state with the Realtime refresh it
already performs, automatic and manual alike, and once after a mode request is
sent. Control state has no timer of its own; one Realtime cycle collects the
telemetry and the switch's observed profile together, so the page runs a
single clock instead of two. A pending transition is therefore followed on the
Realtime cadence until it leaves pending.

Mode control uses a token-authenticated Connect endpoint on the legacy
standalone agents, or control frames over the persistent connection of an
enrolled [hub-engine-daemon](61-device-compat.md) (63). The Hub proxies
selections from the device's catalog, with a legacy enum fallback, to fixed
per-host origins or the daemon's connection. The browser never receives agent
origins or tokens. Control
routes expose status and mode transitions only; no shell, arbitrary path,
unit name, container name, or command input is accepted. A per-host lock
serializes transitions, and operation state survives agent restarts.

Rebecca's exclusive Strata transition stops the named `comfyui` container,
waits for its GPU allocations to be released, sets Strata's free-VRAM reserve
to 12,288 MiB (12 GiB) for background GPU services, restarts Strata, and
verifies its health and loaded model before reporting success. Strata can use
the remaining VRAM. The Basalt hybrid transition never rewrites the engine's
configuration: it stops Strata for the shared upstream port, starts and
verifies Basalt with the configuration it already has, then starts `comfyui`
and verifies its container state before starting Breeze TTS. ComfyUI sizes
itself to the VRAM Basalt leaves free (DynamicVRAM), so the engine's KV cache
never shrinks to make room. A failed
transition restores the previous engine, reserve, ComfyUI and Breeze TTS
running state where possible; actual observed state remains visible if recovery
also fails. With Rebecca Breeze management enabled, the fixed system unit
`breeze-tts.service` must be active for the verified Hybrid and inactive for
every exclusive profile. The controller stops it before starting an exclusive engine.
The unit has no independent boot enablement; on startup the agent reconciles it
only after identifying a ready engine profile, without racing a pending switch.
The mode identifiers and engine-compat routing remain unchanged.

Spark mode is coordinated by the Spark 2 head service. Each profile is one
systemd unit named after its service directory under `~/Services`: **GLM 5.3** selects `tensorfold-glm53.service`,
backed by `~/Services/tensorfold-glm53` and the `tensorfold-glm` compatibility
profile; **DS V4.1** selects
`tensorfold-dsv41.service`, backed by `~/Services/tensorfold-dsv41` and the
`tensorfold-dsv41` profile. Their existing mutual exclusion and cluster
readiness checks remain authoritative.

TARGET: A Spark switch carries enablement with itself: it retires the other
profile with `disable --now`, waits until systemd reports it inactive, and only
then brings up the requested unit with `enable --now`. Exactly one of the two
units is therefore enabled, and that enablement is the host's whole record of
the operator's choice, because `Conflicts=` stops a unit but never clears its
enablement. Observed mode is read from active state, so a unit started by hand
stays visible as a temporary deviation that a reboot resolves back to the
selected profile; no separate mode file exists. Stopping a profile releases
more than 100 GiB per node, which the incoming profile's preflight
requires, and systemd resolves `Conflicts=` at activation time without
ordering the two jobs: a start can run while the other unit is still stopping,
so a switch that relies on implicit conflict-stop fails its memory preflight
and reports a failure even though the host is fine. Waiting for the inactive
state keeps the switch serial, and a unit that is already inactive is not an
error. If the switch fails, the retired profile is enabled again so the host is
never left with no selected profile; it stays stopped, because starting it would
mean a second engine start on a node that has not freed memory yet. If even
that enable fails, the record says rollback failed and a person recovers the
host. Mode completion is based on inference service readiness and observed
mode. The existing mode IDs remain unchanged for compatibility with deployed
Hub and agent versions.

### Opt-in manual services (config v1)

Linux engine daemons look for one host-owned file at
`$HOME/.config/rinca/engine-services.json`; macOS and Windows look in their private
`.hub-engine-daemon-desktop` installation directory for `engine-services.json`.
An explicit `HUB_ENGINE_SERVICES_CONFIG` takes precedence ([schema and examples](../../deploy/host-services/README.md)).
Enrollment never chooses or writes service definitions. On successful
interactive or non-interactive inference enrollment without either config,
the final line shows the path and the token-free, static Engine Services Skill
on the enrolling Hub. The Skill inventories the host read-only, proposes service
entries and writes validated JSON only after operator confirmation. It does not
run start/stop commands or restart the daemon. A daemon-only restart activates
the file without re-enrollment. Absent: preserve legacy profiles and mode switching.
Present: validate at daemon startup, replace
mode control with independent switches, never run mode reconciliation. Monitor-only
workers never load it. The Hub sends only a service ID and start/stop through the
existing authorized control channel. Never send commands, local origins, output or
secrets to the Hub. The local operator controls scripts and execution privileges.
No auto-start, eviction, migration or process supervision. Closing the sheet
neither cancels nor commits anything. Both device views retain the old switch for
older agents. Unknown state is not stopped. Pending operations are observed via
polling and bounded by timeout; a failed command must not assert a state change.

**`memoryBudget` is only an estimate for Hub admission and display.** Neither
it nor `headroom` changes server-side memory budgets, engine flags, cgroups,
allocators or system limits. Before a start the device rechecks the same Hub
policy against fresh telemetry and outstanding starts, under a shared lock across
pairings. Never subtract running estimates from measured free memory. Host RAM
and dedicated VRAM are independent; unified hosts count one shared pool once.
Missing required readings block new starts, not stops. A repeated start on a
running service needs no additional budget; the device still checks the current
state under the lock before acknowledging the request. v1 targets one dedicated GPU;
do not pool unrelated GPUs. Ungated services omit the budget.

One registration owns several independent LLM routes. Only `isLlm: true`
participates, regardless of endpoint presence. The first declared LLM retains
the registered endpoint ID and root path for compatibility; keep it first.
Additional endpoints use stable service IDs under the same authenticated origin,
not new device registrations. No failover by position when an engine stops.
Each gets its own model catalog, metrics window and unchanged stacked inference
card. Health service/backend precede known model owners; otherwise show Unknown.
Never fabricate missing rates, capacities or context. Re-read config on restart.

### Wire Contract, Agent Revision, and Release Gate

TARGET: Both hardware agents are Go binaries, and the `.proto` files under
`proto/` are the only owner of the agent wire contract. `proto/hub/hardware/`
holds one contract per agent; Protovalidate rules constrain every outbound
message. The only encoding is the Connect surface —
`hub.hardware.monitor.v1.HardwareMonitorService` and
`hub.hardware.control.v1.HardwareControlService` — and neither the Hub nor an
agent keeps a hand-written table of field names or enum spellings. The legacy hand-written JSON routes and the shared `legacy_name` enum option
are retired together with the Python agents;
the Hub's stored payload and Admin API keep their own versioned spellings, and
the single proto-to-payload conversion in the Hub is covered by the contract
gates below.

The message is validated before it is served, so a collector or controller
defect fails inside the agent instead of arriving at the Hub as an opaque parse
error; the Hub re-validates inbound messages against the same rules before
converting them.

TARGET: Rebecca, Spark, and Spark 2 all run the Go agents; Rebecca's monitor
keeps `HARDWARE_MEMORY_ARCHITECTURE=host-only` (system RAM and the RTX PRO
6000's dedicated VRAM are separate pools) and its control agent reads
`HARDWARE_CONTROL_STRATA_CONFIG`, not the retired `STRATA_CONFIG_FILE`
spelling.

TARGET: A host upgrade replaces only the binary and the unit, then restarts the
service and re-reads the live endpoint. The previous unit plus env file are
copied to a host-local backup directory before the restart, so rollback needs
no rebuild and no Hub change.

```text
.proto ──buf generate──▶ Go types + TS types
   │                       │
   │                       ├─▶ agent (Connect only)
   │                       └─▶ Hub contract tests (validate the served bytes)
   └─ buf lint / format / breaking ─▶ release gate (`pnpm test`)
```

TARGET: The release gate, wired into `pnpm test`, fails before a release when
the contract is stale or incompatible: `proto/scripts/check-generated.sh` runs
`buf lint`, `buf format -d`, generated-code freshness against a scratch
directory, `buf breaking`, and the Go build/vet/test. CI checks breaking changes
against the PR base commit or the tip before a push to `main`, and fails if the
baseline or its Protobuf workspace is unavailable. Locally the check defaults
to `main` when available; set `PROTO_BREAKING_BASE` to require a specific Git
ref or commit. In addition, the server suite builds the real agent binaries, serves them against a
synthetic host, validates the Connect bytes with Protovalidate for JavaScript,
asserts the values the Hub stores, and drives one real mode switch and one real
telemetry sample through the deployed Hub poller and proxy code. A cross-language
disagreement must therefore fail locally, never in Preview or Production.

TARGET: Admin routes are `GET /admin/api/hardware/control` and
`POST /admin/api/hardware/control/:targetId` (body `{ "mode": ... }`). Both
require the existing Admin session; POST also requires CSRF protection. Only
`rebecca` and `spark2` accept control requests. Unknown targets/modes are
rejected. Status returns observed mode, service states, active operation
phase, and a bounded safe error code. Starting a transition returns an
operation id; polling status reports pending/complete/failed. Agent tokens
remain in instance-owned runtime secret files.

## Reviewed Topology and Terms

TARGET: The data model supports an arbitrary number of groups and targets:

- **fleet**: every configured hardware target;
- **group**: a standalone machine or a logical cluster;
- **target**: one physical host from which the Hub collects telemetry;
- **endpoint**: one self-host endpoint in the Hub's live endpoint registry
  (the LLM catalog), identified by a stable id;
- **endpoint view**: the scope formed by every configured target bound to
  one endpoint, exposed as the shareable URL scope `endpoint:<id>`;
- **device**: one accelerator, filesystem, or temperature sensor within a
  target;
- **summary**: the metric-specific aggregate for the selected scope; it is not
  always a mathematical sum.

Read-only inspection on 2026-08-27 confirmed that `spark` and `spark2` are two
physical nodes in one distributed vLLM cluster, not two independent clusters:

| Group | Kind | Target id | Display label | Operational role |
| --- | --- | --- | --- | --- |
| Rebecca | standalone | `rebecca` | Rebecca | Standalone host |
| Spark cluster | cluster | `spark` | Spark · worker | vLLM rank 1 |
| Spark cluster | cluster | `spark2` | Spark 2 · head | vLLM rank 0 / HTTP head |

The role is optional display metadata, not a service-health assertion.
Hardware Monitor does not inspect Docker or infer that vLLM is serving.

Stable ids are configuration values and are not derived from mutable
hostnames, OEM model names, IP addresses, or current cluster rank. Display
labels and roles may change without breaking stored history.

### Observed Hardware Constraints

The reviewed Spark nodes each have 20 logical ARM CPU cores, approximately
128 GB of CPU/GPU unified memory, one NVIDIA GB10 accelerator, and one local
NVMe root filesystem. `spark` is an ASUS GX10 with a 1 TB NVMe device;
`spark2` is an MSI MS-C931 with a 4 TB NVMe device.

These observations impose requirements rather than hard-coded inventory:

- NVIDIA reports GPU utilization, temperature, and power draw on both nodes.
- NVIDIA framebuffer used/total and power-limit fields are `N/A` on GB10.
  Missing fields remain unsupported; the agent must not derive them from a
  vLLM process, container, or log.
- GB10 memory is the host's unified memory pool. It is displayed and summed
  once as system/unified memory, never again as independent VRAM.
- The useful non-GPU sensors currently include generic ACPI thermal zones,
  NVMe temperature, and ConnectX ASIC temperature. An unlabeled ACPI zone must
  keep a neutral stable label; it must not be guessed to be a CPU package.
- `spark2` currently mounts a remote CIFS share. Remote and pseudo filesystems
  are not local hardware capacity and are excluded from initial storage totals.

### Deployment Configuration

TARGET: The read-only runtime configuration is **one file per Hub instance**:
`.runtime/hardware-control/config.json`, mounted read-only at
`/run/hardware-control/config.json`. Telemetry topology and control origins
are the same fleet viewed through two capabilities, so they are not kept in
two directories that can disagree about which hosts exist. The file has two
independently optional sections: `monitor` (`groups`, `targets`) and `control`
(`targets`). Each section is enabled by its own presence; a file with only one
section configures only that capability, and a missing file disables both.
`deploy/hardware-control/` owns the single checked-in template and setup
steps.

TARGET: The `monitor` section is loaded at Hub startup. Its `groups` and
`targets` are ordered. Each group has `id`, `label`, and `kind`; each target has `id`,
`label`, `groupId`, optional `role`, `baseUrl`, a `tokenFile` path, and the
ordered local filesystem mount points to include. Agents enumerate only
mounted local block filesystems; the Hub selection controls which of those
valid mount points appear and in what order. Tokens are read from separate
mounted secret files rather than embedded in topology JSON or stored in
SQLite.

TARGET: Each target additionally accepts an optional `endpoints` array of
stable ids (at most eight entries, no duplicates within one list) binding
that target, and therefore its physical host, to one or more self-host
endpoints. Different targets may list the same endpoint id, which is how a
multi-node cluster maps onto the one endpoint it serves. The join with the
live endpoint registry happens on every read (see Self-Host Endpoint Views),
so a binding whose id no longer exists in the registry is tolerated and
simply produces no view, while the bound target keeps working. An
`endpoints` entry outside the stable-id format or the canonical
`engine:<lowercase UUID>` format (enrolled engine-device endpoints, renamed
from the retired `device-compat:` prefix with the enrollment rework, 63) is
malformed configuration and fails
parsing like any other configuration error. The legacy
environment endpoint (`legacy:self-host`) has no stable id and can
therefore never be bound; deployments that rely on it keep a fleet scope
with no endpoint options.

A completed [engine-device enrollment](61-device-compat.md#enrollment-lifecycle)
creates a Hub-owned monitored target for the enrolled device itself: its
telemetry and control ride the daemon's authenticated connection, and its
paired inference endpoint (stable id `engine:<enrollment UUID>`, origin
`http://<data-plane address>:8192` — the tailnet address on an auth-on Hub,
a LAN address on an auth-off Hub, spec 63 — provider API key) binds to that
target automatically; a monitor-only device enrolls without an inference
endpoint at all. No hardware runtime file edit is needed for enrolled devices;
the runtime `monitor`/`control` sections configure only legacy standalone
agents. Do not infer a binding from device names, profiles, an unverified
endpoint ID, or a nonmatching origin. Explicit bindings still work for legacy
targets, including for an endpoint reached through separate transport. Cards,
topology, inference sampling and endpoint scopes share the resolved targets;
removing the enrollment or endpoint removes the automatic binding on the next
read without restarting the Hub.

TARGET: Every deployment path verifies hardware capability parity against the
running Hub container rather than against host files:
`deploy/scripts/verify-hardware-control.cjs` calls the same section reader and
status path the Admin panel uses. Telemetry configured without a `control`
section fails, and a configured controller that is unreachable fails. Because
the runtime directory is instance-owned and no deploy step creates or copies it,
this check is the only thing that distinguishes "control intentionally not
wanted" from "control silently absent"; the first is recorded with the explicit
`--allow-missing-control` opt-out. Production runs it before stopping anything
and again after the directory switch, where a failure restores the previous
production. Setup and the shared-token rule for a second controlling instance
are owned by `deploy/hardware-control/README.md`.

When the config path is absent, Hardware Monitor is safely disabled and the
Admin UI shows `No hardware targets configured`; the rest of the Hub starts
normally. When a configured file is present but malformed, duplicated, or
missing a referenced secret, startup fails rather than silently monitoring a
different topology. Configuration changes require a Hub restart.

TARGET: Docker deployments mount that one instance-owned runtime directory at
`/run/hardware-control` read-only. The ignored host directory contains
`config.json` plus one mode-`0600` token file per target and per capability;
it is neither copied into the image nor committed to Git. Every `tokenFile` in
the JSON is an absolute path below the same mount. Monitor and control tokens
stay separate secrets even though they share a directory, because they
authenticate different agents with different permissions. Enrolled
engine devices are not configured here at all: their single device token is a
Hub database credential (63), and their inference provider API key lives in
`self_host_endpoints`.

For the reviewed Sailor deployment, agents bind only to
`127.0.0.1:8191` on Rebecca, Spark, and Spark 2. Existing FRP STCP transport
publishes separate visitor ports on Sailor's Docker-host gateway; the Hub uses
the static origins `http://host.docker.internal:18192`, `:18193`, and `:18194`.
Spark has its own producer tunnel instead of being reached through Spark 2, so
one node or tunnel can fail without suppressing the other node. FRP
authentication and per-host agent tokens remain deployment secrets and never
appear in the repository topology example.

For the private Matrix instance, an instance-owned FRP visitor sidecar reuses
these existing per-host STCP producers without changing their loopback binds.
Its three listener ports bind only to the Matrix Docker-host gateway; the Hub
uses the same `host.docker.internal` port pattern. Matrix creates its own
runtime topology and endpoint-id bindings from its live registry, registers
agent-issued credentials directly from each agent host, and never copies
another Hub instance's runtime directory. Visitor credentials live in a
separate mode-0600 runtime file, outside the Hub's read-only config mount.

TARGET: Each agent runs as a dedicated unprivileged user. It receives only the
read permissions needed for `/proc`, selected hwmon/NVML devices, and configured
filesystems. It does not run as root and receives no Docker socket or Linux
capabilities.

TARGET: Besides the systemd form, the agent supports an unprivileged Docker
sidecar form placed next to a containerized endpoint service (for example a
vLLM compose stack). The sidecar container has no Docker socket and no Linux
capabilities; it binds the host root read-only at `/host` and runs with
`HARDWARE_AGENT_ROOTFS=/host` so that every host probe reads below that
prefix. The listener is published only to a `127.0.0.1` host port in the
endpoint's compose file; the Hub host reaches it through the same FRP STCP
visitor pattern as the standalone agents, or through
`host.docker.internal:<mapped port>` when the endpoint shares the Hub host.
Target `baseUrl`, the per-target token, and the rest of the Hub-side
configuration are identical between both agent forms; only the host-local
listener placement differs.

### Feature Architecture Diagram

The following diagram is a non-normative feature-level reference view of the
architecture above: the Admin UI tabs and shared selector contract, the Admin
API routes, the server-side poller/attempts/availability/summary/bucketing/
malformed-row components, telemetry storage and the read-only runtime config
mount, and the per-host read-only agent with its bounded collectors. It
restates existing specification requirements and adds no new behavior; keep
it in sync with this document. The project-level diagram is maintained in
`docs/architecture/project-architecture.md`.

The `.proto` files under `proto/` own the agent wire contract; see
[Wire Contract, Agent Revision, and Release Gate](#wire-contract-agent-revision-and-release-gate).

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 35, "rankSpacing": 55, "padding": 10}}}%%
flowchart TB
  subgraph browser["Browser - Admin /admin/hardware · Hardware Control Panel"]
    operator["Admin operator"]
    selectors["Level-one tabs: Realtime (default) + History<br/>Range selector pinned top-left of the page body (History only): 15 min to 7 d, default 24 h<br/>scope + series are URL-only shareable state (defaults fleet + summary+targets)<br/>view + selector state kept in URL;<br/>invalid values replaced by canonical defaults<br/>topbar countdown disc right of the title, pure-CSS clockwise drain restarted by remount on payload arrival"]
    realtime["Realtime view<br/>summary cards, target breakdown table,<br/>accelerator + temperature sensor detail<br/>polls status every 5 s only while visible;<br/>keeps last safe snapshot and marks it stale;<br/>no historical sparklines"]
    history["History view<br/>availability/reboot markers, CPU + normalized load<br/>system/unified memory, storage, accelerator memory,<br/>temperature, power + estimated energy,<br/>Average GPU utilization<br/>one aligned timeline, gaps visible, reboot markers<br/>on bootId change; refresh on entry/selector,<br/>then at most once per minute while visible"]
    operator --> selectors
  end

  subgraph hub["ai-proxy-hub container (server)"]
    subgraph api["Hardware Admin API<br/>existing Admin session boundary, Cache-Control: no-store"]
      route_topology["topology<br/>GET /admin/api/hardware/topology<br/>ordered groups/targets + endpoint views<br/>(live registry join), labels,<br/>safe capability flags"]
      route_status["status<br/>GET /admin/api/hardware/status, scope param<br/>current target snapshots + server-computed<br/>selected-scope summary"]
      route_metrics["metrics<br/>GET /admin/api/hardware/metrics<br/>scope, from, to, series params<br/>bounded aligned history buckets,<br/>range summary, target breakdown, coverage"]
      route_control["mode control<br/>GET /admin/api/hardware/control<br/>POST /admin/api/hardware/control/:targetId<br/>Admin session + CSRF; enum-only target/mode"]
    end

    subgraph domain["Server-side domain"]
      fleet_config["Fleet config<br/>static groups, target ids/labels,<br/>agent URLs, ordering, per-target tokens,<br/>per-target endpoint id bindings<br/>parsing fails closed: duplicate ids,<br/>malformed endpoint id, target in unknown<br/>group, missing credential, non-private<br/>endpoint in private mode<br/>dangling endpoint binding tolerated (no view)"]
      poller["Hardware collection<br/>legacy targets: poll every 15 s, concurrent<br/>enrolled daemon: GetSnapshot frames on its connection<br/>5 s timeout, response-size limit<br/>strict shape validation, sanitized errors<br/>Hub collection time authoritative for ordering<br/>agent sampledAt kept for skew diagnostics"]
      attempts["Attempt classification<br/>ok, partial, unavailable per poll attempt<br/>unavailable stores no synthetic metric values<br/>historical gaps remain gaps"]
      availability["Availability state<br/>fresh: latest valid snapshot is 45 s old or less<br/>stale: older valid snapshot exists<br/>unavailable: no valid stored snapshot<br/>stale/unavailable excluded from Realtime arithmetic;<br/>summaries labeled e.g. Partial: 2 of 3 targets"]
      summary["Summary engine (server-computed)<br/>never client-side sums<br/>scope: fleet, group by id, target by id<br/>logical-core-weighted CPU, sum load1 + normalized load<br/>memory/storage summed once per physical pool,<br/>deduped filesystem ids<br/>Average GPU utilization; hottest temperature<br/>with source label; sum of NVML board power draw<br/>coverage per metric: reported, temporarily failed,<br/>unsupported, not applicable; missing data never<br/>silently reweighted to full-fleet"]
      bucketing["Bucketing and aggregation<br/>aligned buckets by range: 15 s / 15 s / 1 min /<br/>5 min / 30 min; at most 1,000 buckets per series<br/>metric-aware: mean + peak (util/load/power),<br/>last + max (memory/storage), max (temperature)<br/>a bucket with no valid value is a gap, not zero<br/>targets counted once per bucket they reported<br/>trapezoidal Estimated board energy per target;<br/>gaps greater than 45 s are never bridged;<br/>selected-scope energy sums targets, same coverage label"]
      malformed["Malformed-row guard<br/>every stored row revalidated before use<br/>bad target id, timestamp, or payload/state<br/>consistency is rejected<br/>malformed rows are skipped safely; they never<br/>fail a status or history request or hide valid rows<br/>bounded in-memory diagnostics: 256 dedup keys, FIFO;<br/>key = safe target id + safe timestamp only"]
    end

    db[("SQLite<br/>normalized hardware_sample +<br/>resource dimensions/value tables<br/>numeric columns, no JSON payload<br/>7-day retention, cascading cleanup")]
    hw_config["Read-only runtime mount (instance-owned, git-ignored)<br/>/run/hardware-control/config.json 0644<br/>monitor section: groups + targets<br/>control section: fixed target origins<br/>per-target 0600 token files"]
    endpoint_db[("SQLite self_host_endpoints<br/>live endpoint registry (id, name, enabled)<br/>same data the LLM catalog administers")]
  end

  control_agent["Dedicated hardware-control agents (Go binaries)<br/>Rebecca + Spark 2 head · token-authenticated<br/>selectable mode catalog · serialized transitions<br/>Connect only:<br/>hub.hardware.control.v1.HardwareControlService<br/>Protovalidate before serving"]
  hw_config --> control_agent
  realtime -- "same cadence as status,<br/>plus once after a switch request" --> route_control
  route_control -->|"status + allowlisted mode commands"| control_agent

  daemon["Enrolled hub-engine-daemon (61/63)<br/>persistent device-token connection<br/>monitor snapshots + control frames<br/>inference endpoint engine:&lt;uuid&gt; over the mode network :8192"]
  poller -- "GetSnapshot frames" --> daemon
  route_control -- "manual service actions or legacy mode frames" --> daemon
  host_json["Optional config.json: headroom, memoryBudget, local commands"] --> daemon
  daemon -- "one enrollment, independent LLM endpoints" --> endpoint_db

  subgraph net["Private-network boundary<br/>transport is deployment-specific"]
    tunnels["Per-host tunnels (Sailor reference deployment)<br/>one independent FRP STCP tunnel per host<br/>one stcp visitor port per target on the hub host<br/>a failed tunnel degrades exactly one target"]
  end

  subgraph hosts["Monitored hosts (private LAN/fleet)"]
    agent["hardware-monitor-agent (per host, Go binary)<br/>dedicated unprivileged user; no root, no Docker<br/>socket, no Linux capabilities<br/>127.0.0.1 binding + firewall allowlist: Hub host only<br/>one distinct server-to-server token per host<br/>read-only endpoint: no shell, file access, process<br/>inventory, service control, or mutation routes<br/>Connect only: hub.hardware.monitor.v1.HardwareMonitorService"]
    sidecar["Swappable Docker sidecar form (containerized endpoints)<br/>unprivileged container; no socket, no capabilities<br/>/:/host ro bind + HARDWARE_AGENT_ROOTFS prefix<br/>host mount table via /host/proc/1/mountinfo<br/>127.0.0.1 host port map; same FRP STCP visitor path<br/>nvidia-smi only when GPU access is granted"]
    subgraph collectors["Bounded collectors (fresh read per request)"]
      proc_coll["/proc<br/>CPU utilization from successive counter deltas<br/>(idle + iowait treated as idle)<br/>load 1/5/15; logical cores<br/>system memory = MemTotal - MemAvailable,<br/>host-unified flag; bootId; uptime<br/>first read after start: utilization temporarily<br/>unavailable, never an invented zero"]
      fs_coll["Local block filesystems<br/>stable underlying filesystem id, label, mount point;<br/>used/total bytes for an unprivileged user<br/>pseudo/overlay/removable snapshot/remote network<br/>filesystems rejected; multiple paths on one<br/>underlying filesystem deduplicated"]
      hwmon_coll["/sys/class/hwmon<br/>accelerator/CPU/mainboard/storage temperatures<br/>with source-provided warning/critical limits;<br/>sanitized stable labels preserve chart series;<br/>no hard-coded Hub threshold guessing"]
      nvml_coll["NVML / nvidia-smi<br/>accelerator utilization, temperatures<br/>dedicated vs host-unified memory pool;<br/>used/total only for a dedicated pool<br/>board power draw + limit when reported<br/>bounded supported-fields enum"]
    end
    snapshot["Normalized snapshot (one contract message: proto/hub/hardware/monitor/v1)<br/>versioned numeric base units; display strings excluded<br/>missing/unsupported = null/absent, never zero<br/>safe per-collector error codes distinguish<br/>unsupported from temporarily failed<br/>no raw sensor paths, pids, command output,<br/>environment values, or secrets"]
  end

  %% Browser to API. The browser never receives agent URLs or tokens.
  browser -- "same-origin Admin request,<br/>session cookie + CSRF" --> api
  selectors -. "scope tree for the<br/>hierarchical Scope menu" .-> route_topology
  realtime -- "every 5 s while visible;<br/>superseded responses discarded" --> route_status
  history -- "on entry / selector change /<br/>manual refresh, then at most 1/min" --> route_metrics

  %% API to domain.
  route_topology -- "ordered fleet metadata" --> fleet_config
  route_topology -- "live registry join for the<br/>topology endpoints list" --> endpoint_db
  route_status -- "endpoint scope resolution" --> endpoint_db
  route_metrics -- "endpoint scope resolution" --> endpoint_db
  route_status --> summary
  route_status --> availability
  route_metrics --> bucketing

  %% Domain internals.
  poller -- "monitor section + tokens (read-only)" --> hw_config
  poller -- "one stored row per attempt" --> attempts
  attempts -- "state + safe error code +<br/>versioned payload, or none" --> db
  availability -. "latest valid snapshot age" .-> db
  summary -- "latest valid snapshots" --> db
  summary -. "excludes stale/unavailable" .-> availability
  bucketing -- "raw samples within the<br/>7-day window" --> db
  malformed -. "revalidates every row before<br/>status or history use" .-> db

  %% Hub to agents; transport detail is dashed and deployment-specific.
  poller -- "authenticated Connect polling<br/>HardwareMonitorService/GetSnapshot, Bearer per target;<br/>one slow/failed target never delays others" --> agent
  poller -.-> tunnels
  tunnels -. "per-host STCP stream" .-> agent
  daemon_connection["device-connection registry<br/>shared with Fleet transports<br/>device token authenticated at connect"]
  daemon --> daemon_connection

  %% Agent internals.
  agent --> proc_coll
  agent --> fs_coll
  agent --> hwmon_coll
  agent --> nvml_coll
  proc_coll -- "base-unit values, null is not zero" --> snapshot
  fs_coll --> snapshot
  hwmon_coll --> snapshot
  nvml_coll --> snapshot

  %% Invisible layout links (~): keep this reference view a narrow top-down
  %% stack so labels stay legible at rendered width. No runtime meaning.
  selectors ~~~ realtime
  realtime ~~~ history
  route_topology ~~~ route_status
  route_status ~~~ route_metrics
  fleet_config ~~~ poller
  attempts ~~~ summary
  availability ~~~ bucketing
  bucketing ~~~ malformed
  db ~~~ hw_config
  db ~~~ endpoint_db
  agent ~~~ sidecar
  proc_coll ~~~ fs_coll
  fs_coll ~~~ hwmon_coll
  hwmon_coll ~~~ nvml_coll
```

### Deployment Architecture Reference Diagram

The following diagram is a non-normative reference view of the reviewed Sailor
deployment above: one loopback-only agent per host, one independent FRP
producer tunnel per host, Sailor-side STCP visitors, and the instance-owned
read-only runtime mount. It restates existing specification requirements and
adds no new behavior; keep it in sync with this document and with
`deploy/hardware-control/README.md`.

```mermaid
flowchart TB
    subgraph fleet["Monitored fleet (private LAN, unreachable directly from Sailor)"]
        subgraph reb["rebecca · standalone"]
            RAG["hardware-monitor-agent\n127.0.0.1:8191 · per-host token"]
            RFRP["frpc producer\nstcp: hwmon-rebecca → :8191"]
            RAG --- RFRP
        end
        subgraph spk["spark · Spark cluster worker (vLLM rank 1)"]
            PAG["hardware-monitor-agent\n127.0.0.1:8191 · per-host token"]
            PFRP["frpc producer (independent of spark2)\nstcp: hwmon-spark → :8191"]
            PAG --- PFRP
        end
        subgraph sp2["spark2 · Spark cluster head (vLLM rank 0 / HTTP head)"]
            A2AG["hardware-monitor-agent\n127.0.0.1:8191 · per-host token"]
            A2FRP["frpc producer\nstcp: hwmon-spark2 → :8191"]
            A2AG --- A2FRP
        end
    end

    subgraph sailor["Sailor · Hub host"]
        FRPS["frps :7000 · STCP · token auth"]
        VIS["local frpc stcp visitors\nhwmon-rebecca → 18192 · hwmon-spark → 18193 · hwmon-spark2 → 18194\nreached from the container via host.docker.internal"]
        subgraph dc["Docker instance (preview :4003 / prod :4002)"]
            HUB["ai-proxy-hub container\nHardware Monitor poller · 15 s concurrent\nper-target Bearer · fail-closed validation"]
            RTX[".runtime/hardware-control/ (instance-owned, git-ignored)\nconfig.json 0644 with monitor + control sections\nmode-0600 token files under tokens/<capability> · UID 1000"]
        end
        DB[("SQLite hardware history · 7-day retention")]
        UI["Admin /admin/hardware · Realtime + History\nURL scope/series, History Range selector"]
    end

    RFRP -->|"stcp tunnel"| FRPS
    PFRP -->|"stcp tunnel (new)"| FRPS
    A2FRP -->|"stcp tunnel"| FRPS
    FRPS -->|"STCP streams"| VIS
    VIS -->|"rebecca · 18192"| HUB
    VIS -->|"spark · 18193"| HUB
    VIS -->|"spark2 · 18194"| HUB
    RTX -.->|"read-only mount at /run/hardware-control"| HUB
    HUB -->|"stores timestamped samples"| DB
    HUB --> UI
```

A failed producer tunnel degrades exactly one target's availability to
`stale`/`unavailable`; the other targets keep reporting, matching the
single-target failure rule above.

## Scope

TARGET: Hardware Monitor includes only physical-host and physical-device
telemetry:

- CPU utilization, logical CPU count, and 1/5/15-minute load averages;
- system memory used and total, explicitly marked when it is unified
  CPU/accelerator memory;
- configured local block-filesystem/storage used and total;
- accelerator utilization and dedicated physical accelerator memory used and
  total when such a separate pool exists;
- accelerator board power draw and power limit when reported;
- accelerator, CPU/package, mainboard, and storage temperatures when reported;
- host uptime/reboot markers, sample freshness, target availability, and metric
  coverage.

Dedicated accelerator memory remains in scope only as whole-device used/total
capacity. On a unified-memory system, accelerator memory references the system
pool and has no second used/total value. The UI must not render or aggregate
the same physical pool twice.

TARGET: These workload and service concepts are explicitly out of scope:

- `ComfyUI attributed VRAM`;
- `Other GPU processes`;
- `ComfyUI container` CPU or memory;
- all other per-process, per-container, per-model, per-user, or per-job
  attribution;
- ComfyUI/vLLM queue, health, restart, and request metrics;
- network/RDMA performance and link diagnostics;
- remote/network filesystem capacity;
- remote shell, restart, clock, fan, or power-limit controls;
- alert delivery and notification policy.

The agent does not enumerate GPU processes or call Docker. Hardware Monitor
must not reconstruct workload attribution from another API.

## Collection Architecture

### Hardware Agent

TARGET: `hardware-monitor-agent` exposes one versioned, token-authenticated,
read-only private-LAN endpoint:

| Route | Purpose |
| --- | --- |
| `POST hub.hardware.monitor.v1.HardwareMonitorService/GetSnapshot` | Return the latest local physical hardware snapshot as one contract message. |

It exposes no shell, arbitrary file access, Docker operation, process
inventory, service control, or mutation route. Each host uses a distinct
server-to-server token and firewall rules allow only the Hub host.

TARGET: Each request performs a fresh bounded collection; the endpoint does
not keep returning an indefinitely cached successful sample. CPU utilization
uses deltas between the agent's current and previous `/proc/stat` reads. The
first read after agent start reports CPU utilization as temporarily
unavailable rather than inventing a zero.

TARGET: A normalized snapshot contains numeric base-unit values rather than
display strings:

```text
version
sampledAt
host {
  bootId              // changes on reboot; not the persistent machine id
  uptimeSeconds
}
cpu {
  logicalCores
  utilizationPercent
  load1
  load5
  load15
}
memory {
  architecture       // host-only or unified
  usedBytes
  totalBytes
}
filesystems[] {
  id                 // stable underlying filesystem/device id
  label
  mountPoint
  usedBytes
  totalBytes
}
accelerators[] {
  id                 // stable UUID when available
  name
  supportedFields[]  // bounded field enum, independent of current read success
  memoryPool          // dedicated or host-unified
  memoryUsedBytes     // only for a dedicated pool
  memoryTotalBytes    // only for a dedicated pool
  utilizationPercent
  temperatureC
  boardPowerDrawWatts
  boardPowerLimitWatts
}
temperatures[] {
  id
  label
  componentType      // cpu, mainboard, storage, or other
  temperatureC
  warningC
  criticalC
}
errors[] {
  component
  code
}
```

Missing or unsupported values are `null`/absent, never zero. Bounded capability
metadata and safe collector error codes distinguish unsupported fields from a
supported field that temporarily failed. Raw sensor file paths, process ids,
command output, environment values, and secrets are not returned.

TARGET: Linux collectors use bounded reads from `/proc`, the mounted local
block filesystems, `/sys/class/hwmon`, and NVML/`nvidia-smi`. Pseudo, overlay,
removable snapshot, and remote/network filesystems are rejected from the
initial capacity collector. Filesystem ids must allow bind mounts or multiple
paths on the same underlying local filesystem to be deduplicated. Sensor
labels are sanitized and stable enough to preserve chart series across
samples.

For consistent cross-host arithmetic, CPU utilization is derived from
successive aggregate `/proc/stat` counters with idle and iowait treated as
idle; system memory used is `MemTotal - MemAvailable`; and filesystem used is
total bytes minus bytes available to an unprivileged process. Values are
clamped only for counter races or inconsistent kernel readings, not to conceal
collector errors.

TARGET: The agent supports a host-root prefix for containerized deployment.
When `HARDWARE_AGENT_ROOTFS` names a non-empty prefix `P` (sidecar mode,
normally `/host`), every host probe reads `P/<path>` instead of `/<path>`:
`/proc/sys/kernel/random/boot_id`, `/proc/uptime`, `/proc/stat`,
`/proc/loadavg`, and `/proc/meminfo` below `P`; disk UUIDs under
`P/dev/disk/by-uuid`; block metadata under `P/sys/dev/block`; hwmon under
`P/sys/class/hwmon`; and every `statvfs` call on `P/<mount point>`. Mountinfo
inside a container namespace describes the container rather than the host,
so sidecar mode reads the host mount table from `P/proc/1/mountinfo` instead
of the agent's own mountinfo; mount points that do not exist under `P` are
skipped. Reported filesystem mount points keep their host paths with the
prefix removed, so Hub `filesystems` selection and stored series are
identical between agent forms. With the variable unset or empty, behavior is
exactly the systemd form's. GPU collection requires `nvidia-smi` to be
usable inside the container (GPU device access through the platform runtime,
for example `--gpus`); when it is absent the accelerator collector reports
its usual unsupported error instead of failing the whole snapshot.

The query is passed in the long-flag form `--query-gpu=<fields>` plus
`--format=csv,noheader,nounits`. `nvidia-smi` rejects the bare `query-gpu=`
spelling with exit 255, which an agent cannot distinguish from an absent
collector, so a wrong flag silently downgrades every sample on a GPU host
from `ok` to `partial`. Both language implementations pass the same argv.

### Hub Poller

TARGET: The Hub polls every configured legacy target concurrently every 15
seconds. For an enrolled engine device, the identical GetSnapshot request runs
as a frame on the daemon's persistent connection with the same timeout;
whether polled or framed, one slow or unavailable target must not delay or
erase samples from another target. Each request has a five-second timeout,
response-size limit, strict
shape validation, and sanitized errors.

The Hub collection time is authoritative for history ordering. Agent
`sampledAt` is retained for diagnostics and clock-skew detection but does not
control database ordering.

TARGET: Every poll attempt stores one of:

- `ok`: the target returned every metric it claims to support;
- `partial`: a valid snapshot was returned but one or more supported
  collectors failed;
- `unavailable`: no valid snapshot was returned.

An unavailable attempt stores no synthetic metric values. Historical gaps
remain gaps.

TARGET: Current target availability is:

- `fresh`: the latest valid Hub-collected snapshot is no more than 45 seconds
  old;
- `stale`: a previous valid snapshot exists, but the latest attempt failed or
  the valid snapshot is older than 45 seconds;
- `unavailable`: the target has no valid stored snapshot.

The last valid stale snapshot remains visible with its timestamp, but stale or
unavailable targets are excluded from Realtime summary arithmetic. Any such
summary is labeled `Partial` and shows reporting/selected coverage, for example
`2 of 3 targets`.

## Data Ownership and Storage Location

TARGET: Telemetry history is aggregated and stored on the Hub only. The
collection path is a Hub-initiated per-poll pull: the Hub initiates every
read, each device answers one fresh snapshot per read, and no device or
transport component holds, buffers, or replays history.

- **Device (agent): stateless.** Each GetSnapshot call performs a fresh
  bounded collection and returns it. The agent keeps no history, no queue,
  and no replay buffer. Stopping or restarting the agent loses nothing
  except its pending CPU delta baseline; its next read reports utilization
  as temporarily unavailable instead of inventing a zero.
- **Transport: pure transport.** The per-host tunnel (FRP STCP in the
  reference deployment) carries one authenticated request/response per poll.
  It buffers, caches, and stores nothing, and keeps no local copy of
  history; a failed tunnel degrades exactly one target.
- **Hub: sole history store.** The poller writes one numeric base row per poll
  attempt (`ok`, `partial`, or `unavailable`) to `hardware_sample`, keyed by
  target and collection time, in the instance's own SQLite database. Resource
  dimensions and child value tables retain dynamic per-device detail. The
  normalized tables are the only place telemetry history is aggregated and
  stored. Raw attempts are retained for 7 days plus one collection interval,
  cleaned up incrementally, and served back as aligned server-computed buckets.
- **Browser: read-only consumer.** The Admin UI reads only the Hub Admin
  APIs. It never contacts a device and never receives history from one.

The data path below shows where each stage keeps - or does not keep -
telemetry. It restates existing specification requirements and adds no new
behavior; keep it in sync with this document, with the Deployment
Architecture Reference Diagram, and with `02-storage-db-schema.md`.

```mermaid
flowchart TB
    subgraph device["Device (each monitored host) - holds no history"]
        AG["hardware-monitor-agent<br/>fresh read per request: /proc, local filesystems,<br/>/sys/class/hwmon, NVML<br/>no queue, no replay buffer; restart loses only<br/>the pending CPU delta baseline"]
    end

    subgraph transport["Transport - pure path, no storage"]
        TUN["per-host tunnel (FRP STCP reference deployment)<br/>one authenticated request/response per poll<br/>no buffering, no local copy of history"]
    end

    subgraph hub["Hub instance (server) - the only place history lives"]
        POLL["Hardware poller - pull model<br/>initiates one read per target every 15 s<br/>5 s timeout, strict validation"]
        DB[("SQLite normalized hardware_sample +<br/>resource dimensions/value tables<br/>numeric values, no JSON payload<br/>7-day retention, cascading cleanup<br/>served back as aligned server-computed buckets")]
        API["Admin APIs: topology / status / metrics<br/>server-side bucketing, at most 1,000 buckets<br/>per target/summary series"]
    end

    UI["Admin UI /admin/hardware - Realtime + History<br/>reads Hub APIs only; never reaches a device"]

    POLL -- "1. Connect GetSnapshot, Bearer token per target" --> TUN
    TUN -- "2. tunneled round trip to the host's<br/>loopback agent port" --> AG
    AG -. "3. one versioned snapshot;<br/>returns along the same path" .-> POLL
    POLL -- "4. transactional numeric insert + child values" --> DB
    DB -- "5. read + bucket per request" --> API
    UI -- "6. same-origin Admin session request" --> API
```

## Summary and Breakdown Semantics

TARGET: The Hub, not the browser, computes summary series. This prevents
clients from summing percentages, double-counting storage, or treating missing
nodes as zero.

| Metric | Selected-scope summary |
| --- | --- |
| Availability | Fresh targets / selected targets. |
| Load | Sum of target `load1`, shown with total logical CPUs; normalized load is `sum(load1) / sum(logicalCores)`. Raw 1/5/15 load remains per target. |
| CPU utilization | Logical-core-weighted mean of reporting targets. |
| System/unified memory | Sum each target's physical system memory pool once; percentage is derived from summed used and total bytes. |
| Storage | Sum used and total bytes after deduplicating filesystem ids within each target; percentage is derived from those sums. |
| Dedicated accelerator memory | Sum used and total bytes only for separate physical accelerator pools. A host-unified pool is `not applicable`, not missing, and remains represented only by System/unified memory. |
| Power | Sum NVML-reported board power draw across reporting accelerators, displayed as `Power`. This includes every workload on each device and is not wall-outlet power. |
| GPU utilization | Arithmetic mean across reporting accelerator devices. It is labeled `Average GPU utilization`, never `total utilization`. |
| Temperature | Highest reported temperature in the selected scope, with the source target/device label. Temperature is never summed. |

TARGET: A summary includes `reportingTargets`, `selectedTargets`, and
metric-level device coverage. Coverage distinguishes `reported`, `temporarily
failed`, `unsupported`, and `not applicable`. If one target reports CPU but
temporarily fails board power, the CPU summary may be complete while the power
summary is partial. GB10 dedicated accelerator memory is `not applicable` and
does not make Rebecca's dedicated-memory summary partial. Missing data is never
silently reweighted and described as full-fleet data.

In a history bucket, `reportingTargets` counts distinct reporting targets, not
samples and not time buckets. A target that made several valid attempts in one
bucket is counted exactly once for that bucket. A target that spans several
buckets is counted once in each bucket where it reported. Targets whose only
attempts are missing or invalid (for example an `unavailable` attempt, a
malformed stored payload, or a payload that fails parsing) are not counted.

An explicit collector error classifies that collector's missing metric as
`temporarily failed`, even when the valid partial snapshot contains an empty
device or filesystem array. An empty array without the corresponding collector
error remains `unsupported`. This rule applies independently to filesystem,
accelerator, and temperature collectors.

TARGET: The breakdown contains one row/series per selected target. A selected
cluster additionally has a cluster summary; the fleet scope has a fleet
summary. Additive charts call the summary `Total`; non-additive charts use
accurate labels such as `Weighted average`, `Device average`, or `Hottest`.

Temperature status uses source-provided warning/critical limits when
available. The Hub must not apply one hard-coded temperature threshold to
CPUs, GPUs, and storage devices with different operating limits. A sensor
without a reported limit remains a neutral numeric reading rather than being
colored safe or unsafe by guesswork.

The summary is displayed as `Power` in the Admin UI (Realtime card and
History chart title) and uses the driver-reported per-accelerator
`power.draw` value. On the GB10 nodes it is still not whole-host or AC wall
power, and an unsupported power-limit field does not suppress a valid
power-draw series.

## History, Bucketing, and Retention

TARGET: Raw attempts are retained for at least seven days plus one collection
interval. Cleanup is incremental. Initial History presets are:

| Preset | Requested window | Automatic chart bucket |
| --- | --- | --- |
| Last 15 minutes | 15 minutes | 15 seconds |
| Last 1 hour | 1 hour | 15 seconds |
| Last 6 hours | 6 hours | 1 minute |
| Last 24 hours | 24 hours | 5 minutes |
| Last 7 days | 7 days | 30 minutes |

The API returns at most 1,000 buckets per target/summary series. Bucketing is
server-side and aligned across targets. API `from` and `to` values are Unix
epoch milliseconds; `from` is inclusive and `to` is exclusive. Arbitrary
valid ranges use the smallest bucket above that keeps every returned series
within the cap.

TARGET: Bucket aggregation is metric-aware:

- utilization, normalized load, and power use the mean of valid samples and
  retain the peak for tooltip/range-summary use;
- memory and storage use the last valid value and retain the maximum;
- temperature uses the maximum so short heat spikes are not hidden;
- availability/coverage is retained for every bucket;
- a bucket with no valid value is a gap, not zero.

For a group or fleet series, mean, last, maximum, and peak values are computed
from the aligned selected-scope value at each Hub collection timestamp. The
Hub must not sum per-target peaks or maxima that happened at different times.
Bucket availability percentage is valid collection attempts divided by all
collection attempts in that bucket; a target that reported once and then
failed is not counted as available for the whole bucket.

TARGET: Stored telemetry rows that are malformed are skipped safely and never
fail a status or history request. This covers payloads that are not valid
JSON and JSON whose shape does not match a validated snapshot. A malformed
row is not counted as a reporting target, is not a valid sample, and does not
remove or suppress valid rows from the same target or other targets.
The process keeps at most 256 deduplicated malformed-row diagnostics in memory.
The diagnostic set is FIFO: when it is full, recording a new deduplication key
evicts the oldest key. The key is derived only from the safe target id and safe
collected timestamp. A target id is included only when it matches the stable
lowercase id format; otherwise the diagnostic uses `<invalid>`. A collected
timestamp is included only when it is a non-negative safe integer; otherwise it
is `null`. Diagnostics never record payload contents, error text, sensor or
filesystem paths, database paths, agent credentials, or other secrets.
Malformed rows are skipped, so valid status/history rows remain usable and
ordering, bucket alignment, pagination, and empty-history behavior are
preserved. If the most recent stored attempt for a target is malformed, that
target has no valid stored snapshot until a later valid attempt is stored, so
its current status degrades to `unavailable` (or to the older valid snapshot's
`stale`/`fresh` window until it expires).

TARGET: Estimated board energy is calculated per target with trapezoidal
integration across adjacent valid raw power samples. Adjacent samples more
than 45 seconds apart are not bridged. Selected-scope energy is the sum of
target estimates and carries the same complete/partial coverage label as
power. It is labeled `Estimated board energy`, includes every GPU workload,
and is never allocated to ComfyUI, vLLM, a process, or a user.

## Self-Host Endpoint Views

TARGET: Hardware Monitor exposes the devices behind the Hub's self-host
endpoints. On every topology, status, and metrics read the server joins:

- the live endpoint registry (id, display name, `enabled` flag), the same
  data the LLM catalog administers;
- the static per-target `endpoints` bindings from the fleet configuration.

For physical telemetry, the join is a read-time projection over existing
data: the hardware poller keeps servicing every configured target unchanged,
and endpoint views select which reported targets the Admin APIs aggregate.
The separate inference sampler in [spec 56](./56-sparkdash-companion.md) also
uses these bindings, without changing physical collection or history.

Resolution rules:

- `scope=endpoint:<id>` resolves when `<id>` exists in the live registry,
  enabled or disabled; the scope is the ordered target set bound to that
  endpoint. Unknown or malformed ids return the stable `invalid_scope`
  validation error and never fall back to another scope.
- An endpoint with no bound targets resolves to an empty target set: status
  reports zero selected targets and an empty summary, and history series are
  empty. That is a valid result, not an error.
- Only `enabled` endpoints with at least one bound target are eligible
  endpoint scopes; a `scope=endpoint:<id>` naming an endpoint that is
  missing, disabled, or unbound is invalid and the page falls back to
  `fleet`. Endpoint display names always come from the live registry,
  never from configuration.

API and UI exposure:

- `GET /admin/api/hardware/topology` additionally returns
  `endpoints: [{ id, name, enabled, targetIds }]` in registry order, never
  including endpoint base URLs, API keys, or other provider metadata.
- The page exposes no scope control; the URL's `scope` parameter is the
  shareable scope state, and `scope=endpoint:<id>` pins every card, chart,
  and the target breakdown table to that endpoint's target set. Topology
  responses still validate the encoding against the eligibility rule above,
  so an endpoint created, renamed, disabled, or deleted in the LLM catalog
  cannot pin the page to a stale view on the next topology load.
- In endpoint scope, nothing is pinned or hidden in the UI: every card,
  chart, and the target breakdown table use the endpoint's scope exactly as
  the `fleet` scope uses its own: the Realtime/History views, the URL
  series state and the Range selector, poll cadence, staleness handling,
  and gap semantics are exactly the `fleet` behavior.

## Admin API

TARGET: Hardware Monitor has dedicated Admin-session routes:

| Route | Purpose |
| --- | --- |
| `GET /admin/api/hardware/topology` | Ordered groups, targets, endpoint views (id, name, enabled, bound target ids), labels, and safe capability flags. |
| `GET /admin/api/hardware/status?scope=...` | Current target snapshots, inference slots ([spec 56](./56-sparkdash-companion.md)), and server-computed physical selected-scope summary. |
| `GET /admin/api/hardware/metrics?scope=...&from=...&to=...&series=...` | Bounded, aligned history buckets, range summary, target breakdown, and coverage. |
| `GET /admin/api/hardware/control` | Current verified host profiles and pending/finished operations. |
| `POST /admin/api/hardware/control/:targetId` | Starts a selectable mode transition; requires Admin session and CSRF token. |

Supported scope values are `fleet`, `group:<id>`, `target:<id>`, and
`endpoint:<id>` (see Self-Host Endpoint Views).
Supported series values are `summary-and-targets`, `summary`, and `targets`.
Unknown ids, reversed ranges, ranges greater than seven days, and unsupported
selector values return stable validation errors rather than falling back to a
different scope.

TARGET: The Realtime status path is latest-sample bounded. It must not
reconstruct historical filesystem, accelerator, or temperature values merely
to determine the current snapshot or reboot marker; historical reconstruction
belongs to the History metrics path. A status read never probes an agent or
starts an additional collection cycle. On the representative three-target
deployment dataset (up to seven days retained at the 15-second collection
cadence), the local production build target is 1–2 seconds and the hard
acceptance limit is below five seconds for a fleet status response.

TARGET: Responses expose display labels and physical metric values but never
agent base URLs, tokens, raw command errors, environment values, process data,
or internal sensor paths. All three routes require the existing Admin
authentication boundary and return `Cache-Control: no-store`.

The old `/admin/api/comfyui/status` and `/admin/api/comfyui/metrics` routes are
not the Hardware Monitor data source after migration. ComfyUI status remains
ComfyUI-specific.

## Admin UI

### Shared Selector Contract

TARGET: `/admin/hardware` (Realtime) and `/admin/hardware/history` (History)
share level-one tabs `Realtime` (default) and `History`, rendered with the
shared SquareTabs component. Legacy `?view=realtime|history` links redirect to
the matching canonical path. Scope and series
mode are not chosen by an on-page control: they exist only as shareable
URL state (see Self-Host Endpoint Views), so a deep link can pin an
endpoint, group, or target scope without any visible selector.

The only in-page selector is pinned to the top left of the page body, above
the metric content:

1. **Range** (History view only): the five presets defined above,
   defaulting to `Last 24 hours`. Realtime renders no selector.

The selected view is represented by the path; scope, series mode, and History
range are represented by query parameters so a view can be refreshed or
shared. Invalid URL values fall back to the documented defaults and are
replaced with canonical values. A scope
naming an endpoint that currently has no scope option (missing, disabled,
or unbound) is invalid and falls back to `All hardware`.

`Summary only` hides target rows/lines, `Targets only` hides summary
cards/lines, and `Summary + targets` shows both. Availability and selector
context remain visible in every mode.

When the selected scope contains exactly one target, its target series and
summary series are identical and are rendered once rather than as duplicate
overlapping lines. The summary cards retain the documented metric labels.

TARGET: Selector changes apply atomically to every visible metric. Power and GPU utilization must use the exact shared scope, series mode, and
History range. They must not have private range, cluster, or node selectors.
Legend controls may hide a rendered line for readability, but do not issue a
different data query or change the meaning of other charts.

### Realtime

The Cards/List presentation toggle sits at the right end of the Realtime
view band, including when no hardware targets are configured. Cards is the
initial presentation. This toggle does not change the telemetry query.

TARGET: Realtime shows:

- no coverage banner: reporting-target coverage stays expressible in the
  data and in the per-card coverage chips only;
- selected-scope summary cards for load/CPU, memory (one card with separate
  `Sys`, `Uni`, and `GPU` pool rows), storage, hottest temperature, and
  Power; the GPU-utilization chart is a History chart only;
- a target breakdown table headed `Device` whose first column carries the
  three-tone status dot left of the device name (name and annotation keep
  left alignment; hover/tooltip reads `fresh` or `stale` plus `updated at
  {time}`, or `unavailable` plus the safe error code; there is no separate
  `State` column), then uptime/reboot, load/CPU, memory, storage, a
  two-line `GPU usage (%/W)` column (utilization on top, board watts
  underneath), and hottest temperature;
- expandable physical device detail listing only accelerators and
  temperature sensors, shown where a host reports more than one of them.

The view requests current status every five seconds only while the document
is visible. It keeps the last safe target snapshot on a transient request
error and clearly marks it stale. Realtime contains no historical
sparklines; those belong to History. A countdown disc sits immediately right
of the page title in the top bar; the arc is a pure-CSS clockwise drain run
over the active view's poll interval (five seconds for Realtime, sixty for
History) with no JavaScript ticking, restarted on every successful payload
arrival by remounting the disc with a fresh interval, the tone turning warn
past one elapsed interval without data and error past two, and a click
requesting an immediate refresh of the visible view. Realtime answers that
click for control state as well, so the observed mode and any pending operation
arrive with it, exactly as the automatic cycle does.

#### Realtime Visual Encoding

For engine rate tiles, a retained measurement older than the metrics snapshot
belongs in Last reading, even when the engine is currently in the matching
active phase. Realtime requires a live rate basis and a measurement from the
current snapshot. Compat owns retained values and timestamps (spec 60); the UI
only classifies and displays them.

TARGET: Realtime renders the same current status with display-only visual
encodings so a glance conveys level before any number is read. The encodings
never change collection, availability, or history semantics and never add a
health verdict of their own: sensor-reported warning/critical limits win over
the display bands below, and the existing coverage chips remain the source of
truth for availability; a per-card coverage chip renders only when that
metric's coverage state is not `complete`. Numbers stay primary content and
render alongside every visual.

The three tones use the same state colors as the coverage chips:

```
              ok (green)     warn (amber)     error (red)
capacity:      0 ───────┬──── 70 ───────┬──── 90 ──→ 100   (%, of pool/limit)
activity:      0 ───────┬──── 60 ──────┬─── 85 ───→ 100    (%, utilization)
```

- **Two ramps.** Capacity ramps (memory pools, storage, filesystem rows)
  turn warn at 70% and error at 90%. Activity ramps (CPU/GPU utilization,
  board power against its reported limit) turn warn at 60% and error at
  85%, because activity readings are expected to spend time mid-scale.
- **Pie gauge** (small dial beside the Load/CPU and Storage card values and
  in the load and storage table cells; ~30 px in summary cards, 16 px in
  table cells): activity ramp for utilization, capacity ramp for storage.
  The accessible name states the metric and the rounded percentage (e.g.
  "CPU utilization 50%"); missing data renders only the muted track with a
  "no data" accessible name and no invented wedge.
- **Three-tone scale bar:** a horizontal bar draws the full scale as a faint
  ok/warn/error gradient marked at the band breaks; the filled portion is
  solid in the current tone and clamps to 0–100%. Missing data renders only
  the empty scale.
- **Memory card (one card, one horizontal three-tone bar per physical pool,
  abbreviated labels, pools never merged):**
  - `Sys`: the system (host-only) memory pool;
  - `Uni`: the unified memory pool — a unified scope shows only this row and
    is never split into system and GPU shares;
  - `GPU`: the dedicated accelerator pool, shown only when usable dedicated
    data is reported; without it the GPU row is hidden, never zeroed.
  - A mixed scope shows `Sys` and `Uni` separately from the sub-pools the
    server reports. A scope that reports no split data at all shows one
    combined `Sys + Uni` bar (a single empty `Sys` bar when there is no data
    anywhere).

  ```
  Memory                                            [coverage chip]
  ┌───────────────────────────────────────────────────────────────────┐
  │ Sys   ┃████████████████░░░░░░░┃   48.1 / 64.0 GiB · 75%    warn  │
  │ GPU   ┃████████░░░░░░░░░░░░░░┃   10.2 / 32.0 GiB · 32%     ok   │
  └───────────────────────────────────────────────────────────────────┘
  ```

- **Temperature gauge** (hottest-temperature card, the temperature table
  cell, and each sensor detail row): a three-band scale where the fill
  position is the reading within the scale. The scale always extends at
  least 10 °C past the greater of the reading and the error band, so the
  gauge never clips a hot reading. Sensor-reported `warningC`/`criticalC`
  define the bands; where a sensor reports no limits, flat display bands of
  70 °C (warn) and 90 °C (error) apply, to each missing limit
  individually.
- **Power:** a bar against the reported aggregate limit (activity ramp)
  appears only when both draw and limit are present; otherwise the card
  shows draw and notes that no limit is reported.
- **Single-unit capacity captions:** used/total captions render both values
  in one shared unit — the unit of the total, capped at `PiB` (e.g.
  `247 / 365 GiB`, `0.7 / 3.6 TiB`) — so a caption never repeats two units.
- **Unit spacing:** readings join their units without a space (`35.8°C`,
  `120W`, `4.5Wh`); temperature readings render in a fixed width sized for
  the `35.8°C` reading so shorter values align and no column shifts when a
  decimal appears or disappears.
- **Device detail rows:** accelerator rows show utilization, board watts,
  and a fixed-width reading; temperature sensor rows pair the three-band
  gauge with the fixed-width reading.

### History

TARGET: History shows selected-range summary cards and separate charts for:

- target availability and reboot markers;
- CPU utilization and normalized load;
- system/unified memory usage;
- storage usage;
- dedicated whole-device accelerator memory usage when applicable;
- temperature;
- Power (chart title `Power`), with Estimated board energy in the range
  summary;
- GPU utilization (chart title `Average GPU utilization`).

Each chart uses the common aligned timeline and visibly preserves gaps.
Tooltips identify the summary semantic, target, timestamp, value, and coverage.
When `Summary + targets` is selected, the summary line is visually strongest
and target lines remain distinguishable without relying on color alone.
Hovering a populated History point or reboot marker shows its tooltip immediately
using the shared instant chart-tip behavior also used by LLM Usage; it must not
rely on the browser's delayed SVG `<title>` tooltip.

A changed `bootId` between valid samples creates a reboot marker on the first
sample from the new boot. A reboot after an unavailable gap is still shown,
but Hardware Monitor does not claim whether it was an orderly shutdown,
external power loss, firmware reset, or OS crash.

Realtime keeps the latest observed reboot marker visible for the remainder of
that boot while the transition remains in retained history; it does not show
the marker for only one polling interval. A missing/`unknown` boot id or an
explicit host collector error neither creates a marker nor erases the most
recent proven transition.

TARGET: Changing Scope, Series, or Range cancels/ignores superseded requests so
a slower old response cannot overwrite a newer selection. History does not
poll on the five-second Realtime cadence; it refreshes on entry, selector
change, manual refresh, and at most once per minute while visible. History
does not fetch control state; control state follows the Realtime cadence and is
unchanged by selector changes.

## Storage and Migration

TARGET: Hardware samples use normalized numeric tables keyed by target and
collection time. `hardware_sample` records source time, collection state, safe
error code, scalar host metrics, and the version. Resource dimensions and value
tables retain per-filesystem, accelerator, and temperature detail. Target/group
display metadata and agent credentials remain deployment configuration rather
than telemetry rows.

CURRENT: Every normalized sample is reconstructed and revalidated before it is
used for current status, history, or reboot detection. `target_id` must be a
stable id matching `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`; `collected_at` and
non-null `source_sampled_at` must be non-negative safe integers; and the
version, scalar values, child values, and collection state must be mutually
consistent. An `ok` row must contain a complete snapshot, while a `partial`
row must contain a partial snapshot. Both snapshot-backed states require a
non-null `source_sampled_at` equal to the reconstructed snapshot's
`sampledAt`. `ok` and `partial` rows must have no collection error; an
`unavailable` row must have no snapshot, a null `source_sampled_at`, and one of
the bounded collection error codes `timeout`, `response_too_large`,
`invalid_json`, `invalid_snapshot`, or `unavailable`.
Malformed rows are skipped, diagnosed with bounded metadata only, and must not
hide an older valid sample or make a status/history request fail.

TARGET: Existing `hardware_telemetry_samples` rows are migrated transactionally
through the validated snapshot parser into the normalized tables, then the
legacy table is dropped. Existing `comfyui_telemetry_samples` rows are retired
and deleted; they are never copied into hardware history or interpreted as
fleet totals. See `25-telemetry-storage-and-retirement.md` for the migration
and retirement contract.

The ComfyUI Ops agent remains responsible for ComfyUI service/plugin/model
operations. Hardware collection code may be shared as a library during
transition, but the deployed hardware endpoint and its token remain
read-only and independent.

## Security and Operational Failure Rules

TARGET:

- Each target has an independent token; rotating one does not interrupt the
  others.
- The Hub fetches only statically configured private endpoints and never
  accepts a browser-supplied agent URL.
- Configuration parsing fails closed for duplicate target ids, duplicate
  group ids, a target referencing an unknown group, missing credentials, or a
  non-private endpoint when private deployment mode requires one.
- Agent and Hub errors are bounded and sanitized before storage or Admin
  display.
- One failed target degrades coverage but does not fail the whole endpoint.
- Restarting the Hub does not erase stored history or the latest valid sample.
- A topology change preserves history by stable target id. Removing a target
  hides it from current selectors but does not rewrite historical rows.
- Endpoint views are a read-time join of the live endpoint registry and the
  static configuration; they add no stored state, write path, or credential.
- Topology endpoint entries expose only the endpoint id, name, enabled flag,
  and bound target ids. They never expose endpoint base URLs or API keys.
- Configuration parsing fails closed on an `endpoints` entry outside the
  stable-id format; a dangling binding (endpoint later deleted from the
  registry) is tolerated and produces no view.

## Automated Acceptance

TARGET: Agent tests cover `/proc` CPU/memory parsing, delta-based CPU
utilization, filesystem deduplication, hwmon labels/limits, multiple
accelerators, NVML `N/A`, partial collectors, response limits, token auth, the
absence of process/container data, and, in rootfs mode, that every probe
(including the host mount table read through PID 1 and every `statvfs`)
happens below the `HARDWARE_AGENT_ROOTFS` prefix while reported mount points
stay unprefixed, with unset-prefix behavior unchanged.

TARGET: Server tests cover:

- three agents polled concurrently and stored under distinct target ids;
- one failed Spark node producing partial cluster/fleet coverage without
  zero-filling or suppressing Rebecca/the other node;
- every summary formula in the aggregation table;
- unified memory not being rendered or counted as a second accelerator pool;
- memory split into separate system (host-only) and unified sub-pools for
  mixed scopes while the combined totals and history memory percent stay
  unchanged;
- unsupported, not-applicable, and temporarily failed metrics having distinct
  coverage semantics;
- remote filesystems being excluded from local storage totals;
- per-metric coverage when one collector is unsupported;
- aligned buckets, peaks, gaps, the seven-day bound, and the 1,000-point cap;
- boot-id changes producing reboot markers without assigning an unproven
  shutdown cause;
- power integration refusing to bridge a gap over 45 seconds;
- selector validation and secret/error redaction;
- legacy Rebecca sample isolation;
- endpoint join: one endpoint bound to two targets in different groups
  resolves both targets under `endpoint:<id>`;
- `endpoint:<id>` for an unknown id returns the stable `invalid_scope`
  error; an endpoint with no bound targets, enabled or disabled, resolves
  to an empty target set rather than an error, while a disabled endpoint
  with bound targets still resolves those targets but produces no Admin
  Scope option;
- `endpoints` entries outside the stable-id format fail configuration
  parsing, while a dangling binding id does not;
- topology responses expose endpoint id/name/enabled/targetIds and never
  endpoint base URLs or API keys.

TARGET: Admin tests cover:

- Realtime and History being separate views;
- the URL scope/series state driving every card and chart while the page
  renders no scope or series control (History `Range` is the only in-page
  selector);
- `Last 7 days` changing every History request/chart to the same window;
- Spark cluster scope showing one cluster summary and two distinct node
  series/rows;
- fleet scope showing Rebecca plus both Spark nodes and a correctly labeled
  summary;
- stale timestamps and partial coverage remaining visible;
- realtime visual encodings: tone ramps, pie gauges for CPU and storage
  beside the card values, the per-pool Memory card (separate `Sys` and `Uni`
  rows for mixed scopes, one `Sys + Uni` fallback row for scopes with no
  split data, one `Uni` row for unified scopes, host-only `Sys` + `GPU` rows
  with a hidden-not-zeroed `GPU` row without dedicated data), single-unit
  capacity captions, the temperature gauge with sensor limits winning over
  the 70 °C / 90 °C display bands and the unclipped scale, and power bars
  only against a reported limit;
- the topbar countdown disc: a pure-CSS clockwise drain started by the
  active view's poll interval (5 s Realtime, 60 s History), restarted by a
  remount on payload arrival, warn past one elapsed interval, error past
  two, and a click requesting an immediate refresh;
- the two-line `GPU usage (%/W)` table column with utilization above board
  watts, no separate `State` column, and the three-tone status dot left of
  the device name; no coverage banner; unit-joined fixed-width temperature
  readings (`35.8°C`) and power readings (`120W`);
- the `Device`-headed breakdown table with one three-tone status dot per
  row whose tooltip carries `fresh`/`stale` with `updated at`, or
  `unavailable` plus the safe error code;
- hidden-document polling pause and superseded-request protection;
- the absence of `ComfyUI attributed VRAM`, `Other GPU processes`, and
  `ComfyUI container` cards/copy;
- endpoint scopes: a URL `scope=endpoint:<id>` pinning every card and chart
  to that endpoint, and a stale, disabled, or unknown endpoint scope falling
  back to `fleet`.

## Approved Implementation Decisions

1. **Architecture**: use the separate read-only hardware agent rather than
   adding Spark access to the privileged ComfyUI Ops agent.
2. **Scope**: include System/unified memory plus dedicated whole-device
   accelerator memory while excluding every process/container attribution
   metric and remote filesystem.
3. **Selectors and retention**: use the five presets, seven-day raw retention,
   and `Last 24 hours` as the default History range.
4. **Summary semantics**: sum only additive quantities; use average GPU
   utilization, weighted CPU utilization, and hottest temperature for their
   respective non-additive summaries.
5. **Endpoint views**: one Scope option per eligible self-host endpoint under
   the shared selector (level-one tabs remain `Realtime` and `History`);
   per-target `endpoints` bindings in the static configuration; read-time
   join with the live registry; no storage, poller, or collector changes.
6. **Sidecar form**: the agent also runs as an unprivileged Docker sidecar
   with a read-only host root bind and `HARDWARE_AGENT_ROOTFS`; the reviewed
   rebecca/spark systemd agents are unchanged in this revision, and
   containerized endpoints adopt the documented sidecar pattern.
7. **Realtime presentation**: per-pool memory rows with `Sys`/`Uni`/`GPU`
   abbreviations that never merge (mixed scopes use the separate system and
   unified sub-pools; a scope with no split data falls back to one
   `Sys + Uni` row), `Power` as the display name of the board-power metric in
   both views, single-unit capacity captions (the total's unit applied to
   both values, capped at `PiB`), level-one tabs rendered with the shared
   SquareTabs component, scope and series as URL-only shareable state with
   the History `Range` selector the only in-page control pinned to the top
   left of the page body, no coverage banner, a two-line `GPU usage (%/W)`
   table column (utilization above board watts) with the three-tone status
   dot left of the device name instead of a `State` column, device detail
   limited to accelerators and temperature sensors, unit-joined fixed-width
   temperature readings, and the topbar countdown disc as a pure-CSS
   clockwise drain that restarts on every payload arrival via remount,
   turns warn past one elapsed interval and error past two, and requests an
   immediate refresh on click.

### History performance contract

Target: render populated History charts within five seconds for the current
three-target seven-day telemetry corpus under representative server/network
conditions. Verify cold 24-hour and seven-day windows, not just cached tab
switches. Measure server calculation and browser rendering separately.
Preserve every sample's bucket means/peaks, energy gaps, coverage, missing-data
semantics, corrupt-row rejection and reboot markers; no optimistic zeroes or
silent sample dropping to meet the latency target.

Pre-window reboot lookup must use bounded descending header batches and only
hydrate individual candidates until a valid previous boot is found. It must
not reconstruct full resource histories before the requested range. History
controls remain responsive while loading; stale/superseded responses must not
replace a newer selection. Production inspection is read-only; deploying a
performance fix to production requires the separate release authorization.

Resource hydration may losslessly batch child rows in sample-ID chunks in SQLite to
avoid a second million-row JS allocation graph. It must still hydrate every
resource in deterministic order and run the normal corrupt-snapshot validator;
no hottest-only projection may hide corruption in a colder sensor.

Further query-plan refactoring may group temperatures by sample before JSON
transfer, using indexed per-sample sensor reads instead of globally sorting
every temperature reading. This is an internal, lossless optimization: sensor
dimension order, null readings, range boundaries and corruption rejection must
remain unchanged. Benchmark against the preceding implementation on the same
corpus; do not infer a cold-query improvement from a response cache.

History-only in-memory representations may retain only the hottest non-null
host sensor **after** the complete stored snapshot has passed the normal
validator, including every colder/null sensor, duplicate id and partial-state
check. This must preserve first-sensor tie ordering and accelerator precedence;
Realtime/status still returns all sensors. Raw hydrated payload references
may be released immediately after validation. This is an internal refactor,
not a change to storage, telemetry sampling or the returned history series.
Summary aggregation may accumulate scalar metrics directly by collection
timestamp instead of retaining per-timestamp snapshot lists and intermediate
metric arrays. It must preserve chronological summation, core/device weighting,
last reported capacities, first maximum-temperature ties and distinct-target
coverage. Series that are not returned need not be calculated.

Verification record (2026-10-27):

- Exported only hardware telemetry into an isolated, network-disabled test
  container on the production host; the running service and original database
  were not changed. The corpus contains 120,945 collection attempts and
  1,289,741 temperature readings across three targets.
- With the same two-CPU / 1,536 MiB test limits, the original calculation took
  10.55 s for 24 hours and 24.74 s for seven days. The optimized implementation
  measured 1.12 s and 4.89 s respectively. Seven-day timings remain sensitive
  to host contention and do **not** establish the five-second end-to-end
  acceptance target.
- Complete 24-hour and seven-day response JSON matched the original exactly,
  including all series, coverage, energy and reboot markers.
- A local browser preview loaded the captured 1.06 MB 24-hour response and
  populated all nine charts in 0.41 s. This measures frontend loading/rendering
  with a fixture backend, not live production network or server latency.
- Full server tests: 778 passed, 9 skipped. Admin tests: 212 passed.
  Admin/server builds and repository lint passed. Production deployment and
  live end-to-end latency acceptance remain outstanding.

Follow-up indexed-temperature verification (2026-10-27):

- Replaced global sensor-row sorting with indexed, ordered per-sample reads;
  JSON transfer now carries the sample id once per sensor array rather than
  once per reading. No schema, response, sampling or cache policy changed.
- Six alternating before/after runs in isolated, network-disabled containers
  used the same corpus, original runtime image and two-CPU / 1,536 MiB limits.
  Median calculation time changed from 1.11 s to 1.02 s for 24 hours and from
  5.20 s to 4.90 s for seven days. Seven-day results ranged from 4.63 s to
  5.06 s after the change; this still does not guarantee five-second
  end-to-end latency. These are uncached application calculations, not
  cold-OS-page-cache measurements.
- Both complete response JSON documents matched the preceding implementation
  byte for byte. Additional regression coverage checks changing and null
  readings, dimension order, interleaved targets, range boundaries and
  sample-id reads.
- Raw-history paging and single-pass target aggregation experiments were
  reverted because they did not demonstrate a consistent overall benefit.
- Server tests: 779 passed, 9 skipped; server build, repository lint and
  25 Mermaid renders passed. Chrome loaded all nine charts for both 24-hour
  and seven-day ranges against the optimized backend and an offline telemetry
  copy. No running Matrix or production instance was changed.

Follow-up allocation/aggregation verification (2026-10-27):

- Summary calculations now accumulate scalar totals directly by timestamp,
  then compute bucket statistics in chronological order. Resource sums avoid
  temporary arrays, unused series are not aggregated, redundant storage-header
  copies are removed, and raw payloads are released after full validation.
  History retains only the validated hottest host sensor; Realtime retains
  every sensor. Storage and response contracts are unchanged.
- Three alternating before/after runs against the immediately preceding
  implementation used the same isolated runtime, corpus and resource limits.
  Median calculation times changed from 0.972 s to 0.903 s for 24 hours and
  4.682 s to 4.026 s for seven days (about 14% faster). The final seven-day
  runs took 3.939–4.026 s. These measurements do not establish live
  end-to-end latency or cold OS page-cache performance.
- Complete 24-hour and seven-day responses matched byte for byte. Nine
  seven-day combinations of fleet/group/target scope and all three series
  modes also matched the preceding implementation's full-response hashes.
- Regression coverage includes unequal CPU core and GPU device weighting,
  unaligned samples, missing and zero capacities, last valid values, negative
  temperature ties, accelerator precedence, corrupt null sensors and full
  Realtime sensor preservation after History reads.
- Server tests: 782 passed, 9 skipped. Server build, repository lint,
  `git diff --check` and all 25 Mermaid renders passed. Chrome populated all
  nine charts for both ranges against the final optimized backend and offline
  corpus; temporary test UI/server were closed. Matrix and production remain
  unchanged, with no release, version, commit or tag operation.
