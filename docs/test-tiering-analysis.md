# Test tiering analysis — integration → unit / e2e 归属

Survey of every test file on `feat/device-compat` @ c8049f37, against the agreed
5-category model (static / unit+integration / storybook / e2e / ops). Purpose:
decide which "integration" tests (a) can mock their boundary and sink into the
unit tier, (b) must stay integration because the boundary is the real thing
under test, or (c) duplicate what Docker E2E already covers.

Method: grep for the real-boundary markers — `.listen(` + `createApp` +
`DatabaseSync`/`dataDir` (real HTTP→SQLite), `execFileSync`/`spawn` (real
process), Docker, and `vi.stubGlobal('fetch')`/`vi.mock` (mocked boundary).

## 1. Server (`server/tests`) — the bulk of the question

**Keep as integration (real HTTP → real SQLite is the contract under test):**
the `createApp` + `listen` + temp-`DatabaseSync` family, 26 files, e.g.
`adminLoginPage`, `adminProvidersRoute`, `adminStatsRecentRoute`, `agentRoute`,
`codexDownloadsRoute`, `codexSearchRoute`, `comfyuiNativeRoute`, `comfyuiOps*`,
`deepseek502`, `hardwareMonitor*`, `imageHistoryPersistence`, `selfHostVerify`,
`serverExtraRoute`, `serverForwarding*` (harness), `serverModelsRoute`,
`servicePing`, `trustedLanModeRoute`, `ttsRoute`, `usagePerfRoute`,
`workspaceRoute`, `integration/historyRoutes`, `integration/providers*`.
Plus the 4 named `*.integration` files — all genuinely real-boundary:
- `fleetTransport.integration` — real DB + real WebSocket peer
- `fleetWorkspaces.integration` — real DB + HTTP
- `gatewayConnection.integration` — spawns real gateway binary + QUIC/UDP
- `fleetImageE2E.integration` — real hub + fake device over WebSocket
  (candidate to *merge into Docker E2E* later; today it is the only image-RPC
  round-trip that runs without Docker, so keep in integration tier)

Also `dbSchema`, `sessionStore`, `authListeners`, `ttsHistoryStore`,
`fleetHttp3` — direct SQLite, real boundary, unit-adjacent but cheap and
Docker-free: keep in the unit-tier run but they belong to "unit+integration"
tier, no change needed.

**Can mock down to unit (integration label buys nothing):**
- `compatEnroll` — mocks the boundary today despite the name-adjacent device
  flow; installer shell test + e2e carry the real path.
- `extraProviderAccess`, `engineCompatContract`, `hardwareControl`,
  `inferenceMonitor`, `comfyuiAgentWebsocket`, `claudeCodeInstaller` — already
  `vi.mock`-based; they are units wearing a route-test hat. No rename needed to
  re-tier: the 5-entry refactor just routes by *dependency* (no Docker/Go/
  browser), so they land in behavior tier automatically.
- The 19 `vi.stubGlobal('fetch')`-only server tests (upstream/forwarder/preflight
  style) mock the provider HTTP boundary — correct as-is; they are unit tests
  of our logic, not integration.

**Real-process tests stay out of the quick subset** (they spawn binaries):
`gatewayConnection.integration` (go build), `claudeCodeInstaller`,
and the Codex installer checks (`pnpm test:platform codex --runtime`).

## 2. Web (`web/app`, `web/admin`) — mislabeled "integration"

- `web/admin/src/pages/*.integration.test.tsx` (4 files, e.g.
  `ProvidersCatalog`): render the real page with `vi.mock` of sibling
  components + stubbed fetch. No HTTP, no DB → **pure unit**; the name is the
  only thing to fix.
- `web/app` integration-named files split:
  - `UsagePage`, `SpeechPage`, `FleetPage`, `PaneTitle`, `CodexPage`:
    testing-library + stubbed fetch / mocked api modules → **unit**.
  - `sendChat.integration`: stubbed fetch only → **unit** (name misleading).
  - `historyCloudSync.integration` (447 ln, no vi.mock): exercises the real
    IndexedDB-backed cache + fetch sequencing — borderline; keep as the one
    app-tier integration (jsdom boundary = storage), or rename to
    `.storage.test.tsx` for honesty.

Action: no behavior change; drop `.integration` from names that mock
everything, so the 5-entry refactor can tier by dependency, not by filename.

## 3. Gateway (`gateway/test`)

`pi-ui-dialogs.integration.test.js` spawns the *installed Pi SDK* (skips when
absent) — real third-party boundary: keep integration, exclude from quick.
The other 14 gateway tests are units. `connect-windows.test.js` covers the
Windows connect fix — unit, stays.

## 4. Go / deploy / browser / e2e — already correctly tiered

- Go (`cmd/*`, `internal/*`) + `deploy/engine-compat/*.test.sh`: unit/static.
- `deploy/tests/*`: **ops tier**, several need Docker
  (`local-backup-docker`, `preview-change-scope`, `deploy-scripts`) → they
  belong to `test:all` only, never quick. `caddy-websocket`,
  `local-install`: local configuration regression.
- `mock/workspace/e2e/*.test.mjs` (playwright, self-hosted Storybook via the
  new `storybook-preview.mjs`): storybook tier, not e2e tier.
- `web/admin test:ui(:full)` (playwright browser regression): storybook/browser
  tier → `test:all` only.
- `e2e/` (testcontainers): the real business-chain tier — pi-image + steering
  scenarios. Nothing should be *moved into* it now; the only merge candidate
  is `fleetImageE2E.integration` once Docker startup cost is acceptable in dev
  loops.

## 5. Proposed mapping to the five entries

| entry | today | contents |
|---|---|---|
| `test:lint` | `lint` + `typecheck` (tsc/proto/go vet) + `test:scripts` | static/protocol |
| `test:compile` | `proto/check-generated`, engine-compat vision/tests, go build-level vet gaps | contract & codegen |
| `test:behavior` | workspace `test` minus Docker/Go-binary/browser deps: server units + mocked route units, web units, gateway units, Go unit tests, agent-contract, pi-agent | unit + real-boundary integration (HTTP→SQLite stays here) |
| `test:storybook` | `test:sb:ui` + `test:sb:ai` + admin `test:ui:full` + mock/workspace playwright | visual + browser interaction |
| `test:e2e` | `e2e/` testcontainers + `deploy/tests` (Docker ops) | business chain + ops |

`test:quick` = lint + behavior subset (current `quickPackages` +
non-spawning server/web units); `test:all` = the union. The refactor is then:
rename scripts, move the 4 mislabeled web integration filenames, and nothing
else needs to move files.
