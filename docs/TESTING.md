# Testing

All commands run from the repository root. There are several entry points, and
every sub-suite lives in the namespace of the one that owns it:

| Command | Purpose |
| --- | --- |
| `pnpm lint` | Static checks: i18n, browser-local time, design rules, route paths and the v1 allowlist, route formatting. |
| `pnpm test:compile` | Contracts and compilation: typecheck (TypeScript, Buf, Go vet/build) and generated-code freshness. |
| `pnpm test:unit` | Unit suites: all workspace packages, root tooling, Go, the device-compat installer, and engine compatibility. |
| `pnpm test:storybook` | Visual and browser layer: pixel regression, AI story review, Fleet and Admin browser regressions. |
| `pnpm test:e2e` | Business chain: real-boundary integration, Docker E2E, deployment scripts. |
| `pnpm test` | The quick gate for editing: `pnpm lint` + `pnpm test:compile` + the fast workspace subset. |
| `pnpm test:all` | Every suite above, including Docker, Go, browsers, and AI review. Reports failures after running the remaining suites. |
| `pnpm test:ci` | Full suite plan. GitHub Actions partitions the Linux suites with `--only 'Suite;Suite'` and runs the native Fleet suite on each OS. An empty or unknown selection fails. |

Each tier lists its parts, so a single suite can be run on its own:

| Command | Purpose |
| --- | --- |
| `pnpm test:compile:types`, `:proto`, `:generated`, `:go` | Typecheck, Buf lint/format, generated-code freshness, Go vet and build. |
| `pnpm test:unit:workspace` | Serial unit tests of every workspace package except Docker E2E and generated proto. |
| `pnpm test:unit:scripts` | Root tooling: development startup, route paths, translations, browser-local time, the Docker entrypoint, and this runner. |
| `pnpm test:unit:go` | The Go suites: device compatibility, hardware control, and hardware monitoring. |
| `pnpm test:unit:device-compat` | Installer shell and storage regression. |
| `pnpm test:unit:engine-compat` | Engine switcher, telemetry, and tool compatibility. |
| `pnpm test:sb:ui` / `pnpm test:sb:ai` | Containerized pixel regression / AI story review. |
| `pnpm test:sb:browser` | Fleet browser regressions. They start an isolated Storybook unless `STORYBOOK_URL` is supplied. |
| `pnpm test:sb:admin` | The opt-in Admin browser regression suite. |
| `pnpm test:e2e:integration` | Server and Gateway tests that boot the real HTTP app against a temporary SQLite store or a real peer. |
| `pnpm test:e2e:container` | The [Docker E2E suite](../e2e/README.md). |
| `pnpm test:e2e:deploy` | Deployment scripts and the containerized Engine/Fleet device suites. |
| `pnpm test:e2e:irl` | Fleet enroll → native service → new Pi session → `hello world` → unenroll. Requires a disposable GitHub-hosted VM and publishes JSON evidence. |
| `pnpm --filter <package> test` | One package's unit suite, such as `@hub/server`, `@hub/gateway`, `@hub/app`, or `@hub/admin`. Its boundary tests run with `test:integration`. |

## Full-suite scheduling and timing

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
interaction snapshots, page capture, and comparison or golden updates.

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
Linux engine-device tests pass the engine mode explicitly because the runner
has no controlling terminal. The interrupted-install check requires SIGKILL,
not just any installer failure. The deployment shard frees disk before
building its lab images, prunes unneeded build layers afterward, and pulls
both runtime images the isolated tailnet fixture inspects locally.

