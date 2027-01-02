# Testing

[测试分类速查：PR CI、合并阻塞与 Nightly](test-matrix.md)

All commands run from the repository root. There are several entry points, and
every sub-suite lives in the namespace of the one that owns it:

| Command | Purpose |
| --- | --- |
| `pnpm lint` | Static checks: i18n, browser-local time, design rules, route paths and the v1 allowlist, route formatting. |
| `pnpm test:compile` | Contracts and compilation: typecheck (TypeScript, Buf, Go vet/build) and generated-code freshness. |
| `pnpm test:static` | Lint and compile checks together. |
| `pnpm test:unit` | Workspace packages, root tooling, Go and engine compatibility. |
| `pnpm test:storybook` | Pixel regression, Fleet and Admin browser regressions. Run AI separately. |
| `pnpm test:deploy` | Deployment scripts, installer regressions and the Hub network-mode gate. |
| `pnpm test:e2e` | Application Docker scenarios and device E2E. |
| `pnpm test:platform --list` | Show platform targets and options. |
| `pnpm test` | The quick gate for editing: `pnpm lint` + `pnpm test:compile` + the fast workspace subset. |
| `pnpm test:all` | Full local runner plan including AI and the guarded Fleet smoke test. Native OS matrices are orchestrated separately by Actions. |
| `pnpm test:ci` | Full suite plan. GitHub Actions partitions the Linux suites with `--only 'Suite;Suite'` and runs the native Fleet suite on each OS. An empty or unknown selection fails. |

Each tier lists its parts, so a single suite can be run on its own:

| Command | Purpose |
| --- | --- |
| `pnpm test:compile:types`, `:proto`, `:generated`, `:go` | Typecheck, Buf lint/format, generated-code freshness, Go vet and build. |
| `pnpm test:unit:workspace` | Serial unit tests of every workspace package except Docker E2E and generated proto. |
| `pnpm test:unit:scripts` | Root tooling: development startup, route paths, translations, browser-local time, the Docker entrypoint, and this runner. |
| `pnpm test:unit:go` | The sole full Go test pass, including Gateway and hardware agents. Isolated Headscale fixtures still run in device E2E. |
| `pnpm test:deploy:engine` | Installer shell and storage regression. |
| `pnpm test:unit:engine-compat` | Engine switcher, telemetry, and tool compatibility. |
| `pnpm test:sb:ui` / `pnpm test:sb:ai` | Containerized pixel regression / AI story review. |
| `pnpm test:sb:browser` | Fleet browser regressions. They start an isolated Storybook unless `STORYBOOK_URL` is supplied. |
| `pnpm test:sb:admin` | The opt-in Admin browser regression suite. |
| `pnpm test:deploy:scripts`, `:network` | Deployment helpers and Hub startup rejection cases, respectively. |
| `pnpm test:integration` | Server integration tests against real HTTP, SQLite or peers. |
| `pnpm test:e2e:container` | The [Docker E2E suite](../e2e/README.md). |
| `pnpm test:e2e:devices` | Linux Engine and Fleet scenarios in `e2e/devices/`. Run `:engine` or `:fleet` separately. |
| `pnpm test:e2e:deploy` | Compatibility umbrella: `test:deploy` plus `test:e2e:devices`. The former subcommands remain aliases. |
| `pnpm test:platform codex --runtime` | Required installer checks: `/bin/sh`, `pwsh` (or `PWSH_BIN`), and Python 3.11+ with temporary profiles. |
| `pnpm test:platform codex` | Windows installer contract in a PowerShell 7 container, not a native Windows test. |
| `pnpm test:platform:fleet-smoke` | Native Fleet enrollment → service → Pi session → `hello world` → unenroll. Requires a disposable GitHub-hosted VM and publishes JSON evidence. |
| `pnpm test:platform:fleet-windows` | Auth-on Windows device lab with a native Scheduled Task and a containerized Hub. Disposable Windows runner only. |
| `pnpm --filter <package> test` | One package's unit suite, such as `@hub/server`, `@hub/gateway`, `@hub/app`, or `@hub/admin`. Its boundary tests run with `test:integration`. |

## Native Linux onboarding

See [the matrix and terminal contracts](design/linux-onboarding-platform.md).
The Linux jobs use a disposable GitHub VM for the device and a private Docker
network for the real Hub and optional Headscale. Run all four with
`gh workflow run ci.yml --ref BRANCH -f platform_linux_only=true`. Each job
uploads only `rinca-native-evidence.json`. Windows/macOS do not claim this coverage.

For a local **container rehearsal**, build `compat-lab-hub:runtime` and
`compat-lab-fleet-device:ubuntu24` as in [the lab recipe](../deploy/headscale/README.md).
Use a disposable Docker daemon with private cgroups and the Headscale 0.29.7
image. Run `pnpm test:platform engine --os linux --auth off` or replace
`engine` with `fleet` and/or `off` with `on`. Omitting `--auth` runs both.
The CLI creates a unique temporary `PLATFORM_EVIDENCE` path per run. The runner never installs the
agent on the developer host. The separate `deploy/tests/linux-onboarding.sh`
checks deterministic installer branches with mocked OS and release boundaries.

