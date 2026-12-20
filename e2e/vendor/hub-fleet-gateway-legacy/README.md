# hub-fleet-gateway-legacy — frozen protocol test double

This is a frozen copy of the **retired Node hub-fleet-gateway program** (the
pre-spec-63 gateway). Spec 63 hard-cut the fleet device to the Go
`hub-fleet-gateway` binary; the Node program is no longer product code and is
not published in the release layout. It is kept here, unedited, because several
hermetic container E2E scenarios exercise the gateway *protocol* and Pi RPC
surface against a real implementation of the old program:

- `e2e/pi-image` — full device chain against `index.js` (`Gateway`, `ensureDeviceCredential`)
- `e2e/chat-paging`, `e2e/steering`, `e2e/session-title` — `pi-state.js` + `pi-path.mjs` scripted Pi transcripts
- the frozen suites in `test/` below

Rules:

- These files are **NOT run by `pnpm test`** and are not in any pnpm workspace.
  They exist so container E2E can `require()` a faithful historical copy.
- Do not edit them except to keep E2E honest (path fixes). Behavior changes to
  the protocol belong in the Go gateway and the fleet deploy suites.

Frozen unit coverage that stays here but no longer runs in CI (the Node
workspace package that ran it is gone). Re-homing unit coverage for the six
retained sidecar files — which still ship in the release layout as product
code — is an explicit follow-up tracked in
`docs/design/fleet-gateway-go-handoff.md` §4:

- `test/pi-images.test.js` (pi-images.js)
- `test/pi-path.test.js` (pi-path.mjs)
- `test/pi-reply.test.js` (pi-reply.js)
- `test/pi-ui-component.test.js` (pi-ui-component.js)
- `test/pi-ui-dialogs.test.js` + `test/integration/pi-ui-dialogs.integration.test.js` (pi-ui-dialogs.js)
- `test/pi-native-client.test.js` (exercises the worker protocol around pi-native-worker.mjs)