Configure `protect-main` to require `secret-audit`, `test (core)`,
`test (storybook)` and `test (deploy)` for pull requests. The browser and
Docker end-to-end suites are nightly-only and must NOT be required PR
checks (a skipped required check blocks merges): `test (e2e)`,
`build (e2e-irl-fleet)`, `test (e2e-irl-{os}-fleet)` and
`test (e2e-irl-windows-device)` run only in the single scheduled nightly
run, on `main` pushes, and on manual dispatch — the one `ci.yml` schedule
is the only nightly; these jobs are gated per-job by `if:`, never by a
second `schedule:` entry. Keep their failures triaged from the nightly:
a red nightly means the last merged change broke a lab that no PR caught.
The `secret-audit` gate scans incrementally on pull requests
(`origin/<base>..HEAD`): a finding only ever reddens the PR that introduced
it, never an unrelated branch. The nightly schedule, `main` pushes, and
manual dispatches run the full-history audit (`--all`) instead, which is
what catches pre-existing history and findings introduced by a scanner
upgrade; when bumping the pinned gitleaks image, run that full audit on a
branch first and clear or hand-allowlist the new findings before merging
the bump. `scripts/test-suites.test.cjs` pins both scan scopes.
Keep `test (ai-review)` outside the required checks. It runs only via
**Actions → Storybook AI Review → Run workflow** or
`gh workflow run ai-review.yml --ref BRANCH`. Select a trusted branch because
the review uses repository secrets. Failures remain visible in that run.
Local `pnpm test:sb:ai`, `pnpm test:storybook` and `pnpm test:all` are unchanged.
The native job uses GitHub-hosted Linux, macOS and Windows VMs. It starts an
isolated Hub bound to loopback, downloads its actual Gateway release through
the served installer and calls a local fixture model from real Pi. Each leg
must emit JSON evidence. Require the build itself as well, since GitHub can
conclude dependent jobs as skipped if their build fails. Windows does not
need Docker Desktop for this smoke test; the separately scheduled auth-on
`test (e2e-irl-windows-device)` lab is distinct. Use the workflow's
`native_only` dispatch input for native-only diagnosis, not merge verification.
For local runs, select the suites for which your host has prerequisites (e.g.
`pnpm test:ci --only 'Deployment: engine devices'`); the native harness refuses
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
is `GLM-5.3-Flash-EXL3` at `high` effort). The pixel suite installs its own
browser and uses the same `linux/amd64` image and goldens on Linux and macOS.
See the [workspace setup](../mock/workspace/README.md). Docker configuration
lint (`lint:docker`) and live deployment verification remain separate gates.

## Storybook commands

| Command | Purpose |
| --- | --- |
| `pnpm test:storybook` | Pixel regression, AI review, then the Fleet and Admin browser regressions. |
| `pnpm test:sb:ui` | Run interaction-state Vis snapshots and full-page golden comparisons in Docker without AI calls. |
| `pnpm test:sb:ai` | Review story source, titles, and categories with the configured review model, without UI tests. |

Development does not require Docker: `pnpm dev` starts Storybook with the
debug stack. To start Storybook on its own, run `pnpm storybook`; to build
it, run `pnpm --filter agent-workspace-mock build-storybook`. For snapshot
updates, credentials, and resuming a review, see the
[Storybook workspace guide](../mock/workspace/README.md).

## Storybook single-runner design (planned)

**Current behavior.** `pnpm test:sb:ui` runs Vitest interaction snapshots,
then opens each story again in Playwright for a final viewport comparison.
Both stages can report failures in the same run. `--update-vis` refreshes
only the first set. For a layout change affecting both, use
`pnpm test:sb:ui --update-goldens` in the canonical Linux container, inspect
both sets of diffs, then rerun `pnpm test:sb:ui` without update flags.

**Target.** Execute each test story once per run. A screenshot records a
state at a chosen scope; the scope should not require a second browser run.

```text
Vitest Browser: load story once → run play() once
    ├─ named interaction states → element or viewport captures
    └─ settled final state      → viewport capture where required
                                  ↓
                    shared comparison and diff report
```

Choose the smallest scope that would catch the regression. If a change
outside the element should fail the test, capture the viewport. For example,
a button hover needs a close-up while the pointer is still over it; a modal
may need both a close-up and a viewport showing its position and backdrop.
A final screenshot cannot replace intermediate states. AI review remains
separate and is not a dependency of pixel checks.

### Migration and acceptance

Land three independently verifiable PRs. Do not reduce coverage while changing
how stories execute.

1. **Unify execution.** Capture the settled viewport after `play()` in the
   Vitest browser for every test story. Keep both existing comparators and
   golden trees. Compare against the same commit's existing references,
   without regenerating them. Preserve viewport settings, font and paint
   readiness, pointer handling, and reporting of render, play and console errors.
2. **Unify comparison and recording.** Use one capture API with explicit
   state names and scopes, one comparison pipeline and one diff report.
   Preserve reviewed text-raster exceptions, masks and per-scope sensitivity.
   Report every failed state by story and scope, including missing or obsolete
   references. Make `--update-goldens` the sole update entry point; export
   candidates only after all required captures and coverage checks succeed.
3. **Remove redundant captures.** Replace automatic final screenshots with
   explicit viewport coverage where needed. For each removal, document which
   remaining capture detects the same regression or why the surrounding UI
   is outside the test's scope. Keep coverage checks for every declared state,
   including responsive layouts, overlays and cross-component interactions.

At each stage run the full Linux pixel suite repeatedly without updates.
Verify that deliberate changes to an intermediate state and to surrounding
layout are both detected in one run. Review visual differences rather than
loosening tolerances. Compare repeated warm runs on the same runner and
revision, reporting image build time separately. One local pre-migration run
spent about 250 s on interaction checks, page capture and comparison combined;
150–180 s is a performance target, not a correctness gate.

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
