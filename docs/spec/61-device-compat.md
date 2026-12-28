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
state under `~/.rinca/engine`, and run at user login via a
LaunchAgent or scheduled task. On Windows a limited, interactive task scoped to
the installing user's logon starts the native Engine tray directly. Its engine-shaped
status icon, per-Hub connections, reconnect and exit are independent of Fleet's
three-ship formation. Exit succeeds; failures use the existing task restart policy. The
verified console CLI contains the GUI image, with both installed under the
artifact digest to retain update rollback. No Windows Service is required.
Both support auth-on pairings and auth-off LAN
without storing the install token. Report `macOS` or `Windows`. Linux, Windows
and macOS start inference-capable but idle unless explicitly monitor-only.
Never infer a backend from a port, hostname or device family. Only configured
LLM services provide routes. Before inventory the service Skill asks whether
to search a specific directory (default No); only an explicit Yes and a
confirmed path permit a scoped read-only search.
Agent binaries must not embed an operator's home directory. Resolve default
enrollment and hardware-control paths relative to the runtime user's home,
retaining the existing relative service paths. Explicit environment paths take
precedence. Without an absolute home, require an explicit enrollment state
path rather than writing credentials in the working directory.

An explicit `HUB_ENGINE_SERVICES_CONFIG` enables the local service catalog
(`/bin/sh` or Windows `cmd.exe`); Linux mode switching is not probed.
Desktop telemetry covers uptime, CPU, RAM and home volume; Apple Silicon
reports unified memory. Linux runs in the systemd user unit
`hub-engine-daemon.service` with state in `~/.rinca/engine/` and env
prefix `HUB_ENGINE_*`. One authenticated TCP listener (`8192`) serves
inference and model discovery only. The former pull-based HardwareMonitor and
HardwareControl Connect services are retired as inbound surfaces: monitor
snapshots, mode transitions, control commands, and events run over the
daemon's persistent device-initiated connection to the Hub, authenticated by
the single device token (63). Each Hub pairing gets one such connection and
one device token; the listener's bearer credential is the provider API key of
the pairing's self-host endpoint, a distinct trust domain.

Engine traffic stays on configured loopback origins. Engine-device enrollment does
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

## Operator-triggered Engine updates

Run the same trusted Hub's `/engine/enroll.sh` (Linux/macOS) or `/engine/enroll.ps1`
(Windows) as the installing user with `--check` or `--update`, without TOKEN.
No argument retains enrollment. Both modes require the unified installation,
never enroll or change pairings, service configuration or login policy, and use
only the public platform artifact endpoint. Compare its HEAD digest with the
installed **wire** digest (Linux marker or desktop executable name), not the
unpacked file hash. Check reports drift without downloading; equal digests
require no restart. A difference means this Hub publishes a different build,
not necessarily a newer one. Update verifies the download against HEAD before
switching executables, preserves stopped state and rolls back on immediate
startup failure. This is a local process check, not a Hub connectivity test.

## Manual services and inference routing

