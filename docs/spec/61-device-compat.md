# hub-engine-daemon: merged engine-device agent

Status: reconciled with [unified device enrollment](63-unified-device-enrollment.md)
(enrollment, the single device token, connection direction, and tailnet
isolation are owned by that spec; this document describes the engine-device
agent itself). The rename `device-compat` → `hub-engine-daemon` and the
enrollment rework land together as a hard cut: no token compatibility, every
existing device re-enrolls.

[Complete enrollment and multiple Hubs](#complete-enrollment-and-multiple-hubs)
defines the target behavior. See [single-Hub implementation](#single-hub-implementation)
for the first implementation of the managed workflow and its current limits.

## Runtime and deployment

Publish `hub-engine-daemon-{linux,darwin,windows}-{amd64,arm64}` (append `.exe`
on Windows). `/engine/binary` accepts `os` (default `linux`) and `arch`.
Admin returns Bash (Linux/macOS) and PowerShell (Windows) commands sharing
one enrollment. Desktop installers verify the artifact SHA-256, keep private
state under `~/.hub-engine-daemon-desktop`, and run at user login via a
LaunchAgent or scheduled task. Both support auth-on pairings and auth-off LAN
without storing the install token. Report `macOS` or `Windows` and profile
`desktop`. Discover the loopback OpenAI-compatible engine on port 8080
(`HUB_ENGINE_LOCAL_PORT` override); absent a model, default to monitor-only.
Agent binaries must not embed an operator's home directory. Resolve default
enrollment and hardware-control paths relative to the runtime user's home,
retaining the existing relative service paths. Explicit environment paths take
precedence. Without an absolute home, require an explicit enrollment state
path rather than writing credentials in the working directory.

An explicit `HUB_ENGINE_SERVICES_CONFIG` enables the local service catalog
(`/bin/sh` or Windows `cmd.exe`); Linux mode switching is not probed.
Desktop telemetry covers uptime, CPU, RAM and home volume; Apple Silicon
reports unified memory. Linux runs in the systemd user unit
`hub-engine-daemon.service` with state in `~/.hub-engine-daemon/` and env
prefix `HUB_ENGINE_*`. One authenticated TCP listener (`8192`) serves
inference and model discovery only. The former pull-based HardwareMonitor and
HardwareControl Connect services are retired as inbound surfaces: monitor
snapshots, mode transitions, control commands, and events run over the
daemon's persistent device-initiated connection to the Hub, authenticated by
the single device token (63). Each Hub pairing gets one such connection and
one device token; the listener's bearer credential is the provider API key of
the pairing's self-host endpoint, a distinct trust domain.

Engine traffic stays on loopback (Strata and Basalt on 8080, Rebecca
TensorFold on 8889, Spark TensorFold on 8080). Engine-device enrollment does
not register a Fleet device and does not install a fleet gateway.

On an auth-on Hub, the served installer requires an address from the default
CGNAT range for the data plane, the daemon binds only that address, and
advertises the same address; there is no fallback to a LAN address. On an
auth-off (trusted-LAN) Hub the daemon instead binds and advertises a
reachable LAN IPv4 address, and nothing installs, starts, or requires
Tailscale (63). Manual service configuration defaults to loopback;
remote access requires an explicit bind and transport configuration. Use an
HTTPS Hub for bootstrap on an auth-on Hub; an auth-off Hub trusts the LAN. The Hub operator
places the release's binaries in its data directory under
`hub-engine-daemon/`. Both Hub images include the script.

```mermaid
flowchart LR
  Admin -->|mint or revoke enrollment token| Hub
  Installer -->|script, binary, then enroll| Hub
  Daemon[hub-engine-daemon] -->|persistent outbound connection: monitor, control, events| Hub
  Hub -->|"inference HTTP over the mode network: tailnet or LAN, :8192"| Daemon
  Daemon -->|loopback per service| Engine[Local LLM endpoints]
  Local[Optional service config.json] --> Daemon
  Hub --> DB[(Engine enrollment, device, and endpoint records)]
```

## Modes and rolling upgrade

With the [manual configuration](24-hardware-monitor.md#opt-in-manual-services-config-v1),
`engine.capabilities.engines` lists ordered LLM IDs and names only. Null/absent
means legacy. Empty means no inference endpoint. `GetStatus.panel` replaces
`modes` and `SetMode.service` takes `{id, action}` instead of a mode. Never mix
the two. The Hub resolves child IDs `engine:<enrollment>:<service>` only from
the current connection. They inherit the parent address, scope and credential,
with a `/services/<service>` path. Stopping a worker does not reassign IDs.
The existing model selector and duplicate-model rules still apply.

Without a manual configuration, the agent's `GetStatus.modes` is the selectable catalog; the agent validates
`SetMode`. Rebecca offers `strata`, `strata-comfyui`, `tensorfold`, and
`basalt`; Spark offers `glm` and `dsv41`. The profile table supplies model
facts, dialects and telemetry. Verified transitions update the profile in
process; a failed switch rolls back. The process reconciles the profile from
observed state on startup and retries while no profile is active. The first
active profile starts the background inference sampler. A profile change
retargets sampling and clears the old sample and rates; an in-flight sample
from the old profile must not populate `/metrics` for the new profile.
Unknown rate or running bases in the shared metrics response are JSON `null`,
not empty strings. The active engine profile supplies the inference backend's
stable wire ID and optional human-readable `backend_label`; the Hub forwards
that label to the card instead of maintaining an engine-name table. Basalt
reports `backend: "basalt"` and `backend_label: "Basalt"`.

The v1 `mode` enum fields keep their original field numbers and meanings.
New agents publish both `mode` (for original modes) and the additive
`mode_id`; they accept either request form. New Hubs use `mode_id` with a
catalog-capable agent and the original enum with a legacy agent. A legacy
Hub cannot select modes that did not exist at its release. An agent from the
unreleased string-only branch must be upgraded along with its Hub.

## Enrollment lifecycle

Open **Engine device enrollment** in the Realtime hardware page body, above
the Cards/List content. The button remains available with no configured targets
and does not appear in History. The Hub's existing Admin session and CSRF
checks govern token issuance and revocation in authenticated mode; Trusted LAN
uses its existing Admin policy. In both modes, the administrator mints a
24-hour single-use enrollment token without selecting an API key or entering
a name. The generated installation command is profile-neutral. On an auth-on
Hub it also performs tailnet admission (63) before starting the daemon; the
join runs in the daemon's embedded per-Hub tailnet node, so no system
Tailscale installation or login is required and the host's Tailscale client,
if present, is never disconnected or reconfigured. On an auth-off
(trusted-LAN) Hub the installer runs zero tailnet: no admission step, no
tailnet node, and the data plane uses a LAN address. The installer never
asks a human to install or log into Tailscale. Hubs that
do not manage Headscale must run auth-off (trusted-LAN); an authenticated
Hub without a managed Headscale is a configuration error (63).

On the device,
the installer asks the operator to select `rebecca` or `spark` independently of
the hostname, unless `HUB_ENGINE_HOST` is already set. Non-interactive
installs require that variable; an unsupported profile fails locally without
consuming the token. The installer also prompts for the display name; Enter
accepts the short hostname. Without a terminal, the installer uses the short
hostname unless `HUB_ENGINE_DEVICE_NAME` is provided. The enrolled name
is admin-only display metadata (63): shown in Admin and used for the self-host
endpoint record, never exposed in user-facing model catalogs. The
installer checks the host configuration and verifies the local service before
enrolling.
The device sends its configured profile in `POST /engine/enroll`; the
Hub records the reported ID for display only, not for configuring the device.
The Hub mints the single device token and returns it once for the daemon's
credentials file; the pairing's provider API key is generated by the daemon
and declared once at enroll (63). The daemon
dials the Hub immediately to open its persistent connection — at the Hub's
published tailnet dial address on an auth-on Hub, at the configured URL on an
auth-off Hub (63). Tailnet
admission is verified at completion as below.
Existing installations are not overwritten by the one-line installer; they are
replaced (63 hard cut).

For an auth-on Hub, the installer exchanges the enrollment token once at
`POST /engine/tailnet-key` for a single-use, non-ephemeral, tagged key
valid for at most ten minutes and carrying the Hub-assigned `tag:engine`.
The configured private Headscale management API
and credential are never exposed to the installer. The advertised data-plane
IPv4 must match the node registered with that exact key before the Hub accepts
registration. Unenroll expires the key and removes only nodes admitted by that
key. A failed managed join must be retried with a new enrollment token after
revoking the failed one. The two access modes use the same procedure.

Enrollment atomically consumes the token, records the engine device and its
device token hash, and creates a self-host endpoint whose ID is derived from
the enrollment UUID, not the display hostname. The Hardware Control Panel [automatically discovers this
endpoint](24-hardware-monitor.md#deployment-configuration) when the enrolled
data-plane origin (tailnet or LAN per the Hub's mode) matches a configured
monitor target. It never creates a Fleet
device or uses an API key. While enrollment is open, the Admin list receives
authenticated server-sent snapshots on connect and after mutations. A periodic
read covers disconnected clients and advances the expiry display. Pending and
expired tokens can be revoked. Unenrolling removes the device record, its
device token, and its endpoint, disconnects the live connection, logs out the
managed Headscale node, and leaves Fleet records alone (63).
Removing the Hub records does not uninstall the host service. Stop it locally
if no longer needed. On macOS, boot out `gui/<uid>/org.rinca.hub-engine-daemon`
and remove its plist in `~/Library/LaunchAgents`; on Windows, stop and unregister
the current user's `Rinca-Engine-<SID>` task. Retain private state until all
pairings are retired. A desktop LAN installation is bound to its original Hub
and enrollment; do not reuse it for a different enrollment.

## Single-Hub implementation

The managed installer no longer bootstraps or queries the system Tailscale
package on any platform: the daemon embeds its own tailnet node per Hub
pairing (63). The initial command needs Bash and curl or Windows PowerShell 5.1. Unmanaged enrollment
continues to use the embedded node and never touches the host's Tailscale
client.

Managed registration verifies models and inference telemetry locally, and
probes whether mode control is operable, before committing the registration
and creating a pairing-owned card. Control is not published merely because enrollment succeeded or sudo exists.
After enrollment, the Hub automatically grants mode control when the authenticated
device announces a usable control surface; Admin can revoke that grant per device
(63). The local probe only decides whether automatic granting can ever succeed. The Spark profile
publishes mode controls only if both supported units and non-interactive
permissions for their configured operations are available. Rebecca also
checks its user units, writable and valid Strata reserve configuration,
ComfyUI container access and unattended Breeze permissions when that unit
is installed. These checks don't start or stop an inference service. When the
necessary checks fail, the daemon uses the discovered fixed inference profile
without mounting the control service.
When local model discovery is ambiguous, rerun with `HUB_ENGINE_STATIC_PROFILE`
set to the intended known inference profile. Existing manual targets are not
migrated. A verified pairing can override the live card as described below.

After local readiness, a failed Hub check retains the prepared service and
managed node. The same enrollment command can resume on the original Hub and
Tailnet while its enrollment token is unexpired and unredeemed; a consumed or
expired token requires a fresh token (63: reconnection replaces resumption;
the former device-generated registration receipt is removed; the continuation
proof stays only inside the tailnet-admission recovery). Failures before the local readiness checkpoint may
still require revoking the incomplete enrollment and issuing a new command.

## Complete enrollment and multiple Hubs

### One-command enrollment

For macOS and Windows use the login services in Runtime and deployment above.
Start the local engine before onboarding. Set `HUB_ENGINE_MONITOR_ONLY=0` to
require a ready engine instead of falling back to monitoring, or `1` to skip
inference. For services use absolute command paths and a config writable only
by the operator (on Windows use a private ACL). Retry interruptions with the
same command; both Admin commands reference the same single-use token.

The Linux flow starts on an `amd64` or `arm64` host running a
supported inference service. It does not need Tailscale, the daemon, a legacy
agent, or a hardware target in the Hub. The operator runs one command minted
in Hub Admin and authorizes sudo if needed. The installer installs missing
bootstrap dependencies and the daemon, joins the daemon's embedded per-Hub
tailnet node on an auth-on Hub (an auth-off trusted-LAN Hub runs zero tailnet
and skips this step entirely), and ensures the daemon service recovers after
reboot without an interactive login. No system `tailscaled` installation or
login is required on any mode. The installer does
not replace the inference service or change its active mode. It must not
disconnect or reconfigure an unrelated Tailnet.

The installer detects the existing engine and checks which capabilities are
available. It can ask the operator to disambiguate valid local services. An
inference-only host can enroll without granting mode-switch permissions. The
daemon reports only modes it can manage with the available local services and
permissions; the Hub does not advertise unavailable switches.

The Hub creates the paired inference endpoint and hardware card, wires up
hardware and supported inference telemetry, and enables control only when
advertised and verified. This requires no manual target or endpoint mapping,
config file edit, or Hub restart. If a verified pairing uniquely matches an
existing manual card's data-plane origin within this Hub, override that card's
live endpoint, monitor and control configuration for the life of the pairing.
Keep the card ID and display layout. A pairing without control must not inherit
the manual controller while the override is active. Revocation restores the
manual configuration automatically. Do not migrate history or rewrite runtime
config, and do not guess replacements by hostname, profile, or display name.
With no unambiguous match, create a pairing-owned card. No Fleet or device-side
Admin login is involved.

Enrollment finalize runs no inbound Hub probe: the daemon proves its engine
profile and telemetry locally (the installer's readiness loop), and from the
first dial onward the Hub re-validates fresh, contract-conformant snapshots on
the device-initiated connection — a device that cannot deliver them simply
reads as offline. The installer reports completion when the Hub accepts the
enrollment and returns the device token. The flow never triggers a mode
switch. First-time interactive setup asks whether to run an inference engine
or enroll a monitor-only worker, using the same Hub-issued command in either
case. An explicitly selected monitor-only worker has no inference endpoint
and no data plane on any network: it declares no base URL and no
provider API key, so it neither needs a tailnet-capable network nor serves a
LAN listener — the mode binding never forces a data plane on it. Its
authenticated, fresh
hardware snapshot is required, and model and inference
metrics probes are omitted. It must not publish a self-host inference endpoint
or control capability. Persist this choice across retries and additional Hub
pairings; failed or ambiguous engine discovery must not silently select it.
Interrupted enrollment can be retried without duplicating records;
revocation cleans up resources owned by that pairing, including its managed
node, without affecting the engine or unrelated registrations.

### Enable control on an existing pairing

Admin flips the control capability bit on the device row (63) and the Hub
sends an enable-control instruction over the daemon's existing connection.
The daemon checks the installed engine and permissions without starting or
stopping any engine. It may restart the daemon itself
when graduating a fixed engine profile to an observed, controllable profile.
No package for an inference engine is installed and no sudo policy is changed.
A missing dependency is reported without changing the pairing.

Before publishing control, the Hub requires the Admin grant, then verifies
read-only control status over the pairing's authenticated connection. It
publishes control atomically without changing the paired endpoint, card
identity, enrollment state, or Tailnet node. The former short-lived
enable-control command, its independent control credential, and the
lost-response receipt ceremony are removed: the device token already
authenticates the connection, and capability lives on the device row.
Existing pairings remain independent when the daemon starts sharing a
controller.

### One daemon, independent Hub pairings

One daemon runtime can pair with multiple Hubs, each backed by its own
Headscale. Each pairing has its own Tailnet connection, node identity, device
token, and persistent connection. Isolate transport and routing even when two
Tailnets assign the
same address; isolate transport and routing per embedded pairing node. Do not
route a pairing over the host's default
Tailscale login to add a pairing. Pairings must not relay traffic between
Tailnets, and
device tokens issued for one pairing must not work on another. Adding or
revoking a pairing leaves the others and the running engine intact.

The Hub generates and persists a random instance ID independently of its
public URL; it must not be copied into another instance by a data refresh.
The protected installer response reached with the Admin-issued token declares
this ID, the enrollment UUID, and the configured Headscale control origin.
The device pins the tuple of instance ID, enrollment UUID, authenticated
bootstrap origin, and Headscale origin before making host changes. A device
may have at most one active or pending pairing for a given Hub instance; a
new install command for an already paired Hub must not replace it. A URL, DNS
name, IP address, or self-reported instance ID alone does not prove identity.
A bootstrap over HTTPS to an IP
checks the IP certificate identity; never disable certificate verification.
Endpoints on the same IP need unambiguous bootstrap origins (for example,
distinct hostnames or ports). Changing the bootstrap origin or Headscale
server requires authenticated authorization, not an automatic merge or
replacement based on an instance ID or address supplied by the new server.

Give each managed pairing a distinct embedded tailnet node with private,
persistent state, an explicit Headscale control URL, and its own Tailnet-only
listener. Bind the HTTP handler to the pairing at listener construction;
credentials and peer IPs cannot select another handler. Only the local
inference adapter, hardware collector and device-wide controller are shared.
A Hub using a dedicated network can route directly over its own Tailnet if
routing to the Tailnet prefix fails closed when its interface is unavailable.
Otherwise the Hub must use a per-instance Tailnet connector with no direct
fallback. Hubs sharing a host network must use a dedicated network context or
select the matching transport explicitly. Every managed request on an auth-on
Hub, including the initial readiness probes, later inference HTTP, and the
daemon's outbound connection, selects the transport by pairing identity
before using the verified
Tailnet address; it must not infer transport from an editable Self-host URL.
On an auth-off Hub the same requests select the configured LAN URL and no
tailnet exists to select (63). No redirects or fallback transports may carry
managed device credentials off
that network. Never try another pairing or fall back to the LAN, system DNS,
or the host's default route to reach the daemon after a failure on an auth-on
Hub.

The Hubs share one engine, one observed mode, and one device-side controller.
Every paired Hub with the control capability bit set can request a mode switch;
there is no primary Hub or exclusive switching owner. A Hub requests the
switch but does not execute it. The daemon authorizes the request for that pairing,
validates the mode, and serializes transitions device-wide, not per pairing.
While a transition is running, another switch request returns a distinct
switch-in-progress result. It is not queued or automatically replayed. Every
paired Hub with control access can read the same in-progress and final mode
status from the daemon, including the observed mode after a failed transition.
Losing or revoking the initiating pairing does not abort an operation the
controller already accepted.

### Durable enrollment and revocation

Serialize changes to the shared installation and each pairing locally so
concurrent command replays cannot overwrite the running service or pick
competing credentials. Advance a private, atomically written checkpoint only
after the phase's durable outputs can be verified. A matching command may
reuse those outputs or safely redo a phase; it does not reinstall the engine,
restart a healthy shared daemon instance, or disturb an accepted mode switch.
Do not persist the enrollment token: save a non-reversible command
fingerprint. Do not log any bearer values.

| Phase | Evidence and interruption behavior |
| --- | --- |
| Bootstrap validated | Authenticate the Hub response and persist the pairing tuple before side effects. A different command cannot reuse the checkpoint. A new host installing the same token cannot take over a device-owned pending admission. |
| Host prepared | Validate host compatibility and prepare dependencies, executable files, and the service definition idempotently. If stopped mid-write, discard only owned incomplete files; keep a running shared service and any existing Tailnet untouched. Recheck the actual installed artifacts on resume. |
| Admission reserved | Require the unused, unexpired enrollment token for each key reissue or update. The Hub durably records admission before returning usable key material. If the response is lost, the same still-valid admission is recovered or safely retired before issuing a replacement. An issuance interrupted before it is durably recorded must never have returned a usable key; an unrecoverable unreturned key must be short-lived. |
| Node joined | Use an independent persistent userspace node store. On resume, reconcile the recorded admission with actual local node state and the Hub's Headscale node record; do not treat a Tailnet IP as the node identity. If an interrupted join spent a key but the node cannot be resumed, the Hub may retire the exact owned, uncommitted admission and then issue its replacement under the same live enrollment. An identity mismatch, damaged checkpoint or unrelated node fails closed. |
| Listener and local capabilities ready | Start or reconcile just this pairing's listener, verify its exact binding and credentials, and recheck the engine without switching modes. Stopping this pairing must not stop another listener. A crash after startup does not require a new node or new credentials. |
| Hub accepted | Verify managed readiness, then atomically publish endpoint, card, and device token and consume the enrollment token. The returned device token is written to the daemon's credentials file atomically; a lost reply is retried while the token remains unexpired, and a double-commit is idempotent per enrollment UUID. |

An expired or revoked enrollment token never permits continuation, admission
rotation, or resource creation. On revocation the Hub fences further admission
and enrollment commits, removes only its owned Headscale node, and removes
only its pairing-owned records. A running daemon stops the paired listener,
drops that Hub's stored device token, and retires its private pairing state
upon authoritative unenrollment — an authentication 401 from an otherwise
healthy Hub connection (63) — logging one enroll-again hint while keeping the
service and its node identity for a future re-enrollment;
transient DNS, TLS, network and timeout failures are not proof of revocation
and keep retrying unchanged.
A partial failure in cleanup must be safely retryable without reopening an
already revoked admission.

### Acceptance

- Run a real Admin-issued command on a fresh supported host with only its
  inference service. Verify model discovery, a device card with fresh
  telemetry, and control status when available, without preconfiguring the
  Hub or switching modes. Reboot and verify the pairing recovers.
- Pair the same daemon with two real Hubs on two real Headscale instances.
  Deliberately assign the daemon nodes **the exact same** Tailnet IPv4 and use
  TCP 8192 on both. Confirm both Hubs discover models, read fresh telemetry and
  query control status. Swap device tokens and provider API keys between
  pairings and expect refusal.
  Take one Tailnet offline: its Hub must fail closed (no LAN or cross-Tailnet
  fallback), while the other remains healthy. Restore it, reboot the daemon,
  and verify both persistent pairings recover. Revoke one and verify only its
  listener, credentials and managed node are removed.
- On a fresh supported Linux host, stop enrollment immediately before and
  after each durable phase above, including after the Hub issues admission,
  after Headscale consumes the join key, and after the Hub commits readiness
  but before its response arrives. Include a forced process kill and a host
  reboot. Rerun the same command while authorized and count nodes, cards,
  endpoints and service instances after recovery. Verify expired/revoked
  commands and a mismatched pairing cannot mutate the host or Hub.
- Submit different supported switch requests from the two Hubs while holding
  one transition open. Exactly one is accepted; the other receives
  switch-in-progress and never runs later. Drop the initiating Hub connection
  after acceptance; the device still completes or rolls back the operation.
  Once both Hubs can read status again, they report the same final observed
  mode and outcome. Repeat with the other Hub initiating.
