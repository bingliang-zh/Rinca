# Unified Device Enrollment and Credential Model

Status: design agreed in the `refactor/device-naming` worktree; owner document
for device naming, enrollment, device tokens, and tailnet isolation across
both device kinds. Specs 60/61/61-gateway/62 keep their protocol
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
| Engine device | — | Linux host running the device agent: inference engine compatibility, telemetry, control. Renamed from the historical `device-compat`/`compat` label, which now only describes the engine-compatibility layer inside the agent. |
| Join action (both) | **enroll** | The words `onboard` and `pair` are retired. |
| One-time bootstrap secret (both) | **enrollment token** | 24 h, single-use, minted by the Hub. |
| Tailnet join | **tailnet admission** | Single-use tagged Headscale PreAuthKey, ≤10 min. |
| Long-term device credential (both) | **device token** | Exactly one per device per Hub enrollment (a device enrolled with several Hubs holds one token per Hub, as gateway credentials already map Hub URL → token today). Minted by the Hub at enroll, returned once, stored hashed. |
| Inference credential (engine devices only) | **provider API key** | The `self_host_endpoints` credential used by the Hub target router and by explicitly allowed direct clients. Separate trust domain; not a device credential. |
| Isolation unit on the tailnet | **tag** | `tag:engine` for engine devices; `tag:fleet-<key>` for one owner key's fleet devices. |
| Removal | **unenroll** | Replaces `unregister`, `revoke`, and `unenroll` as appropriate; token revocation without device removal stays available as an admin action on the device row. |
| Device rows | `fleet_devices` and `engine_devices` (+ per-surface `fleet_enrollments` / `engine_enrollments`), structurally parallel tables (decided). No `class` column; the table identity is the distinction |
| Per-key quotas | `HUB_MAX_DEVICES_PER_KEY` and `HUB_MAX_PENDING_ENROLLMENTS_PER_KEY` (surface-neutral prefix; engine devices are Hub-global and exempt, the quota guards fleet keys) |
| Engine-device binary | **`hub-engine-daemon`** (renamed from `device-compat`) | Hard cut per the compatibility policy: new release artifacts, unit `hub-engine-daemon.service`, env prefix `HUB_ENGINE_*` (replacing `DEVICE_COMPAT_*`; tailnet admission keeps the surface-neutral `HUB_HEADSCALE_*`), state dir `~/.hub-engine-daemon/`. `compat` survives only as the name of the engine-compatibility package/layer inside it (`internal/devicecompat`). |
| Fleet-device binary | **`hub-fleet-gateway`** (renamed from `hub-gateway`) | Same hard cut: package `hub-fleet-gateway`, home `~/.hub-fleet-gateway/` (replacing `~/.hub-gateway/`, `HUB_GATEWAY_HOME` renamed accordingly), commands `hub-fleet-gateway enroll|run|upgrade`. |

## Enrollment flow (both kinds)

1. A browser session (Fleet UI for fleet devices, Admin UI for engine
   devices) asks the Hub to mint an enrollment token. The Hub stores
   `enrollments(id, token_hash, owner_key_id?, tag, expires_at)` in the
   owning surface's enrollment table;
   `owner_key_id` comes from the authenticated session, never from a device
   request body.
2. The UI renders one install/enroll command embedding Hub URL + token
   (`curl … | bash` style for both kinds). The token is a password-class
   secret for its 24 h lifetime.
3. On the device, the agent redeems the enrollment token once:
   - tailnet admission: the Hub mints a single-use PreAuthKey carrying the
     DB-recorded tag; the agent joins the Hub-managed Headscale;
   - device registration: the Hub generates the 32-byte device token
     (base64url, 43 chars), persists only `sha256(token)`, and returns the
     token once for the agent to store in its credentials file.
4. The agent dials the Hub and keeps a persistent device-initiated
   connection (see Connection direction). The configured Hub URL is retained
   as the dial address; the tailnet name is an optimization, not a
   requirement — the connection succeeds whether or not DNS resolves over
   the tailnet.
5. The Hub verifies at completion that the Headscale node carries the
   expected tag and address before consuming the enrollment token.