With the [manual configuration](24-hardware-monitor.md#opt-in-manual-services-config-v1),
`engine.capabilities.engines` lists LLM IDs and names only. Missing, null or empty
means no inference endpoint. `GetStatus.panel` replaces `modes` and
`SetMode.service` takes `{id, action}` instead of a mode. Never mix the two.
Every announced LLM uses the stable Hub endpoint ID `engine:<enrollment>:<service>`
and the daemon path `/services/<service>`, inheriting the pairing address, scope
and credential. The enrollment itself is not an inference target. The configured
daemon returns 404 for unscoped inference requests or unknown service IDs; it
never routes by array position or fails over when a model stops. Hardware
topology and endpoint scopes use the same service-qualified endpoint IDs.
The existing model selector and duplicate-model rules still apply.

Without configured services, the daemon publishes no controls and returns
503 for authenticated inference while keeping the readiness route available.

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

No installer asks for a hardware family. Memory architecture is independent:
`HARDWARE_MEMORY_ARCHITECTURE` may override automatic detection (`unified`
on Apple Silicon and known unified Linux hardware, otherwise `host-only`).
All installers are noninteractive. Monitoring starts by default. The display
name defaults to the hostname; optional `deviceName` in `engine-services.json`
overrides it on each live connection (1–120 characters, no control characters).
A name-only file needs `version: 1` but no service entries. Removing the override
restores the original name. This changes only the device and its endpoint label. The enrolled name
is admin-only display metadata (63): shown in Admin and used for the self-host
endpoint record, never exposed in user-facing model catalogs. The
installer checks the host configuration and verifies the local service before
enrolling.
New devices omit `profile` in `POST /engine/enroll`; the Hub accepts legacy
IDs for display only.
The Hub mints the single device token and returns it once for the daemon's
credentials file; the pairing's provider API key is generated by the daemon
and declared once at enroll (63). The daemon
dials the Hub immediately to open its persistent connection — at the Hub's
published tailnet dial address on an auth-on Hub, at the configured URL on an
auth-off Hub (63). Tailnet
admission is verified at completion as below.
Re-running the command repairs an abandoned installation, resumes a pending
redeem with its original proof, or attaches an independent upstream. Preserve
valid pairings and user configuration. A transport failure never authorizes
replacement. If ownership is ambiguous stop and show actionable instructions.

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
pairings are retired. LAN origins use independent slots in the shared registry.
On first installation the stopped legacy runtime's private files remain as
inactive rollback copies; they are not read on subsequent starts.

## Single-Hub implementation

The managed installer no longer bootstraps or queries the system Tailscale
package on any platform: the daemon embeds its own tailnet node per Hub
pairing (63). The initial command needs Bash and curl or Windows PowerShell 5.1. Unmanaged enrollment
continues to use the embedded node and never touches the host's Tailscale
client.

Managed registration needs no running model. The Hub grants control when
an authenticated device announces configured services; Admin can revoke it (63).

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

Enrollment finalize runs no inbound Hub probe: the daemon verifies local
listener readiness without a model, and from the
first dial onward the Hub re-validates fresh, contract-conformant snapshots on
the device-initiated connection — a device that cannot deliver them simply
reads as offline. The installer reports completion when the Hub accepts the
enrollment and returns the device token. The flow never triggers a mode
switch. No usage prompt is shown. An explicitly restricted worker
(`HUB_ENGINE_MONITOR_ONLY=1` or a saved worker checkpoint) has no inference endpoint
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

Add services to the watched configuration (24). The daemon announces them
without a restart or re-enrollment. No package or sudo policy is changed.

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

One device runtime shares telemetry, service state and command arbitration.
All platforms use a single private `~/.rinca/engine/`, one `runtime.json`,
one `engine-services.json` and one service. `pairings/` contains one directory
per managed Hub ID or LAN origin (`lan-` plus its origin digest). No LAN keys
belong to a managed node. Preserve old installations during migration; never
silently overwrite conflicting local credentials or service configuration. An origin identifies a destination, not proof
of identity: only an explicit operator enrollment creates a slot. The installer
verifies existing registrations. Only explicit enrollment with a fresh command
or authoritative retirement allows re-pairing; updates never do so.
A new attempt gets separate proof, credential, and state. A live runtime must
acknowledge a local bind before submission. LAN devices share a listener on
port 8192 per private IP; only live LAN keys on that interface are accepted.
Managed-only and explicitly restricted installations open no LAN port.
Recognized legacy units must be quiescent before moving private state. Keep
rollback files separate from the active runtime and fail closed on ambiguity.
A revoked upstream cannot affect other registrations. `hubs` reports local
state without printing credentials. `lan-enroll <origin>` takes a fresh
one-time token on stdin (not argv); prefer the Hub-generated command.

One daemon runtime can pair with multiple managed Hubs, each backed by its own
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
may have at most one active pairing per managed Hub. The same enrollment
UUID resumes its checkpoint. A fresh explicit Admin command for the same
Hub ID, HTTPS origin and Headscale origin requests a new device identity,
not an update or a test of the previous connection. Stage an independent
admission before quiescing the matching worker. Keep a private rollback copy
until the new node binds and redemption succeeds; on failure restore the old
slot and keep the new checkpoint for a retry. No old live node is required.
Do not touch LAN, other Hub slots, shared configuration or service definitions.

After successful redemption the new device requests retirement of the old
registration over its own Tailnet via `POST /engine/status`. Require the new
device credential and proof of the old credential bound to both IDs and this
Hub (HMAC-SHA256 over `engine-retire:<hubId>:<oldId>:<newId>`, keyed by the
raw SHA-256 digest of the old device token, lowercase hex output). Never
transfer the old credential. Missing old records are already retired. Retry
transient cleanup errors without rolling back the new device. A URL, DNS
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
