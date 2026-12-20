# Fleet gateway Go rewrite — release & server handoff (spec 63 slice 3)

Status: `cmd/hub-fleet-gateway` + `internal/fleetgateway` are the new program;
the retired Node gateway still lives in `hub-fleet-gateway/` and is deleted by
the release-layout step described here. The six Pi worker sidecar files
(`pi-native-worker.mjs`, `pi-path.mjs`, `pi-reply.js`, `pi-ui-dialogs.js`,
`pi-ui-component.js`, `pi-images.js`) ship **unchanged** and are digested into
the release layout by `internal/fleetgateway/release.go`.

## 1. Release layout (authoritative inventory: `internal/fleetgateway/release.go`)

One Hub release ships ONE manifest + ONE gzip tar, same wire scheme as the
retired layout (`sha256-layout-v1`, `protocol_version` 1):

| member tar path | kind | installed at | mode |
| --- | --- | --- | --- |
| `app/<six sidecar files>` | sidecar | `<gateway dir>/app/` | 0644 |
| `bin/hub-fleet-gateway-<goos>-<goarch>[.exe]` | binary | `<gateway dir>/bin/hub-fleet-gateway[.exe]` (renamed) | 0755 |
| `connect.sh`, `connect.ps1` | installer | `<gateway dir>/` | sh 0755, ps1 0644 |

Platforms published: darwin/arm64, darwin/amd64, linux/arm64, linux/amd64,
windows/amd64. The retired Node tool files (`archive.js`, `upgrade.js`,
`service-install.js`, `fleet-gateway-manifest.js`) and Node program files are
**not shipped**: the Go binary carries upgrade and service installation.
There is no `node_modules` for the gateway any more (no `ws`, no `node-pty`,
no `yaml`); Node remains a prerequisite only for the Pi itself, and
`pi-native-worker.mjs` imports nothing outside `node:*` + its five sibling
sidecar files.

## 2. Hub-side changes required

- **Build step**: cross-build `cmd/hub-fleet-gateway` for the five platforms
  into the Hub's gateway release source tree (same delivery shape as
  `hub-engine-daemon-linux-<arch>` under the data dir today), e.g.
  `<assets>/hub-fleet-gateway/hub-fleet-gateway-<goos>-<goarch>[.exe]`.
- **`server/src/fleetGatewayDownload.ts`**: replace the
  `hub-fleet-gateway/fleet-gateway-manifest.js` + `archive.js` require with the
  new inventory. Options: (a) keep a tiny CJS mirror of `release.go` as the
  single source both sides read, or (b) generate the manifest+tar in a build
  step from the Go inventory (`go run ./cmd/... release-layout`). The digest
  stays `sha256-layout-v1`; a member missing from the release tree must null
  the revision exactly as today (`release.go` `Revision` mirrors the Node
  algorithm byte-for-byte, pinned by
  `TestRevisionMatchesTheCrossLanguageVector`).
- **`GET /downloads/fleet-gateway/manifest.json` + archive route**: unchanged
  wire format; drop the three `toolFile` routes once installers stop using
  them.
- **`connect.sh` / `connect.ps1` rewrite**: keep Node + Pi preparation, the
  interactive pairing questions, service registration (launchd/systemd user
  unit → now invoking `bin/hub-fleet-gateway run`), uninstall; replace the
  "unpack tar + npm install app/node_modules" step with: pick
  `hub-fleet-gateway-<os>-<arch>` from the manifest, verify sha256, install to
  `bin/` + `app/` + root scripts, then `hub-fleet-gateway upgrade` handles all
  future updates transactionally (verified by `cmd/hub-fleet-gateway/upgrade_test.go`:
  tamper → abort with previous layout intact, node_modules retention rule kept
  for upgrades coming from the retired layout).
- **Delete** once nothing references them: `hub-fleet-gateway/*.js|sh|ps1`
  program files except the six sidecar files, which **stay at
  `hub-fleet-gateway/` as their release-source location** (git diff of the
  six files must remain empty — no move, no content change),
  `hub-fleet-gateway/package.json`, and the root
  scripts that ran `hub-fleet-gateway/test/*.test.js` (Go tests cover the
  ported behavior; paging fixtures already replay the Node `pi-state.test.js`
  cases via `internal/fleetgateway/testdata/paging-messages.json`).

## 3. `hub-fleet-gateway run` state layout (parsed by `cmd/hub-fleet-gateway/config.go`)

- `HUB_FLEET_GATEWAY_HOME` (default `~/.hub-fleet-gateway`), mode 0700.
- `config.json` (0600): `version: 1`, `defaultWorkingDirectory`,
  `hubs: [{url, protocol?}]` (plain http(s) origin, no path/query/userinfo;
  `protocol` pins `websocket`|`quic`, never falls back), optional
  `nodePath`, optional `agentDirectory`.