Fleet enrollment no longer accepts a Hub API key from the device. The
key↔device binding is remembered server-side in the `enrollments` row.
Trusted-LAN/auth-off keeps its zero-token direct join as the existing special
case.

Multi-Hub keeps the current device-side model: enrollment is per Hub, the
device stores `Hub URL → device token` credentials and dials each enrolled
Hub with that Hub's token; tailnet admission is per Hub's Headscale and
transport/routing stays isolated per Hub pairing.

## Connection direction (control, monitor, events)

Engine devices adopt the Fleet Gateway model: the agent dials the Hub and
keeps one persistent, device-initiated connection (WebSocket, or QUIC/HTTP/3
where enabled). The daemon authenticates on the shared device-connection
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
- The device-generated `registrationReceipt` and its enroll retry ceremony are
  removed; reconnection replaces resumption. The continuation proof survives
  only inside the tailnet-admission protocol (`/engine/tailnet-key` recovery
  of an interrupted join), never as an enrollment-transaction receipt.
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
OpenAI-compatible HTTP/SSE to the device's tailnet address using the
**provider API key**, stored and used exactly like every other provider key
(plaintext in `self_host_endpoints`).

- The provider API key is a distinct trust domain from the device token.
  It may be rotated and revoked independently of device enrollment.
- Direct client access to a device is opt-in per deployment via tailnet ACL;
  the default keeps `:8192` reachable only from the Hub.
- A device that cannot serve a routable data-plane address on the tailnet
  enrolls as monitor-only (existing `monitorOnly` notion); no reverse HTTP
  tunnel is built.
- Rationale for not tunneling inference over the device connection: SSE would
  need re-framing and flow control, an extra store-and-forward hop, and a
  message-size regime incompatible with the 1 MiB control frame budget, in
  exchange for one already-ACL-protected listening port.

## Tailnet isolation and trust chain

All enrolled devices join the Hub-managed Headscale. Tags are assigned
server-side inside the PreAuthKey (`aclTags`); the device has no channel to
assert or alter its tag. The hostname/platform the device submits are display
metadata only.

Policy is generated by the Hub from the `*_enrollments` and device tables and
uploaded to Headscale. Policy generation rules:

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

- `any device tag → hub` (device-initiated connections and enroll traffic)
- `hub → tag:engine` restricted to the data-plane port (`:8192` inference
  forwarding); the Hub needs no inbound reach to fleet devices, which serve
  no listening port. The engine daemon's `:8192` listener binds only its
  tailnet address (existing installer behavior), so on tailnet-managed
  deployments it is unreachable from the host's LAN unless explicitly
  re-bound.
- `tag:X ↔ tag:X` (intra-tag only). For `tag:engine` this means all engine
devices are mutually reachable: they are one admin-owned trust domain with no
per-key tenancy, matching the Hub-global engine device table.

Properties: fleet devices under one owner key reach each other and the Hub;
they cannot reach other keys' fleet devices or engine devices; engine devices
reach the Hub and each other. A leaked enrollment token is the only way to join the
wrong group (24 h, single use). Defense in depth: the tailnet ACL enforces
reachability; the device-token-authenticated connection enforces device
identity independently of the network layer.

### Quotas and residual cross-tenant surfaces

- Unenroll deletes the device row, invalidates the device token, disconnects
  the live connection, and logs the Headscale node out; orphaned
  `tag:fleet-<hash>` tags disappear from the regenerated policy with the
  last device of that key.
- On authoritative credential invalidation (an authentication 401 for the
  stored device token against an otherwise healthy Hub connection — not
  transient DNS/TLS/network/timeout failures), each device agent clears that
  Hub's stored pairing credential locally, stops dialing it, logs one
  plain-language `enroll again from the Hub` hint, and otherwise stays idle.
  The agent service, its tailscale node identity, and other Hub pairings are
  untouched; a fresh enrollment re-pairs without reinstalling. Transient
  failures keep the existing backoff-and-retry behavior unchanged.
- Per-key quotas (anti-DoS on the tailnet and the policy document):
  `HUB_MAX_DEVICES_PER_KEY` default 20 and
  `HUB_MAX_PENDING_ENROLLMENTS_PER_KEY` default 5, enforced per fleet owner
  key. Defaults are fixed,
  not admin-adjustable at runtime; only the environment variables override
  them.