## Full-suite scheduling and timing

```text
PR + nightly   static / unit / integration / storybook / Codex runtime
               deploy   → scripts + network assertions + Engine/Fleet device E2E
Nightly only   app E2E + Codex platform → one Vitest run, one shared Hub image
               platform → native OS and Windows device jobs
```

The device groups share a single Linux daemon binary per invocation, never
across checkouts. A standalone script builds its own if needed. The two
Engine auth-on runs cover different failure boundaries: fresh owns the full
service and reboot lifecycle, resume proves interrupted setup, a single
working registration and retirement. Neither shares a running device.

`pnpm test:all` starts the Storybook AI review alongside the main test queue.
The main queue still runs one suite at a time, so pixel regression and Docker
E2E do not compete for the Docker engine. The Fleet browser suite runs after
both finish to avoid two host Storybook servers writing the same Vite cache.
Ordinary failures do not stop either queue; interruptions stop active suites
and prevent further launches. `pnpm test` and `pnpm test:storybook` keep their
existing order and fail-fast behavior.

The runner reports each suite's duration, per-queue duration and the total
wall time; overlapping durations should not be added together. Pixel logs
also break down image build, container run, artifact copy, story discovery,
story snapshots and coverage checks.

CI runs on pull requests, the nightly schedule and manual dispatch, not again
on push to `main`. Preview relies on the protected merge and does not wait for
another run; see the [deployment contract](../deploy/SPEC.md#release-flow-contract).
Automatic CI partitions non-AI Linux tests across shards. Install Chromium
only where tests launch it: Storybook browser/Admin and Docker E2E. Use one
workspace to install system packages, so Playwright processes never contend
for apt's locks. The manual AI review needs the review endpoint and a Storybook index,
not a Chromium installation. The separate Windows job exercises the served
connector against the Linux runtime image, without compiling the Hub on Windows.
The Git Bash harness must preserve Linux paths in Docker arguments and OpenSSL
subjects, and normalize CRLF when exchanging values with native Windows tools.
On the disposable GitHub Windows runner, install the ephemeral lab CA in the
machine root store to avoid the interactive user-store confirmation, and remove
only that certificate by thumbprint on exit. Verify Windows resolves both lab
names to loopback before starting the Hub. Serve a CA-signed revocation list
on loopback so Schannel can check the fixture certificates normally.
Print fixed stage labels as the
lab advances and bound the lab separately from image construction.
On failure the job reports the stage, line and status, never the full command
or the ephemeral lab directory (which contains private fixture material).
The interrupted-install check requires SIGKILL, not just any installer failure.
The deploy shard extracts `server/dist` and Fleet binaries from its tested
Hub runtime. It imports separate Hub, Engine and Fleet BuildKit caches; only
runs on `main` export layers. A cold build needs no previous cache. The
Windows PowerShell parser runs in the native matrix, or in the Windows
device job for `windows_only` dispatches without that matrix.

Configure `protect-main` to require **only `merge-gate`**, once it appears
on a PR. It requires successful results from `secret-audit` and the complete
`test-shards` matrix. Never require individual shard or nightly job names.
The `secret-audit` gate scans incrementally on pull requests
(`origin/<base>..HEAD`): a finding only ever reddens the PR that introduced
it, never an unrelated branch. The nightly schedule and manual dispatches run the full-history audit (`--all`) instead, which is
what catches pre-existing history and findings introduced by a scanner
upgrade; when bumping the pinned gitleaks image, run that full audit on a
branch first and clear or hand-allowlist the new findings before merging
the bump. `scripts/test-suites.test.cjs` pins both scan scopes.
Keep `test (ai-review)` outside the required checks. It runs only via
**Actions → Storybook AI Review → Run workflow** or
`gh workflow run ai-review.yml --ref BRANCH`. Select a trusted branch because
the review uses repository secrets. Failures remain visible in that run.
Locally, `pnpm test:sb:ai` and the full `pnpm test:all` plan include AI.
The existing macOS and Windows Fleet smoke jobs start a loopback Hub and
use the real connector and Pi with a local fixture model. Linux uses the
four native cells above. Each leg must emit JSON evidence. Windows does not
need Docker Desktop for this smoke test; the separately scheduled auth-on
`test (platform-fleet-windows-on)` lab is distinct. Use the workflow's
`native_only` dispatch input for native-only diagnosis, not merge verification.
For local runs, select the suites for which your host has prerequisites (e.g.
`pnpm test:ci --only 'Device E2E: engine'`); the native harness refuses
to install a service into a non-disposable machine's user profile.

To diagnose a GitHub failure, use `gh run view RUN_ID --log-failed` and look
for `[FAIL] <suite>` in the failing shard's `pnpm test:ci` step. For a focused
local reproduction, run `pnpm test:ci --only '<suite>'` with that shard's
prerequisites. For a transient runner failure, `gh run rerun RUN_ID --failed`
reuses the same commit and avoids rebuilding successful shards. Push a new
commit instead when verifying a code or workflow fix. The separate Windows
lab runs on the nightly schedule or manual dispatch, not on a normal `main`
push. Hosted VM results do not certify physical devices.
For a focused run use `gh workflow run ci.yml --ref BRANCH -f windows_only=true`;
this runs the secret audit and the complete Windows lab. If both diagnostic
inputs are selected, `native_only` takes precedence.

## Prerequisites for `pnpm test:all`

Go, Buf, Python, a running Docker engine, and browsers for the two host
browser suites. Install the Fleet browser with

```bash
pnpm --filter agent-workspace-mock exec playwright install --only-shell chromium
```

The Admin suite can use its installed Chromium or system Chrome. The Storybook
AI review needs access to its review endpoint and credentials
(`STORYBOOK_AI_MODEL` / `STORYBOOK_AI_EFFORT` switch the reviewer; the default
is the Hub's reserved `default` model selector at `high` effort). The pixel suite installs its own
browser and uses the same `linux/amd64` image and goldens on Linux and macOS.
See the [workspace setup](../mock/workspace/README.md). Docker configuration
lint (`lint:docker`) and live deployment verification remain separate gates.
For stable publication, dispatch `release.yml` on main after the metadata PR
merges. Its CI runner owns build, lint, Docker and changelog validation; local
reproduction is optional. The workflow never contacts a deployment host.

## Storybook commands

| Command | Purpose |
| --- | --- |
| `pnpm test:storybook` | Pixel regression, then the Fleet and Admin browser regressions. |
| `pnpm test:sb:ui` | Compare declared element and viewport snapshots in one Vitest run inside Docker, without AI calls. |
| `pnpm test:sb:ai` | Review story source, titles, and categories with the configured review model, without UI tests. |

Development does not require Docker: `pnpm dev` starts Storybook with the
debug stack. To start Storybook on its own, run `pnpm storybook`; to build
it, run `pnpm --filter agent-workspace-mock build-storybook`. For snapshot
updates, credentials, and resuming a review, see the
[Storybook workspace guide](../mock/workspace/README.md).

### Single-runner visual regression

Vitest runs each story once. Keep the smallest capture that tests the state.
Use `captureInRunner(selector, name)` for interactions. Add `capturePage(name,
width, height)` when surrounding content matters (default 1280×800). Both
use Vis and share one per-story golden directory. No implicit end-of-story
screenshot is taken. `pnpm test:sb:ui --update-goldens [story filter]` is the
only recording command; review the diff and verify without update flags.

The migration keeps the element states, including chat themes, pane focus,
hover, short sidebars and split-overlay backdrops. Viewport captures cover
responsive topbars, shell layouts and modal placement. Repeated final views
of unrelated chrome are not part of isolated component checks. A viewport
is not the full scrollable document. For tall element
screenshots, resize the outer browser window before the first capture and
restore it even on failure. Preserve the logical story viewport and iframe
scale: capturing beyond the outer viewport can change later terminal glyphs
in a reused Chromium session. Both scopes use the
[same pixelmatch policy](../mock/workspace/README.md#storybook-screenshot-tests)
with the existing reference images. Missing or obsolete captures, render and
console errors, or a failed comparison fail the run.

## Lint

| Command | Purpose |
| --- | --- |
| `pnpm lint` | Run all checks and summarize the results: i18n, browser-local time, design rules, route paths and the v1 allowlist, route formatting, and package script ordering. |
| `pnpm lint --fix` | Apply the route path, formatting, and script ordering fixes; optionally wire this into your own pre-commit hook. |
| `pnpm lint:docker` | Static validation of the Dockerfiles, compose files, and deployment scripts. |
| `pnpm lint:scripts` | Check that root `package.json` scripts stay in dictionary order (also covered by `pnpm lint`; `pnpm lint --fix` repairs it). |

## Quick verification snippets

Run the server regression tests:

```bash
pnpm --filter @hub/server test
```

Smoke-test authenticated model and extra/media discovery:

```bash
curl -s "$BASE/api/v1/models" \
  -H "Authorization: Bearer YOUR_API_KEY"
# Expected: {"object":"list","data":[... "provider": "...", "supported_endpoints": ...]}

curl -s "$BASE/api/extra" \
  -H "Authorization: Bearer YOUR_API_KEY"
# Expected: {"image":{"models":[...],"defaultModel":"..."}}
```

Verify Anthropic SSE keepalive behavior (the first frame should be a real
Anthropic `ping` event, not a comment):

```bash
curl -N "$BASE/api/v1/messages" \
  -H "x-api-key: YOUR_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{"model":"claude-sonnet-4.6","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"say hi"}]}' \
  | sed -n '1,4p'
# Expected first frame:
# event: ping
# data: {"type":"ping"}
```