- `credentials.json` (0600, never logged): per Hub origin the 43-char
  base64url `deviceToken`, and on auth-on Hubs the persisted tailnet
  `dialUrl` (every device request after redeem uses it — spec 63 mode
  binding), plus `hubId`/`enrollmentId` naming the pairing's embedded tsnet
  node.
- `pairings/<hubId>/tailscale`: embedded node state (identity pinned;
  `ErrIdentity` means re-enroll, like the engine daemon).

## 4. Unfinished / follow-ups

- **QUIC transport**: `internal/fleetgateway` dials WebSocket; the QUIC
  branch is discovery-only (quic-go not vendored yet). The Hub still offers
  both; a `quic` pin fails honestly ("selected QUIC transport unavailable").
  Wire QUIC when quic-go lands (spec 62 extended CONNECT).
- **Windows verification**: `GOOS=windows` compiles (conpty + x/sys); the
  ConPTY launch and termination ladder run in the scripted os-matrix pack on
  Windows 11 (spec 63 "Real-world behavior is scripted"), not in CI here.
- **Fleet-device lab suites** (`deploy/tests/fleet-device-auth-on.test.sh`,
  `-auth-off.test.sh`): the device fixture needs Node + a Pi installation to
  run the real sidecar; until then the suite may prove the data plane
  (enroll → tsnet join → WS connect → frame round trip → sessions.changed)
  with the gateway pointed at a stub worker factory, keeping the TUI/PTY
  layer to the os-matrix pack. Wall-clock budget 5 min like the engine suites.
- **Deletion step (DONE)**: the retired Node program is deleted in
  `refactor(fleet-gateway)!: delete the retired Node gateway program ...`
  after the download switch (`feat(server)!: publish the Go fleet-gateway
  release layout`) and installer rewrite landed; the four container suites
  that still exercise the old protocol use the frozen double in
  `e2e/vendor/hub-fleet-gateway-legacy/` (see its README).
- **Container-tier Go upgrade scenario (OWED)**: spec 63 requires the
  transactional upgrade of the *Go* binary (old -> new -> rollback with the
  service running) to live somewhere. Today it is unit-covered in
  `cmd/hub-fleet-gateway/upgrade_test.go` (manifest digest verify, atomic
  `app/` swap, node_modules retention, abort-on-tamper) and install-covered
  by `deploy/tests/fleet-device-auth-{on,off}.test.sh`, but no container
  drives a live old->new->rollback of the running service. The deleted
  `e2e/fleet-gateway-upgrade` scenario drove the retired Node pipeline and
  cannot be repointed; rebuild it against the Go layout as the next suite.
- **Unit coverage for the six sidecar files (OWED)**: pi-images.js,
  pi-path.mjs, pi-reply.js, pi-ui-component.js, pi-ui-dialogs.js,
  pi-native-worker.mjs still ship in the release layout as product code,
  but their only unit suites are the frozen copies under
  `e2e/vendor/hub-fleet-gateway-legacy/test/` (pi-images/pi-path/pi-reply/
  pi-ui-component/pi-ui-dialogs(+integration)/pi-native-client), which no
  CI runner executes. Re-home them (node --test in some workspace) without
  editing the frozen copies.
- **Kanban write RPCs (OWED)**: main's `feat(kanban): device-resolved board
  truth` added `kanban.move` / `kanban.order` device commands and
  `kanban-db.js` to the Node gateway (`gateway/`, spec 62). The Go gateway
  only reads the `.fleet-kanban.json` snapshot (diagnostics.go); the fleet
  Kanban drag-write degrades to an unsupported-command error against a Go
  device until `internal/fleetgateway` implements both commands against the
  same board truth rules (two judgment columns, transcript-fingerprint
  check). The vendored double carries kanban-db.js for the Node protocol
  suites meanwhile.
- **`hub-fleet-gateway pi provider` CLI**: spec 61's provider list/set is
  not ported into the Go binary; until then the installer runs
  `node app/pi-provider.js <hub>` (shipped as a `tool`-kind layout member)
  for the local-Pi import.
- **Binary delivery**: the Hub publishes per-platform Go binaries from
  `<AI_PROXY_HUB_DATA_DIR>/hub-fleet-gateway/`; a Hub with no mounted
  binaries publishes `unavailable` (null revision) — asserted by
  `server/tests/fleetGatewayDownloadRoute.test.sh`. Release packs drop the
  cross-compiled binaries there.
  together with the download/installer switch and the `pnpm test` script
  updates in one commit so no state ships half a program.
