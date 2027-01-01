# Unified Device Enrollment and Credential Model

Status: design agreed in the `refactor/device-naming` worktree; owner document
for device naming, enrollment, device tokens, and tailnet isolation across
both device kinds. Specs 61-device-compat, 61-hub-device-gateway, and
62-hub-fleet-gateway-api-protocol keep their protocol
details and must be reconciled with this document before implementation.

This spec replaces two ad-hoc joins (the Fleet API-key pairing and the
device-compat enrollment) with one mechanism and two device kinds: engine
devices and fleet devices.

## Enrollment terminology

Two kinds of device join a Hub — engine devices and fleet devices — named
by their owner tables, not by a class discriminator column. Everything about
joining is shared.

| Concept | Name | Notes |
| --- | --- | --- |
| Engine device | — | Linux, macOS or Windows host running the device agent (platform installation: spec 61): inference engine compatibility, telemetry, control. Renamed from the historical `device-compat`/`compat` label, which now only describes the engine-compatibility layer inside the agent. |
| Join action (both) | **enroll** | The words `onboard` and `pair` are retired. |
| One-time bootstrap secret (both) | **enrollment token** | 24 h, single-use, minted by the Hub. |
| Tailnet join | **tailnet admission** | Single-use tagged Headscale PreAuthKey, ≤10 min. |
| Network mode | **auth-on / auth-off** | A Hub runs exactly one mode, derived from its configuration: auth-on Hubs must manage a Headscale and move every post-enrollment device exchange onto the tailnet; auth-off (trusted-LAN) Hubs run zero tailnet and everything stays on the plain network (see Network mode and transport binding). |
| Tailnet membership | **embedded per-Hub node** | Each Hub pairing embeds its own tailnet node inside the agent (tsnet), with private state and its own node identity. Agents never use or touch the host's Tailscale client, so a user-installed client coexists untouched. |
| Long-term device credential (both) | **device token** | Exactly one per device per Hub enrollment (a device enrolled with several Hubs holds one token per Hub, as gateway credentials already map Hub URL → token today). Minted by the Hub at enroll, returned once, stored hashed. |
| Inference credential (engine devices only) | **provider API key** | The `self_host_endpoints` credential used by the Hub target router and by explicitly allowed direct clients. Separate trust domain; not a device credential. |
| Isolation unit on the tailnet | **tag** | `tag:engine` for engine devices; `tag:fleet-<key>` for one owner key's fleet devices. |
| Removal | **unenroll** | Replaces `unregister`, `revoke`, and `unenroll` as appropriate; token revocation without device removal stays available as an admin action on the device row. |
| Device rows | `fleet_devices` and `engine_devices` (+ per-surface `fleet_enrollments` / `engine_enrollments`), structurally parallel tables (decided). No `class` column; the table identity is the distinction |
| Per-key quotas | `HUB_MAX_DEVICES_PER_KEY` and `HUB_MAX_PENDING_ENROLLMENTS_PER_KEY` (surface-neutral prefix; engine devices are Hub-global and exempt, the quota guards fleet keys) |
| Engine-device binary | **`hub-engine-daemon`** (renamed from `device-compat`) | Hard cut per the compatibility policy: new release artifacts, unit `hub-engine-daemon.service`, env prefix `HUB_ENGINE_*` (replacing `DEVICE_COMPAT_*`; tailnet admission keeps the surface-neutral `HUB_HEADSCALE_*`), state dir `~/.rinca/engine/`. `compat` survives only as the name of the engine-compatibility package/layer inside it (`internal/devicecompat`). |
| Fleet-device binary | **`hub-fleet-gateway`** (renamed from `hub-gateway`) | Same hard cut: package `hub-fleet-gateway`, home `~/.hub-fleet-gateway/` (replacing `~/.hub-gateway/`, `HUB_GATEWAY_HOME` renamed accordingly), commands `hub-fleet-gateway enroll|run|upgrade`. |

