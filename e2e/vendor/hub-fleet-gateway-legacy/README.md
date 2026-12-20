# hub-fleet-gateway-legacy — frozen protocol test double

This is the **retired Node hub-fleet-gateway program** frozen at the commit
that deleted it (`f20fe66c`, spec 63 hard cut). The fleet device is now the Go
`hub-fleet-gateway` binary; this Node program is no longer product code and is
not published in the release layout. A verbatim copy is kept because four
hermetic container E2E suites exercise the gateway *protocol* — enrollment
redeem, WebSocket connect, frame round trip, Pi RPC — against a real Node
implementation of the client side, pointed at the branch's current Hub server:

- `e2e/pi-image` — full device chain (`Gateway`, `ensureDeviceCredential`)
- `e2e/chat-paging`, `e2e/steering`, `e2e/session-title` — `pi-state.js`
  scripted Pi transcripts + `pi-path.mjs`

The double tracks the **branch's** `hub-fleet-gateway/` (the fleet gateway that
speaks the redeem/tailnet-admission protocol), NOT main's `gateway/` (a
different program, the device gateway). When the branch server's fleet protocol
changes, this copy must be updated in lockstep or the four suites drift.

Rules:

- These files are **NOT run by `pnpm test`** and are excluded from
  `test:unit:workspace`. They exist so container E2E can require a faithful
  historical copy.
- Do not edit them except to keep E2E honest (path fixes). Protocol changes
  belong in the Go gateway and the fleet deploy suites.

Frozen unit coverage that stays here but no longer runs in CI (the Node
workspace package that ran it is gone). Re-homing unit coverage for the six
sidecar files that REMAIN product code (they still ship in the release layout)
is an explicit follow-up tracked in `docs/design/fleet-gateway-go-handoff.md` §4:
`test/pi-images`, `test/pi-path`, `test/pi-reply`, `test/pi-ui-component`,
`test/pi-ui-dialogs` (+integration), `test/pi-native-client`.
