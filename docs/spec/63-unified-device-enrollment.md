# Unified Device Enrollment and Credential Model

Status: design agreed in the `refactor/device-naming` worktree; owner document
for device-class naming, enrollment, device tokens, and tailnet isolation
across both device classes. Specs 60/61/61-gateway/62 keep their protocol
details and must be reconciled with this document before implementation.

This spec replaces two ad-hoc joins (the Fleet API-key pairing and the
device-compat enrollment) with one mechanism and two device classes.

## Device classes and terminology

Two device classes join a Hub. Everything else about joining is shared.

| Concept | Name | Notes |
| --- | --- | --- |
| Hardware device class | `hardware` | Linux host running the device agent: inference engine compatibility, telemetry, control. Renamed from the historical `device-compat`/`compat` label, which now only describes the engine-compatibility layer inside the agent. |
| Fleet device class | `fleet` | macOS/Linux/Windows host running `hub-gateway` and the Pi agent. |
| Join action (both) | **enroll** | The words `onboard` and `pair` are retired. |
| One-time bootstrap secret (both) | **enrollment token** | 24 h, single-use, minted by the Hub. |
| Tailnet join | **tailnet admission** | Single-use tagged Headscale PreAuthKey, ≤10 min. |
| Long-term device credential (both) | **device token** | Exactly one per device. Minted by the Hub at enroll, returned once, stored hashed. |
| Inference credential (hardware only) | **provider API key** | The `self_host_endpoints` credential used by the Hub target router and by explicitly allowed direct clients. Separate trust domain; not a device credential. |
| Isolation unit on the tailnet | **tag** | `tag:hardware` for hardware devices; `tag:fleet-<key>` for one owner key's fleet devices. |
| Removal | **unenroll** | Replaces `unregister`, `revoke`, and `unenroll` as appropriate; token revocation without device removal stays available as an admin action on the device row. |
| Device row | `devices` with `class` column | Two structurally identical tables during this refactor is acceptable; a single table is the end state. |
| Device agents | `hub-gateway` (fleet), device-compat binary for hardware | Binary renaming is tracked separately; `compat` survives only as the name of the engine-compatibility package/layer. |

## Enrollment flow (both classes)

1. A browser session (Fleet UI for `fleet`, Admin UI for `hardware`) asks the
   Hub to mint an enrollment token. The Hub stores
   `enrollments(id, token_hash, class, owner_key_id?, tag, expires_at)`;
   `owner_key_id` comes from the authenticated session, never from a device
   request body.
2. The UI renders one install/enroll command embedding Hub URL + token
   (`curl … | bash` style for both classes). The token is a password-class
   secret for its 24 h lifetime.
3. On the device, the agent redeems the enrollment token once:
   - tailnet admission: the Hub mints a single-use PreAuthKey carrying the
     DB-recorded tag; the agent joins the Hub-managed Headscale;
   - device registration: the Hub generates the 32-byte device token
     (base64url, 43 chars), persists only `sha256(token)`, and returns the
     token once for the agent to store in its credentials file.
4. The agent dials the Hub over the tailnet and keeps a persistent
   device-initiated connection (see Connection direction).
5. The Hub verifies at completion that the Headscale node carries the
   expected tag and address before consuming the enrollment token.

Fleet enrollment no longer accepts a Hub API key from the device. The
key↔device binding is remembered server-side in the `enrollments` row.
Trusted-LAN/auth-off keeps its zero-token direct join as the existing special
case.

## Connection direction (control, monitor, events)

Hardware devices adopt the Fleet Gateway model: the agent dials the Hub and
keeps one persistent, device-initiated connection (WebSocket, or QUIC/HTTP/3
where enabled). Monitor snapshots, mode/profile transitions, control commands,
and device events are request/response frames plus push events on that
connection. The Hub never dials into a device for these surfaces, and devices
do not accept inbound control traffic.

Consequences:

- The device token is presented by exactly one party (the device) and checked
  by exactly one party (the Hub). The Hub stores only the hash. The former
  plaintext `monitor_token` and `control_token` columns and the
  `registration_token` concept disappear entirely.
- Tailnet ACLs tighten to `tag:X → hub` plus `hub → tag:X` and intra-tag
  traffic; inbound `hub → :8192` control access is no longer required.
- `registrationReceipt`, `continuation_token_hash`, and the enroll retry
  ceremony are removed; reconnection replaces resumption.
- "Enable control" becomes a scope bit on the device row (plus the tag ACL);
  the 15-minute control-grant command and `control_token` are removed.

## Data plane (hardware inference) stays HTTP

LLM traffic does not ride the device-initiated connection. Enrolled hardware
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

Policy is generated by the Hub from the `enrollments`/`devices` tables and
uploaded to Headscale. Default deny plus:

- `hub ↔ any device tag`
- `tag:X ↔ tag:X` (intra-tag only)

Properties: fleet devices under one owner key reach each other and the Hub;
they cannot reach other keys' fleet devices or hardware devices; hardware
devices reach the Hub. A leaked enrollment token is the only way to join the
wrong group (24 h, single use). Defense in depth: the tailnet ACL enforces
reachability; the device-token-authenticated connection enforces device
identity independently of the network layer.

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

## Naming reconciliation for existing specs

When reconciling owner specs with this document: "onboard/pair" → "enroll";
"device-compat device" as a class → "hardware device"; the `device-compat`
binary/role keeps its name until the rename lands, but specs must not extend
`compat` to mean the device class; `unregister/revoke` (device) → "unenroll";
`registration token` → "device token".

## Open questions

1. Target name for the hardware agent binary (currently `device-compat`).
2. Single `devices` table vs. two structurally identical tables during the
   transition.
3. Whether auth-off/trusted-LAN hardware devices also join the tailnet when
   no Headscale is configured (today's manual-tailnet fallback path).