For an installed Engine, use the [token-free check and update modes](61-device-compat.md#operator-triggered-engine-updates) rather than issuing a new enrollment.

## Enrollment flow (both kinds)

1. A browser session (Fleet UI for fleet devices, Admin UI for engine
   devices) asks the Hub to mint an enrollment token. The Hub stores
   `enrollments(id, token_hash, owner_key_id?, tag, expires_at)` in the
   owning surface's enrollment table;
   `owner_key_id` comes from the authenticated session, never from a device
   request body.
   Fleet only requests a token on **Create enrollment token**, not on open or
   platform changes. Until creation succeeds, hide the command; on failure
   show an error and allow retry. Both platforms share the same single-use
   24 h token. Pass it to `/fleet/enroll.sh` or `/fleet/enroll.ps1` as `TOKEN`
   (Bash environment assignment or PowerShell `$env:TOKEN`), never in the download URL.
   The connector clears the variable before launching child processes.
2. The UI renders one install/enroll command embedding Hub URL + token
   (engine: `curl -fsSL <origin>/engine/enroll.sh | TOKEN=<secret> bash` or
   `$env:TOKEN='<secret>'; irm <origin>/engine/enroll.ps1 | iex`). The Hub
   continues to serve `/enroll.{sh,ps1}` for older Engine commands. Engine enrollment
   tokens are 16 random bytes (22 base64url characters), valid once for up to
   24 h. Never put them in a download URL or persist them in agent settings.
   Only device registration and admission may present the token. Treat shell
   history and copied commands as sensitive until redemption or revocation.
3. On the device, the agent redeems the enrollment token once:
   - tailnet admission (auth-on Hubs only): the Hub mints a single-use
     PreAuthKey carrying the DB-recorded tag; the agent's embedded per-Hub
     node joins the Hub-managed Headscale;
   - device registration: the Hub generates the 32-byte device token
     (base64url, 43 chars), persists only `sha256(token)`, and returns the
     token once for the agent to store in its credentials file. In auth-on
     mode the response also carries the Hub's tailnet dial address.
4. The agent dials the Hub and keeps a persistent device-initiated
   connection (see Connection direction). In auth-on mode the dial address is
   the Hub's own tailnet address — published in the redeem response,
   persisted by the agent beside the device token, and used for every later
   device request; the configured public Hub URL is retained only as the
   bootstrap and re-enrollment address. In auth-off mode the configured LAN
   URL is the dial address.
5. On auth-on Hubs, the Hub verifies the expected tag and address on the
   node that joined with this enrollment's own Headscale admission key
   before consuming the enrollment token. Same-tag nodes from an earlier
   enrollment do not qualify. A routine reconnect resumes its existing
   pairing; a new Fleet enrollment joins a fresh node.

For token-bearing Fleet enrollment, the bootstrap reply stages an inactive
Hub-generated device token and returns the dial address. The Gateway saves
the staged credential privately, then confirms on the device surface using
that credential and its protocol version. Only a successful confirmation
creates the device row and consumes the enrollment token, atomically. A
failed attempt leaves the enrollment token usable until its original expiry;
a new bootstrap replaces the staged credential. Confirmation with the same
active device credential is idempotent if its reply was lost.

Fleet enrollment no longer accepts a Hub API key from the device. The
key↔device binding is remembered server-side in the `enrollments` row.
Trusted-LAN/auth-off keeps its zero-token direct join as the existing special
case.

Multi-Hub keeps the current device-side model: enrollment is per Hub, the
device stores `Hub URL → device token + dial address` credentials and dials
each enrolled Hub with that Hub's token. Tailnet membership is embedded per
pairing (Network mode and transport binding): a device paired with several
auth-on Hubs holds that many simultaneous, independent node identities, and
transport/routing stays isolated per Hub pairing. The host's Tailscale client
is never involved.

Re-enrolling Fleet against the same configured Hub URL creates a new device
registration and replaces the local pairing for that URL once enrollment
succeeds. It does not require the old registration to be removed first and
does not revoke it implicitly: the old Fleet device and, on auth-on Hubs,
its Headscale node remain until explicitly removed. The old device still
counts against the owner's quota. Pairings for other Hub URLs are unchanged.

## Network mode and transport binding

A Hub runs exactly one network mode, derived from its configuration and never
negotiated per device or per connection:

- **auth-on** (authenticated Hub, the default): the Hub must manage a
  Headscale — the `HUB_HEADSCALE_*` settings are required, and starting an
  authenticated Hub without them is a configuration error. From the moment
  enrollment completes, every device↔Hub exchange travels the tailnet and
  only the tailnet: the shared device surface (`transports`, `connect`,
  device `revoke`/`unenroll`) and the engine inference and metrics
  forwarding. The plain network carries enrollment bootstrap alone — the
  minted install command, script and binary download, tailnet admission
  itself, the redeem, and any later re-enrollment.
- **auth-off** (trusted-LAN mode, the explicit `TRUSTED_LAN_MODE=1` opt-in):
  the Hub runs zero tailnet. Agents must not
  install, start, or require Tailscale or any tailnet membership: enrollment,
  device connections, and the engine data plane all stay on the plain/LAN
  network, where LAN reachability is the deployment's trust boundary, exactly
  like client access to the Hub itself.

Consequences of the binding:

- No fallback across modes. On an auth-on Hub a tailnet outage is handled by
  the existing backoff-and-retry against the persisted dial address; agents
  must never downgrade a live device session to the public URL, and the Hub
  rejects device-surface requests that arrive over the plain network with
  403 `tailnet_required`. Bootstrap endpoints stay plain-reachable in both
  modes.
- The Hub resolves its own tailnet dial address through Headscale. The node
  must match both the configured Hub tag and `compat-<Hub instance ID>`, the
  name of the embedded ingress node. A previously installed Hub may still
  share the tag; never fall back to it, even if it is the only tagged node.
  An optional `HUB_TAILNET_DIAL_URL` overrides discovery. If an auth-on Hub
  cannot identify a unique address, enrollment and continuation replay must
  report `hub_dial_address_unavailable` rather than hand out an unusable
  response. The device surface
  is served at that address over plain HTTP (WebSocket for `connect`): the
  WireGuard tailnet already provides transport encryption and peer
  authentication, so no TLS certificate is terminated inside the tailnet
  and no CA is deployed for the device plane. Overrides must be HTTP
  origins with a literal tailnet IPv4 address; the Hub rejects hostname
  overrides at startup because embedded device routes require a literal IP.
  No reverse proxy terminates device traffic, and forwarded headers do not
  make a request count as a tailnet arrival for the mode gate. The gate
  itself is the arrival network — the device-surface listener bound to the
  dial address, or a tailnet source address — never a header.
- A managed enrollment without an explicit address override can also advertise
  `dial_peer` (the stable Hub ingress name and configured Hub tag). Engine and
  Fleet keep this hint alongside `dial_url`. For each new device-plane TCP
  connection, resolve the peer within the pairing's authenticated Tailnet map,
  requiring both exact name and tag and one unambiguous online IPv4 address.
  Retain the published port. No OS DNS, public bootstrap fallback, cross-pairing
  search or selection by tag alone. Missing/ambiguous membership means retry.
  Older records and operator-pinned addresses retain literal-IP behavior;
  upgrade and re-enroll legacy clients before changing the ingress IP. Ordinary
  application upgrades do not rotate the ingress and need no re-enrollment.
- One daemon or gateway holds one embedded tailnet node per auth-on Hub
  pairing under that pairing's private state directory — its own identity,
  joined with the Hub-issued tagged PreAuthKey, logged out at unenroll.
  Memberships are independent and simultaneous; the host's Tailscale client,
  if present, keeps its own identity and networks untouched.
- Engine devices on an auth-off Hub declare a LAN data-plane address instead
  of a tailnet address, and there is nothing to verify against a Headscale:
  the Hub checks the address shape and the declared provider API key, and
  LAN reachability carries the trust. The Linux installer discovers that
  address as the source of the route to the Hub: it resolves the Hub URL
  host to an IPv4 first (`ip route get` rejects hostnames), then requires an
  RFC 1918 result; the operator pins the address with
  `HUB_ENGINE_LAN_ADDRESS` when the auto-discovered route is wrong, and a
  failure names the host, the resolution, and the pinned-address retry.

## Mode-matrix e2e verification

Every combination of device kind and network mode ships with one end-to-end
suite, because a mis-set mode is exactly the drift a unit test cannot see (an
authenticated Hub without Headscale that still forced tailnet data planes
passed every test in the pre-binding codebase):

| Suite | Mode | Proves |
| --- | --- | --- |
| engine auth-on | authenticated Hub + Headscale | mint → admission → redeem (dial address returned) → dial over the tailnet address → data plane on `100.64/10` → device-surface request over the plain network refused `tailnet_required` → unenroll retires node and token |
| engine auth-off | trusted-LAN Hub, zero tailnet | enroll with no admission step → LAN data plane declared and forwarded → inference round-trip → an agent-side check proves no tailnet node was created |
| fleet-device auth-on | authenticated Hub + Headscale | same enrollment chain on the fleet surface → `transports`/`connect` over the dial address → one Pi session operation round-trip → 401 retirement path |
| fleet-device auth-off | trusted-LAN Hub, zero tailnet | zero-token join → connect over the LAN URL → one Pi session operation round-trip |

Wiring (no orphan suites): `test:deploy` owns the script and network-mode
startup regressions. `test:e2e:devices:engine` and `test:e2e:devices:fleet`
own the device matrix. All remain in the required deploy shard. The old
`test:e2e:deploy` umbrella and its subcommands still work as aliases. Each
matrix suite is an `e2e/devices/<surface>-<mode>.test.sh` in exactly one group; a suite that no `package.json` script reaches does not count as
shipped. The `<mode>` half is `auth-on`/`auth-off` and the `<surface>` half is
the device kind as spelled in the table above, so the four cell suites are
`engine-auth-on`, `engine-auth-off`, `fleet-device-auth-on` and
`fleet-device-auth-off` (the engine pair keeps the `engine-` surface the
engine row already uses; the pattern does not mandate the longer
`engine-device-` spelling). Neither of the two unreferenced lab scripts keeps
a separate identity: the full isolated enrollment lab became the engine
auth-on suite, and the cross-instance transport scenario that the isolated
tailnet lab carried now ships as the engine-device group's
`engine-daemon-tailnet.test.sh`. That suite is not a matrix cell — it is the
one place two independent Headscale controls, deliberately colliding Tailnet
IPv4s, swapped pairing credentials, fail-closed dialing on node loss,
interrupted-login recovery, and the Hub-rendered policy's v4/v6 reachability
matrix (including engine↔fleet denial) are proven, properties a single-Hub
matrix cell cannot reach. `scripts/test-suites.test.cjs` pins the table: every
listed suite must exist, carry the budget, and be reachable from exactly one
group script.

Harness contract:

- The wall-clock budget is a first-class assertion: each suite records its
  own duration and fails when it exceeds five minutes, so a suite cannot
  silently drift from "fast e2e" to "slow e2e". Slow is a failure, not a
  warning.
- Determinism over realism: binaries are built before the clock starts, the
  fixture CA is generated locally, and nothing inside the timed window may
  reach the public internet — the whole scenario runs on one Docker network,
  with the "LAN" being that network and the tailnet provided by a
  Headscale container.
- Linux deploy CI stages all five Gateway binaries once from the runtime
  image for both Fleet suites. An incomplete bundle fails the lab; local
  runs without a bundle build from source. A comment in the device copy of
  `connect.sh` keeps its revision distinct for the upgrade assertion without
  changing the binaries or the Hub's release.
- Suites assert the mode boundaries themselves, not just the happy path:
  starting an authenticated Hub without `HUB_HEADSCALE_*` must fail as a
  configuration error, and an auth-on suite must observe at least one
  refused plain-network device-surface request (or an injected equivalent)
  so the 403 gate cannot rot into dead code.
- Failure post-mortem keeps the existing `LAB_KEEP=1` convention; every
  unproven step exits nonzero, per the established `deploy/tests/*.test.sh`
  behavior.

### Real-world behavior is scripted, not pre-release manual

A pre-release human-clicking matrix is not a gate: every real-world property
this feature depends on must be a scripted run that exits nonzero and emits
machine-checkable evidence. Mapping:

- Dual-Hub pairing on one host, deliberately colliding Tailnet IPv4s,
cross-tailnet isolation, swapped-credential refusal, tailnet-outage
fail-closed plus recovery, and container restart keeping the embedded
node's identity without re-enrollment: inside the engine and fleet auth-on
suites (one Docker network can drive all of it; outage is a paused Headscale
container or dropped route, restart is `docker restart` of the agent).
- Published-layout upgrade as one transaction with rollback after an
injected failure: inside the suite of the kind being upgraded, by installing
an older layout first and upgrading. Device images preinstall any runtime
the product itself requires (Node for the Pi worker sidecar) during image
build, before the timed window, so fleet upgrade coverage never smuggles a
package download into the five-minute budget.
- Properties Docker cannot show — the real service manager (launchd, systemd
user unit) and the Windows pseudo-terminal: an os-matrix pack, still a
script with an exit code and evidence output, run by a machine on each
native host type: the macOS host itself, a systemd-capable Linux container
image for the user-unit path, and the Windows runner executing one command
and emitting a JSON report (enrollment through Connect-PTY lifecycle:
interactive session, interrupt cadence, no orphan worker, restart
recovery). The `node.exe` + bundle launch rule and termination order are
asserted by this pack, mirroring the experiment that validated them.
- Engine onboarding must also pass from a fresh auth-on device without an
  injected interruption: execute the Hub-issued installer, observe the user
  service and the enrolled device, prove inference, restart without consuming
  a second enrollment, and verify retirement. The interrupted continuation and
  trusted-LAN variants remain required.
- [Native onboarding](../design/linux-onboarding-platform.md) owns the Linux
  Engine and Fleet happy paths for both modes. Use four fresh, disposable
  GitHub-hosted runners. The agent and its service manager must be native;
  the Hub and optional Headscale are disposable lab containers. Never use a
  developer host or an existing Hub. The macOS and Windows Fleet smoke jobs
  retain `test:platform:fleet-smoke` against an isolated loopback trusted-LAN Hub.
  Each Fleet job executes the served connector with a fresh one-time
  enrollment. It must observe the native service, the enrolled device online,
  and a new Pi session answering `hello world` through the Hub with a local
  deterministic model. Check unenrollment and publish credential-free JSON
  evidence per OS. No production credentials, external model calls or
  Docker Desktop are needed. The existing network fault labs remain separate.
- Require the Fleet release build and a stable check per native OS directly
  in the main branch ruleset. Every PR must run all three legs without a
  per-OS skip; missing evidence fails that leg. Do not run the native suite
  in the Linux deploy shard or call that shard green on the basis of a native
  suite skip. The Hello World smoke is not a substitute for dedicated
  interrupt cadence and no-orphan-worker coverage on Windows.
- A step counts as verification only when its execution is scripted to
produce an exit code and evidence artifacts; a human reading a report is
allowed, a human performing steps is not.

## Connection direction (control, monitor, events)

Engine devices adopt the Fleet Gateway model: the agent dials the Hub and
keeps one persistent, device-initiated WebSocket connection. Engine and Fleet
share a client-side WebSocket Ping every 10 seconds with a 15-second Pong
deadline. A silent path closes only the affected socket and triggers normal
transport discovery; pairing and the authentication boundary remain intact.
Engine handles hardware requests in order without blocking the socket reader.
For pinned ingress peers the existing status refresh reports changes in path
classification (direct, peer relay, DERP candidate or unknown), not peer keys,
endpoints or payloads. A DERP candidate is not proof of packet delivery.
The Hub does not
open an independent UDP/QUIC device listener. The daemon authenticates on the shared device-connection
surface of spec 62 (`GET /api/fleet/device/transports` and
`/api/fleet/device/connect`, Bearer device token); those routes serve both
device kinds and the Hub dispatches by the authenticated device row. Monitor
snapshots, mode/profile transitions, control commands,
and device events are request/response frames plus push events on that
connection, carrying the existing proto message payloads as frame bodies.
The Hub never dials into a device for these surfaces, and devices
do not accept inbound control traffic.

Consequences:

- The device token is presented by exactly one party (the device) and checked
  by exactly one party (the Hub). The Hub stores only the hash. The former
  plaintext `monitor_token` and `control_token` columns and the
  `registration_token` concept disappear entirely.
- Tailnet ACLs tighten to device→hub plus the single
  `hub → tag:engine:8192` data-plane allowance and intra-tag traffic;
  inbound `hub → :8192` control access is no longer required.
- The device-generated `registrationReceipt` is removed. Each Engine installer
  persists a local continuation proof before redeeming so it can replay a finalize
  whose response was lost. The managed installer also binds Tailnet admission to
  this proof; it is not a general enrollment credential.
  Installer and public binary reads do not consume the enrollment token, and
  transport failures before finalization leave it usable until its TTL expires.
- "Enable control" becomes a scope bit on the device row (plus the tag ACL);
  the 15-minute control-grant command and `control_token` are removed.

## Data plane (engine inference) stays HTTP

Engine inference capacity is a shared Hub resource: any API key whose
self-host access is enabled (the existing per-key setting toggle controls
whether the key may use self-host models) may be routed to enrolled engine
devices. Self-host endpoint rows are Hub-global, not per-key.

The user-facing model catalog exposes provider and model id only. The device
display name (defaulting to the enrollment hostname) is admin-only: it may
appear in Admin verify/diagnostics but never in user-visible catalogs or
errors. Duplicate model ids from several devices are resolved server-side by
the existing provider-priority routing; no device identifier is exposed to
disambiguate for users.

LLM traffic does not ride the device-initiated connection. Enrolled engine
devices remain ordinary self-host provider endpoints in the target router
(`12-target-provider-routing.md` unchanged): the Hub forwards standard
OpenAI-compatible HTTP/SSE to the device's data-plane address — the tailnet
address on an auth-on Hub, the declared LAN address on an auth-off Hub —
using the **provider API key**, stored and used exactly like every other
provider key (plaintext in `self_host_endpoints`). For engine endpoints the
daemon generates this key and declares it once at enroll; the data-plane
listener checks it as its bearer credential. The Hub does not follow
HTTP redirects from an enrolled engine, including its model discovery and probes.

- The provider API key is a distinct trust domain from the device token:
  rotating or revoking one never invalidates the other. Engine endpoint keys
  are generated by the daemon at enroll, so rotating one means the daemon
  re-declares it, which today only re-enrollment does; disabling the
  endpoint never touches the device token.
- Direct client access to a device is opt-in per deployment via tailnet ACL
  (on an auth-off Hub, LAN binding and local firewall); the default keeps
  `:8192` reachable only from the Hub.
- Engine enrollment requires a reachable authenticated daemon listener, not
  a live model or service configuration. An idle engine stays inference-capable;
  the LAN installer checks the guarded daemon readiness endpoint before redeem.
  A device explicitly enrolled as a monitor-only worker uses `monitorOnly`,
  omitting the data plane entirely — no base URL,
  no provider API key, no self-host endpoint — while still dialing and reporting
  telemetry. No reverse HTTP tunnel is built.
- Rationale for not tunneling inference over the device connection: SSE would
  need re-framing and flow control, an extra store-and-forward hop, and a
  message-size regime incompatible with the 1 MiB control frame budget, in
  exchange for one already-ACL-protected listening port.

## Tailnet isolation and trust chain

All enrolled devices of an auth-on Hub join that Hub's Headscale through
their embedded node. Tags are assigned
server-side inside the PreAuthKey (`aclTags`); the device has no channel to
assert or alter its tag. The hostname/platform the device submits are display
metadata only.

Policy is generated by the Hub from the `*_enrollments` and device tables and
uploaded to its dedicated Headscale. Auth-on startup reconciles and reads
back the policy before listening; a missing, rejected or mismatched policy
blocks startup. LAN-only skips this gate. Runtime synchronization failures
are reported and retried. Policy generation rules:

- Tag names are derived from the immutable owner-key id via a hash
  (`tag:fleet-<hash>`), never from user-editable key names or display names,
  so no user-controlled string enters the policy document. The human-readable
  mapping lives only in the Hub UI.
- Headscale route/exit-node auto-approval is disabled for device tags: an
  enrolled device may not advertise routes or act as an exit node, so it
  cannot attract other tenants' traffic.
- If IPv6 is enabled on the tailnet, the generated policy covers v6 addresses
  and cross-tag v6 unreachability is an acceptance test.

Default deny plus:

- `any device tag → hub` on the configured device TCP port only (default
  `443`). Bootstrap on the public network is separate.
- `hub → tag:engine` restricted to the data-plane port (`:8192` inference
  forwarding); the Hub needs no inbound reach to fleet devices, which serve
  no listening port. The engine daemon's `:8192` listener binds only its
  tailnet address on an auth-on Hub (installer behavior), so it is
  unreachable from the host's LAN unless explicitly re-bound.
- `tag:X ↔ tag:X` (intra-tag only). For `tag:engine` this means all engine
devices are mutually reachable: they are one admin-owned trust domain with no
per-key tenancy, matching the Hub-global engine device table.

Properties: fleet devices under one owner key reach each other and the Hub;
they cannot reach other keys' fleet devices or engine devices; engine devices
reach the Hub and each other; fleet and engine devices coexist on one tailnet
per Hub, the tag partition being the isolation, never separate networks. A
leaked enrollment token is the only way to join the
wrong group (24 h, single use). Defense in depth: the tailnet ACL enforces
reachability; the device-token-authenticated connection enforces device
identity independently of the network layer.

### Quotas and residual cross-tenant surfaces

- Fleet unenroll first durably marks the device as removing, invalidates
  its token and disconnects any live connection. The Hub removes and verifies
  removal of the node under that enrollment's admission. Only after Headscale
  confirms removal does the Hub delete the Fleet row and report success.
  Failure leaves removal pending and retryable, including after restart. No
  wait for an online device or a grace period for delivering a 401 is required.
  Device-initiated unenroll uses the same Hub cleanup; local unpairing does not
  require the Hub to be reachable. Uninstall reports remote success only on
  204, and reports queued cleanup only on the Hub's 503
  `device_removal_pending`. A 401 establishes credential rejection, not node
  removal. Both device kinds also queue admissions from naturally expired,
  unused enrollments for durable cleanup and read-back. LAN-only has no node to remove. Deleting the
  owner's API key cascades the same guarantee: every admission its enrollment
  rows still name — joined or not — is durably queued for expiry and node
  removal inside the key-deletion transaction, so a Headscale outage or a Hub
  restart between commit and confirmation cannot strand the node, and the
  queue drains to a read-back confirmation like any other removal.
- On authoritative credential invalidation (an authentication 401 for the
  stored device token against an otherwise healthy Hub connection, or the
  Hub closing the live device connection as unauthorized — not
  transient DNS/TLS/network/timeout failures), each device agent clears that
  Hub's stored pairing credential locally, stops dialing it, logs one
  plain-language `enroll again from the Hub` hint, and otherwise stays idle.
  The agent service, the pairing's embedded tailnet node, and other Hub
  pairings are untouched; a fresh enrollment re-pairs without reinstalling. Transient
  failures keep the existing backoff-and-retry behavior unchanged.
- Per-key quotas (anti-DoS on the tailnet and the policy document):
  `HUB_MAX_DEVICES_PER_KEY` default 20 and
  `HUB_MAX_PENDING_ENROLLMENTS_PER_KEY` default 5, enforced per fleet owner
  key. The device limit is checked in the same transaction that consumes
  the token and inserts the device. Defaults are fixed,
  not admin-adjustable at runtime; only the environment variables override
  them. If the device quota blocks re-enrollment, the Gateway tells the
  operator to remove an old device in Fleet → Devices and retry.
- The Hub is the only principal that crosses tags. Every code path where
  user input influences a Hub-originated outbound request (target selection,
  base URLs, callbacks) is an isolation decision point and must be reviewed
  as such; the device frame protocol identifies the device by its
  authenticated connection, never by a device field in the request body.
- Same-key devices are mutually reachable without further authorization by
  design: the API key is the isolation boundary.
- In auth-off (trusted-LAN) deployments there is no tailnet at all: agents
  run no tailnet node, network-layer isolation does not apply, and only
  application-layer scoping plus the LAN boundary remain (Network mode and
  transport binding).

## Credential storage

- Generation: 32 bytes CSPRNG, base64url (43 chars), on Hub or agent per
  surface today; unified to Hub-generated device tokens.
- Verification storage: single SHA-256 of the token (NIST keeps SHA-2/SHA-256
  post-quantum category 5 for preimages, no retirement date; Grover lowers
  preimage work to ~2^128, still infeasible; high-entropy tokens need neither
  slow hashing nor salt). SHA-3/BLAKE3 migration is explicitly out of scope.
- No plaintext device-credential columns remain anywhere in the database.
  Provider API keys keep their existing plaintext storage as a provider
  credential class, unchanged.
- Device tokens carry no scopes; per-device capability (control enabled or
  not) lives only on the device row. After an authenticated enrolled device
  announces a usable control surface, the Hub auto-grants that capability;
  Admin revocation is sticky across reconnects until explicit re-grant.
- Transport-level confidentiality and integrity are provided by the
  WireGuard tailscale protocol (hybrid KEM by default), not by a
  device-plane TLS terminator or by hash selection.

## Compatibility policy

Per the repo default (AGENTS.md): no compatibility shims. Everything fixable
by re-enrolling is a hard cut:

- Old device-compat enrollments and fleet `fleet_devices` tokens become
  invalid; operators re-enroll with the new one-line command.
- `DEVICE_COMPAT_MONITOR_TOKEN_FILE`, `DEVICE_COMPAT_CONTROL_TOKEN_FILE`, and
  the multi-token env split collapse into a single device-token credential.
- New tables; no data migration of enrollment/token rows. Instance
  databases that predate data version `20260702.8` keep the retired
  `device_compat_enrollments` table until a deploy-time data migration drops
  it; until then the Preview refresh policy classifies it as retained
  instance data so its presence never fails the cross-instance audit.
- The system Tailscale client dependency is retired: agents embed one
  tailnet node per Hub pairing (tsnet); every existing install re-enrolls,
  and installers neither install nor query Tailscale.
- Existing deployments that combined trusted-LAN mode with a configured
  Headscale must remove the `HUB_HEADSCALE_*` settings before restart; the
  combination becomes a startup configuration error under the mode binding,
  with no migration and no auto-disable.
- The fleet gateway becomes a single Go program with an unchanged Node Pi
  worker sidecar; Node remains a prerequisite for Pi itself, not for the
  gateway.
- Hub and agents exchange `protocol_version: 1` at enroll/connect; mismatch
  rejects with "upgrade the agent and re-enroll".
- `/api/fleet/onboard` and the `compat` route families are renamed to the
  enroll vocabulary without legacy aliases.
- Binary/package renames (`device-compat` → `hub-engine-daemon`,
  `hub-gateway` → `hub-fleet-gateway`) include their env prefixes, state
  directories, unit names, and release artifact names; existing installs are
  replaced, not migrated in place.

## Naming reconciliation for existing specs

When reconciling owner specs with this document: "onboard/pair" → "enroll";
"device-compat device" → "engine device"; the `device-compat`
binary → `hub-engine-daemon` and the `hub-gateway` binary →
`hub-fleet-gateway` (rename lands with this refactor; until then specs must
not extend `compat` to mean the engine-device kind); `unregister/revoke`
(device) → "unenroll";
`registration token` → "device token".

## Lifecycle diagrams

This section is a review aid: it re-states the normative sections above as
flow diagrams and adds nothing to them. Code anchors for cross-checking:
`server/src/fleetEnrollments.ts`, `server/src/engineEnroll.ts`,
`server/src/engineHeadscale.ts`, `server/src/fleetDevices.ts`
(joint dispatch on the shared surface), `server/src/fleetDeviceConnection.ts`,
`server/src/engineHardwareFrames.ts`, `hub-fleet-gateway/tailnet.js`,
`cmd/hub-engine-daemon/dial.go`.

### One mode decides everything (the redeem path and the transport)

One deployment decision — the network mode — decides both the enrollment
path and the steady-state transport. Earlier drafts kept two independent
gates (a Headscale-configuration gate and a trusted-LAN token gate), and the
freedom to combine them is exactly what let deployments drift into a
half-tailnet state: an authenticated Hub without Headscale whose engine
installer still demanded a Tailscale nobody had configured. The mode binding
collapses the gates:

| Mode | Decided by | Consequences |
| --- | --- | --- |
| auth-on | authenticated Hub (the default: `TRUSTED_LAN_MODE` unset): `HUB_HEADSCALE_*` required, enforced at startup | enrollment runs admission; from redeem onward the device dials the Hub's published tailnet address only, and the Hub refuses device-surface requests arriving over the plain network |
| auth-off | `TRUSTED_LAN_MODE=1` (explicit trusted-LAN opt-in): zero tailnet | no admission, no tailnet node anywhere; only the trusted-LAN zero-token join may skip the enrollment token, every other redeem still presents one; everything stays on the LAN, where LAN reachability is the trust boundary; leftover `HUB_HEADSCALE_*` settings alongside trusted-LAN mode are a configuration error |

```mermaid
flowchart TB
    A["Hub deployment configuration"] --> B{"authentication mode"}
    B -- "auth-on (default)" --> C["Headscale mandatory: HUB_HEADSCALE_* required at startup"]
    C --> D["enrollment: admission with tagged single-use PreAuthKey, redeem carries the tailnet address a node of that tag owns, redeem response carries the Hub tailnet dial address"]
    D --> E["steady state: every device request goes to the tailnet dial address, plain-network device-surface requests get 403 tailnet_required, tailnet outage means backoff, never public fallback"]
    B -- "auth-off (trusted-LAN)" --> F["zero tailnet: agents never run or require a tailnet node"]
    F --> G["enrollment on the LAN with an enrollment token or the trusted-LAN zero-token join, engine declares a LAN data-plane address or monitorOnly without one"]
    G --> H["steady state: dial the configured LAN URL, LAN reachability is the trust boundary"]
```

### Fleet device enrollment

```mermaid
sequenceDiagram
    autonumber
    participant UI as Fleet UI (owner API key session)
    participant Hub as Hub
    participant HS as Headscale
    participant GW as hub-fleet-gateway (device)

    UI->>Hub: POST /api/fleet/enrollments
    Hub->>Hub: fleet_enrollments row, the per-owner tag:fleet- tag fixed right here, never device-assertable
    Hub-->>UI: enrollment token (24 h, single use, password-class)
    UI->>UI: render one command embedding Hub URL plus token

    GW->>Hub: POST /api/fleet/enroll/tailnet-key (Bearer enrollment token)
    alt auth-on Hub
        Hub->>HS: mint single-use PreAuthKey, TTL at most 10 min, aclTags = the row's tag
        Hub-->>GW: login_url + key, sealed to the enrollment-token holder, a lost reply replays, a joined-but-unredeemed or expired key is retired with its node and reissued
        GW->>GW: the embedded per-Hub node joins with the issued key, the host Tailscale client is never touched
    else auth-off Hub
        Hub-->>GW: no admission exists, the agent runs no tailnet node and dials the LAN URL
    end

    GW->>Hub: POST /api/fleet/enroll with hostname, platform and tailnetAddress (auth-on, auth-off sends no address)
    Hub->>HS: auth-on only, verify a node carrying this enrollment's tag owns tailnetAddress
    alt tag or address mismatch
        Hub-->>GW: 409 tailnet_registration_unverified, token not consumed
    else verified
        Hub->>Hub: stage only the inactive device-token hash, keep enrollment unused
        Hub-->>GW: staged device_token plus the Hub tailnet dial address (auth-on)
        GW->>GW: save a private staged pairing without the raw enrollment token
        GW->>Hub: POST /api/fleet/device/confirm-enrollment with device_token and protocol_version (device surface)
        Hub->>Hub: atomically consume enrollment and activate device in fleet_devices
        Hub-->>GW: 204 (idempotent for the same active credential)
        GW->>GW: promote the pairing under its Hub URL
    end
```

### Engine device enrollment

```mermaid
sequenceDiagram
    autonumber
    participant AD as Admin UI
    participant Hub as Hub
    participant HS as Headscale
    participant DA as hub-engine-daemon installer (device)

    AD->>Hub: POST /admin/api/engine/enrollments
    Hub-->>AD: enrollment token (engine devices are Hub-global, name hint is admin-only)
    AD->>AD: render one command embedding Hub URL plus token

    DA->>Hub: POST /engine/tailnet-key (Bearer enrollment token)
    alt auth-on Hub
        Hub->>HS: mint single-use PreAuthKey with the deployment engine tag
        Hub-->>DA: the key, managed pairings seal it to a continuation proof so an interrupted join recovers
    else auth-off Hub
        Hub-->>DA: no admission exists, the daemon will bind and declare a LAN data-plane address
    end
    DA->>DA: the embedded per-Hub node joins with the issued key (auth-on only), then local readiness: the engine and telemetry are proven up before the Hub enrollment is consumed
    DA->>Hub: POST /engine/enroll declaring the data-plane address (tailnet on auth-on, LAN on auth-off) plus the device-generated provider API key, or monitorOnly omitting the data plane entirely, managed installs add hubInstanceId and the continuation proof
    Hub->>HS: auth-on only, verify the admission key's node owns the declared data-plane address, auth-off just shape-checks the LAN address
    alt verification fails
        Hub-->>DA: refused without consuming the enrollment token
    else verified
        Hub->>Hub: consume the token, insert engine_devices, the device id equals the enrollment id so endpoint, card and frame keys stay one identity
        opt not monitorOnly
            Hub->>Hub: register self_host_endpoints keyed engine:enrollment-id with a plaintext provider API key, an independent trust domain
        end
        Hub-->>DA: device_token plus the Hub tailnet dial address on auth-on Hubs, managed installs seal it so a finalize lost on the wire replays to the continuation holder
    end
```

Installer scripts and the six published binaries are public and contain no
registration secrets. `POST /engine/enroll/context` authenticates the enrollment
Bearer token and returns the enrollment UUID and mode-specific admission context.
Successful registration atomically replaces the stored enrollment hash with an
unmatchable tombstone. Even the original installer cannot reuse that token.
A lost finalize response can be recovered during the original TTL only with
`recoveryId` and the independent private continuation proof, without a token.
Revoked, expired, or non-recoverable enrollments remain rejected.

When a managed installer is run, it compares the Hub's architecture-specific
artifact digest with the locally installed release. A changed artifact is
verified before replacing the shared daemon and restarting its service. An
unchanged artifact is not downloaded; a Hub deploy does not itself trigger
updates on devices.

### Shared connection surface and joint dispatch

```mermaid
flowchart LR
    F["fleet device running hub-fleet-gateway"] -->|"GET transports, then connect, Bearer device token"| AUTH
    E["engine device running hub-engine-daemon"] -->|"identical surface, Bearer device token"| AUTH
    AUTH{"authenticateDeviceConnection: token hash resolves against exactly one device table"}
    AUTH -->|"fleet_devices row"| S1["fleet session: op frames for Pi sessions, kanban, images"]
    AUTH -->|"engine_devices row"| S2["engine frame plane: hub.hardware.* proto frames as JSON, connection announces monitor and control capability"]
    S2 --> C["control_enabled scope bit on the device row: auto-granted after the authenticated device announces control; Admin revocation is sticky and explicit re-grant requires the device to be online"]
```

### Steady-state tailnet posture

Default deny plus exactly three allowances, rendered and uploaded by the Hub
alone; `autoApprovers` stay empty so no device can advertise routes or act
as an exit node. Fleet devices listen on nothing: the Hub has no inbound
rule toward them. Fleet and engine share this one tailnet; only their tags
separate them. On an auth-off Hub this whole plane does not exist — agents
embed no tailnet node — and only application-layer scoping plus the LAN
boundary remain.

```mermaid
flowchart TB
    subgraph TN["Hub-managed tailnet"]
        direction LR
        FA["fleet devices, tag of owner key A"]
        FB["fleet devices, tag of owner key B"]
        EN["engine devices, engine tag, listening on 8192 at the tailnet address only"]
        HUB["Hub node, hub tag"]
        FA -->|"device to hub, any port"| HUB
        FB -->|"device to hub, any port"| HUB
        EN -->|"device to hub, any port"| HUB
        HUB -->|"hub to engine tag on 8192 TCP, the single inbound allowance"| EN
        FA -.->|"intra-tag only"| FA
        FB -.->|"intra-tag only"| FB
        EN -.->|"intra-tag: one admin-owned trust domain"| EN
        FA -.->|"cross-key unreachable"| FB
    end
    CALLER["inference callers"] -->|"OpenAI-compatible HTTP/SSE"| HUB
    ADM["Admin API"] -->|"revoke control; explicit re-grant requires the device to be dialled in"| HUB
    HUB -.->|"inference and metrics forwarding, authenticated by the provider API key, a trust domain independent of the device token"| EN
```

### Retirement: every trigger runs the same pipeline

```mermaid
flowchart TB
    subgraph FT["fleet triggers"]
        direction LR
        T1["owner deletes the device in Fleet UI"]
        T2["device unenrolls itself"]
        T3["owner revokes an unused pending enrollment"]
        T4["owner deletes the API key, cascading its fleet state"]
    end
    subgraph ET["engine triggers"]
        direction LR
        T5["Admin revokes the enrollment"]
        T6["device unenrolls itself on the shared surface"]
    end
    T1 --> A1
    T2 --> A1
    T4 --> A1
    T4 --> P1
    T3 --> P1
    T7["unused enrollment reaches its expiry (either kind)"] --> P1
    T5 --> R{"enrollment already redeemed?"}
    R -->|"yes: device row, token, live connection exist"| A1
    R -->|"no: pending, never redeemed"| P1
    T6 --> A1
    A1["device token invalidated + live connection closed as unauthorized (the device observes this closure or a 401 on its next dial)"] --> A2["fleet: admission key expired, exact node deleted, and removal read back from Headscale"]
    A2 -->|"not confirmed"| A6["503 removal pending; the fenced row persists, a restart-retryable sweep finishes the job"]
    A2 -->|"confirmed"| A3["device row removed; engine devices ride the enrollment row as a cascade, and the self_host_endpoints row plus catalog cache are removed with it"]
    A3 --> A5["policy re-sync: the last device of an owner removes that fleet tag from the rendered document"]
    P1["unused token is fenced; expire its admission and delete any joined node, with durable retry for natural expiry"]
```

### Full lifecycle state machine

```mermaid
stateDiagram-v2
    [*] --> Pending: browser mints the enrollment token, tag fixed
    Pending --> Joined: admission issued, device joined the Hub tailnet
    Pending --> Registered: auth-off Engine or zero-token Fleet, LAN only
    Pending --> Staged: auth-off Fleet bootstrap with token
    Joined --> Pending: key expired or reply lost, Hub retires the node and reissues
    Joined --> Registered: Engine redeem verified tag and address, token consumed
    Joined --> Staged: Fleet bootstrap verified tag and address, token still usable
    Staged --> Registered: Fleet confirms on device surface, token consumed and device row created
    Staged --> Staged: retry confirmation or bootstrap again before expiry
    Staged --> Unenrolled: expired or revoked before confirmation, queue joined-node cleanup
    Registered --> Online: device dials transports and connect with its device token
    Online --> Online: transient failure, backoff and retry, credential untouched
    Online --> RetiredLocally: authoritative invalidation (a 401 on dial, or the Hub closing the live connection as unauthorized) clears only this Hub pairing (gateway credential entry or daemon state file), the pairing's embedded tailnet node is retained for the next re-enroll, other Hubs stay
    RetiredLocally --> Pending: operator mints a fresh token and re-enrolls
    Online --> Unenrolled: unenroll or revoke pipeline above
    Unenrolled --> [*]
    Pending --> [*]: token expired or revoked before redeem, queue cleanup if an admission exists
    Joined --> Unenrolled: enrollment expired or revoked before redeem, queue node cleanup
```

## Open questions

None open. The existing `hub.hardware.*` proto namespace and the Admin
HardwareMonitor page predate this vocabulary and may adopt engine-device
naming in a later pass.

Resolved decisions (previously open):

- Device binaries: `hub-engine-daemon` (from `device-compat`) and
  `hub-fleet-gateway` (from `hub-gateway`), both under the `hub-` prefix.
- Two structurally identical device tables during the transition; single
  table later.
- auth-off / trusted-LAN deployments run zero tailnet — no admission, no
  tailnet node, LAN addresses everywhere — and have no network-layer
  isolation; superseded by the mode binding above, which also makes a
  managed Headscale mandatory for every auth-on Hub rather than optional.
- Engine inference is Hub-global shared capacity gated by the existing
  per-key self-host access toggle.
- Device display names are admin-only; user catalogs expose provider + model
  id only; duplicate model ids resolve by provider priority.
- Per-key quotas 20 devices / 5 pending enrollment tokens, env-overridable
  only.
- Network mode is bound to authentication: auth-on requires a managed
  Headscale and strictly tailnet-only device traffic after enrollment, with
  the plain network reserved for enrollment bootstrap and re-enrollment;
  auth-off runs zero tailnet, LAN addresses everywhere (decided).
- Tailnet membership is an embedded per-Hub node (tsnet) inside each agent,
  never the host's Tailscale client; N auth-on pairings mean N simultaneous
  independent identities (decided).
- A tailnet outage on an auth-on Hub means offline device sessions — the
  agent backs off; there is deliberately no public-network fallback
  (decided).
- The fleet gateway is rewritten as one Go binary plus the existing Node Pi
  worker sidecar, whose files and in-process Pi API usage stay unchanged
  (decided).
- The Go Gateway owns the Pi worker's pseudo-terminal: Charmbracelet ConPTY
  on Windows, Unix pty elsewhere, plain pipes for non-interactive Pi
  operations, direct `node.exe` + bundle launch (never the `.cmd` wrapper),
  and the control-then-close-then-force-kill termination order — all
  validated by the Windows 11 experiment before the rewrite (decided; the
  contract lands in 61's worker process launch and PTY contract).
- Each device-kind × network-mode combination gets a mode-matrix e2e suite
  wired into `test:e2e:devices`, which splits into engine and Fleet groups; the unreferenced `*-lab.sh` scripts fold into the
  engine-device group instead of keeping a separate identity, and every
  suite carries a hard five-minute wall-clock budget treated as a test
  failure when exceeded (decided; see Mode-matrix e2e verification).
- No pre-release manual matrix: dual-Hub isolation, outage fail-closed,
  restart recovery, and transactional upgrade/rollback live inside the
  mode-matrix suites, and service-manager or pseudo-terminal behavior runs
  as scripted os-matrix packs with exit codes and evidence on each native
  host type (decided; see Real-world behavior is scripted).