- The Hub is the only principal that crosses tags. Every code path where
  user input influences a Hub-originated outbound request (target selection,
  base URLs, callbacks) is an isolation decision point and must be reviewed
  as such; the device frame protocol identifies the device by its
  authenticated connection, never by a device field in the request body.
- Same-key devices are mutually reachable without further authorization by
  design: the API key is the isolation boundary.
- When Headscale is not configured (auth-off / trusted-LAN deployments),
  devices dial the Hub without tailnet admission and network-layer isolation
  does not apply; only application-layer scoping remains.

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
  not) lives only on the device row, so a leaked device token never
  silently grants control.
- Transport-level post-quantum exposure is managed by TLS/Headscale choices
  (Tailscale's hybrid KEM), not by hash selection.

## Compatibility policy

Per the repo default (AGENTS.md): no compatibility shims. Everything fixable
by re-enrolling is a hard cut:

- Old device-compat enrollments and fleet `fleet_devices` tokens become
  invalid; operators re-enroll with the new one-line command.
- `DEVICE_COMPAT_MONITOR_TOKEN_FILE`, `DEVICE_COMPAT_CONTROL_TOKEN_FILE`, and
  the multi-token env split collapse into a single device-token credential.
- New tables; no data migration of enrollment/token rows.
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

### The two independent gates that shape a redeem

Two orthogonal configuration gates decide how an enrollment redeems; they
are frequently conflated and are not the same switch:

| Gate | Decided by | Controls |
| --- | --- | --- |
| Tailnet admission | the five `HUB_HEADSCALE_*` envs — all set or none (a partial set is a config error) | whether redeem requires a joined tailnet address verified server-side (step 5 above) |
| Zero-token join | `TRUSTED_LAN_MODE` (trusted-LAN / auth-off) | whether redeem may omit the enrollment token entirely |

A public HTTPS Hub with authentication and no Headscale therefore redeems
with an enrollment token and *no* admission; a trusted-LAN join carries zero
tokens and is exempt from admission even when Headscale is configured (that
path predates any admission).

```mermaid
flowchart TB
    A["redeem (fleet or engine surface)"] --> B{"enrollment token presented?"}
    B -- "yes" --> C{"Hub manages a Headscale?"}
    C -- "yes" --> D["admission required: tagged single-use PreAuthKey, device joined, redeem carries the tailnet address a node of that tag owns; mismatch is refused without consuming the token"]
    C -- "no" --> E["plain redeem: token consumed, no admission, no address check; application-layer scoping only, no network-layer isolation"]
    B -- "no (zero token)" --> F{"trusted-LAN mode on?"}
    F -- "yes" --> G["zero-token direct join as the trusted-LAN shared identity; exempt from admission even with Headscale configured"]
    F -- "no" --> H["401 invalid_enrollment_token"]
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
    alt Headscale configured
        Hub->>HS: mint single-use PreAuthKey, TTL at most 10 min, aclTags = the row's tag
        Hub-->>GW: login_url + key, sealed to the enrollment-token holder, a lost reply replays, a joined-but-unredeemed or expired key is retired with its node and reissued
        GW->>GW: tailscale up with the issued key, a client logged into a different tailnet blocks enrollment and is never disconnected
    else no Headscale configured
        Hub-->>GW: 404, enroll plain, no tailscale involvement
    end

    GW->>Hub: POST /api/fleet/enroll with hostname, platform and tailnetAddress
    Hub->>HS: verify a node carrying this enrollment's tag owns tailnetAddress
    alt tag or address mismatch
        Hub-->>GW: 409 tailnet_registration_unverified, token not consumed
    else verified
        Hub->>Hub: consume the token, insert fleet_devices, store only the device-token hash
        Hub-->>GW: device_token, returned exactly once
        GW->>GW: store it under the Hub URL in credentials.yaml, neither the enrollment token nor any device id is stored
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
    alt Headscale configured
        Hub->>HS: mint single-use PreAuthKey with the deployment engine tag
        Hub-->>DA: the key, managed pairings seal it to a continuation proof so an interrupted join recovers
    else no Headscale configured
        Hub-->>DA: no admission available, continue plain
    end
    DA->>DA: tailscale up with the issued key, then local readiness: the engine and telemetry are proven up before the Hub enrollment is consumed
    DA->>Hub: POST /engine/enroll declaring the data-plane tailnet baseUrl plus data token, or monitorOnly, managed installs add hubInstanceId and the continuation proof
    Hub->>HS: verify the admission key's node owns the declared data-plane address
    alt verification fails
        Hub-->>DA: refused without consuming the enrollment token
    else verified
        Hub->>Hub: consume the token, insert engine_devices, the device id equals the enrollment id so endpoint, card and frame keys stay one identity
        opt not monitorOnly
            Hub->>Hub: register self_host_endpoints keyed engine:enrollment-id with a plaintext provider API key, an independent trust domain
        end
        Hub-->>DA: device_token, managed installs seal it so a finalize lost on the wire replays to the continuation holder
    end
```

### Shared connection surface and joint dispatch

```mermaid
flowchart LR
    F["fleet device running hub-fleet-gateway"] -->|"GET transports, then connect, Bearer device token"| AUTH
    E["engine device running hub-engine-daemon"] -->|"identical surface, Bearer device token"| AUTH
    AUTH{"authenticateDeviceConnection: token hash resolves against exactly one device table"}
    AUTH -->|"fleet_devices row"| S1["fleet session: op frames for Pi sessions, kanban, images"]
    AUTH -->|"engine_devices row"| S2["engine frame plane: hub.hardware.* proto frames as JSON, connection announces monitor and control capability"]
    S2 --> C["control_enabled scope bit on the device row: Admin may grant only while the device is dialled in and announced control; revoking is always allowed"]
```

### Steady-state tailnet posture

Default deny plus exactly three allowances, rendered and uploaded by the Hub
alone; `autoApprovers` stay empty so no device can advertise routes or act
as an exit node. Fleet devices listen on nothing: the Hub has no inbound
rule toward them. With no Headscale configured this whole plane does not
exist and only application-layer scoping remains.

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
    ADM["Admin UI"] -->|"control-scope grant, device must be dialled in"| HUB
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
    FT --> A1
    ET --> A1
    A1["device token invalidated: the next dial gets an authoritative 401"] --> A2["device row removed; engine devices ride the enrollment row as a cascade, and the self_host_endpoints row plus catalog cache are removed with it"]
    A2 --> A3["live connection is closed immediately"]
    A3 --> A4["Headscale node logout: admission key expired and node removed; a failure keeps the row fenced for retry instead of orphaning the node"]
    A4 --> A5["policy re-sync: the last device of an owner removes that fleet tag from the rendered document"]
```

### Full lifecycle state machine

```mermaid
stateDiagram-v2
    [*] --> Pending: browser mints the enrollment token, tag fixed
    Pending --> Joined: admission issued, device joined the Hub tailnet
    Pending --> Registered: plain redeem without Headscale, or trusted-LAN zero-token join
    Joined --> Pending: key expired or reply lost, Hub retires the node and reissues
    Joined --> Registered: redeem verified tag and address, token consumed, device row created
    Registered --> Online: device dials transports and connect with its device token
    Online --> Online: transient failure, backoff and retry, credential untouched
    Online --> RetiredLocally: authoritative 401 clears only this Hub pairing (gateway credential entry or daemon state file), tailscale identity and other Hubs stay
    RetiredLocally --> Pending: operator mints a fresh token and re-enrolls
    Online --> Unenrolled: unenroll or revoke pipeline above
    Unenrolled --> [*]
    Pending --> [*]: token expired or revoked before redeem, node logged out if it had joined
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
- auth-off / trusted-LAN deployments may enroll without tailnet admission
  (no Headscale required); such deployments have no network-layer isolation.
- Engine inference is Hub-global shared capacity gated by the existing
  per-key self-host access toggle.
- Device display names are admin-only; user catalogs expose provider + model
  id only; duplicate model ids resolve by provider priority.
- Per-key quotas 20 devices / 5 pending enrollment tokens, env-overridable
  only.
