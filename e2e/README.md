# End-to-end tests (`pnpm test:e2e:container`)

Hermetic, multi-language E2E tests. Each scenario boots real containers in a
clean Docker environment — nothing is taken from the host — drives the real
hub/fleet-gateway/agent processes inside them, and asserts from a single vitest
process over HTTP. Requires a Docker-compatible runtime (colima on macOS:
`brew install colima docker && colima start`, with at least `--cpu 4 --memory 6`
for the containerized suites); assertions run even when the
system under test is Go, Python or anything else that speaks HTTP.

```text
vitest (assertions, one language)
  └── testcontainers: builds image → starts container → maps ports → guarantees cleanup
        └── container: fresh npm/pi/pnpm installs + real processes (any language)
```

## Layout

- `harness/docker.ts` — docker host/credential fixes for colima and stale
  Docker Desktop configs; runs at import time.
- `harness/pi-image.ts` — builds and starts the Pi image environment, exposes
  the hub base URL and container file/exec helpers. `harness/steering.ts`
  reuses the same image for the steering scenario with a different entrypoint.
- `pi-image.spec.ts` — the Fleet Pi image preview round-trip scenario.
- `pi-image/` — the scenario's Dockerfile, entrypoint and helper scripts.
- `steering.spec.ts` — the Fleet steering-queue visibility scenario (reuses the
  Pi image with `e2e/steering/entrypoint.sh`: a fixture streaming model holds a
  turn open while the test steers through the real Pi TUI terminal-input route).
- `session-title.spec.ts` — the Fleet session-title scenario (reuses the Pi
  image with `e2e/session-title/entrypoint.sh`). In this browser scenario the
  hub serves the real built `/app` SPA (the harness copies `public/app` into
  the container — the image build context excludes it, so run the bundle build
  first; `npm test` does that via `pretest`), and a host-side Playwright
  Chromium drives the real Fleet UI while assertions also re-check the hub
  snapshots over HTTP. Titles change through Pi's real `/name` TUI route, never
  by patching hub state.
- `session-handoff.spec.ts` — the Fleet ↔ terminal Pi handoff, using the real
  Go Gateway and browser from the TUI wheel lab. A separate `pi --session`
  process in the device container stands in for an SSH login. Chat must update
  live, continue the same history, and recover it after the worker exits.
- `chat-paging.spec.ts` — the Fleet chat upward-scroll scenario (reuses the Pi
  image with `e2e/chat-paging/entrypoint.sh`). The device side is a mock
  (`e2e/chat-paging/device.mjs`) that speaks the real gateway protocol with
  the real gateway RPC layer and a scripted Pi transcript, so a /compact
  prompt rebuilds the session history deterministically while the hub, the
  SPA bundle and the browser stay real. It locks the reported regression: a
  pane that holds the head-page cursor when the transcript is rebuilt must
  still scroll to the first message instead of stranding on an invalid
  cursor.
- `codex-windows.spec.ts` — the Codex Windows-install scenario: the real hub
  (Pi image, hub-only entrypoint) serves its anonymous
  `/downloads/codex/install.ps1`, and a PowerShell client container
  (`mcr.microsoft.com/powershell` + Debian Python for tomllib) runs the
  manual's exact `irm … | iex` interactive install over the container
  network. Asserts the documented artifacts: securestring token capture,
  three shared providers with the windows-native `powershell Get-Content`
  auth command (executed for real), selected default profile, per-profile
  configs, `codex-bl*` PowerShell-profile shortcuts, reinstall key reuse and
  idempotence, backup-on-change with user edits preserved, and the
  missing-Python guard that changes no files.

## Running

```bash
pnpm test:e2e:container          # Docker scenarios below
pnpm test:e2e:devices            # Linux Engine/Fleet labs (separate prerequisites)
pnpm exec vitest run pi-image.spec.ts   # one scenario (from e2e/)
```

The Linux device labs live under `devices/`; see [the setup recipe](../deploy/headscale/README.md).
They are separate from the Vitest browser scenarios and still gate PRs.

Vitest allocates a private image namespace per run. The first worker needing
an image builds it with Docker CLI BuildKit; other workers wait for that result.
Each scenario still starts isolated containers. Teardown drops only this run's
tags; Docker can reuse dependency layers on the next run. `TUI_WHEEL_IMAGE`
selects a prebuilt TUI fixture and is never removed by the harness.
The suite is excluded from `pnpm test` (the quick gate)
because that must work without Docker; it runs in `pnpm test:e2e` and
`pnpm test:all`.

## Adding a scenario

1. Create `my-scenario/Dockerfile` — install everything the scenario needs
   from scratch (any language; e.g. a Go agent built with `golang:` base).
2. Create `my-scenario/entrypoint.sh` — start the processes and block forever
   (`wait`); the test stops the container.
3. Add a `startMyEnvironment()` to `harness/` (reuse the patterns in
   `pi-image.ts`: build → `withCommand` → `withExposedPorts` → `start`) and a
   `my-scenario.spec.ts` with the assertions. Keep all assertions in vitest —
   the container only needs to expose HTTP/ports/files.

For Go agents there is no separate Go test framework involved: build the
agent binary in its image, register it against the hub inside the container
network and assert the hub's HTTP responses from the spec.
