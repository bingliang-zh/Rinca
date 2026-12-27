# AGENTS.md — Working in this repo

## Architecture Diagram

The overall project architecture reference is the maintained Mermaid source
in [`docs/architecture/project-architecture.md`](docs/architecture/project-architecture.md).
Feature-level reference views are maintained as inline Mermaid blocks in
their owner specs (for example, the Hardware Monitor feature diagram in
`docs/spec/24-hardware-monitor.md`).

Whenever a change alters a runtime boundary, public route family, provider,
protocol adapter, storage backend or schema ownership, web-client boundary,
authentication boundary, background worker, sidecar, external service, or
deployment topology, update the Mermaid diagram in the same change set.

Before review, verify that the diagram still matches the relevant owner specs,
especially `docs/spec/00-overview.md` and the applicable provider, media,
hardware-monitor, and deployment specs, and that every committed Mermaid
block still parses and renders in a headless Mermaid runner. The committed
Mermaid source is the maintained diagram source; do not commit generated
diagram images.

## Tooling

This project requires **Node 22** (the `.nvmrc` pins it; Docker images use
`node:22`). Node 23+ ships a built-in global `localStorage` that shadows the
jsdom one under vitest and breaks every suite that calls `localStorage.clear()`
(`TypeError: localStorage.clear is not a function`). Run `nvm use` (or install
Node 22 another way) before `pnpm test`.

This project uses **pnpm**. Do not use `npm` or `yarn` — they will create a
conflicting `package-lock.json` / `yarn.lock`. Install with `pnpm install`,
run scripts with `pnpm <script>` (e.g. `pnpm dev`, `pnpm test`).

## Default Authorization

- Update specs, review them internally, write tests, implement, and commit
  within the user's requested scope without separate approval.
- Ask only about material ambiguity, scope expansion, or destructive actions
  outside the authorized workflow.
- An explicit deployment request preauthorizes the requested deployment.
  Determine routine versions and execution details using repository defaults.
  Perform plan and pre-deployment reviews internally without further prompts.
- Preauthorization never waives applicable checks, backups, verification, or
  rollback requirements. Flow B does not use automated test results as a
  release gate; see the Release Flow Contract. Stop and ask if a safety check
  fails or scope materially changes.
- Honor any user instruction to require confirmation, limit changes, or avoid
  committing or deploying. A feature request alone does not authorize deployment.

## Storybook testing policy

- For every page/UI bug fix, add a Storybook story that reproduces the affected
  state using the real page or component. Verify the fix in Storybook and run
  `pnpm test:storybook` before calling it done; a unit test or app-only check does
  not replace this step.

- Storybook tests must be screenshot regression tests only. Do not add standalone rendering, interaction, computed-style, geometry, or business-behavior assertions to Storybook stories.
- Keep component previews available without running them as tests. Only stories with screenshot assertions may opt into the test runner.
- Interactions and readiness waits are permitted only to prepare a screenshot state; verify the visual outcome with screenshot assertions.
- Never update screenshot references or relax comparison tolerances merely to make a failing test pass. Inspect and explain visual differences before accepting a new reference.
- Golden (screenshot reference) production must run in the canonical Linux
  container via `pnpm test:sb:ui --update-goldens [story filter]`.
  Element and viewport captures share the same per-story references.
  A native host run (e.g. `vitest run --project storybook` on macOS) may be
  used as a debugging aid only; its darwin captures are gitignored and are
  never a fallback for producing or accepting goldens.
- When no Docker engine is reachable on macOS (`docker info` fails or no
  context is usable), use Colima: start it with `colima start --cpu 4 --memory 6`
  (or reuse the running `colima` docker context) and point `docker` at it
  before running `pnpm test:sb:ui`. Do not skip the container and accept host-
  rendered goldens instead.
- Place non-visual behavior tests in the appropriate unit, integration, or end-to-end suite outside Storybook.

## Bug fix regression policy

- Every bug fix must land with a regression test that fails on the pre-fix
  code and reproduces the reported failure mode, not only the happy path.
  Choose the lowest sufficient layer: a unit/integration test for server or
  pure-logic bugs, a Storybook screenshot story for UI bugs (see the Storybook
  testing policy above), and an end-to-end or deploy-e2e check when the bug
  only appears across real request chains, deployments, or upstream services.
- When a recurring-failure check is cheap to express as a live probe, also add
  it to Admin preflight (see
  [42-admin-preflight.md](docs/spec/42-admin-preflight.md)) so production
  configuration drift is caught from the Dashboard. Do not add preflight nodes
  whose cost or side effects exceed the existing safety boundary.
- When verifying preflight behavior against a deployed instance, run the real
  Admin preflight job the Dashboard uses (`POST /admin/preflight`, or the UI's
  run control) and read the persisted job result. Calling branch functions or
  replaying a single check by hand is only a debugging aid: it bypasses job
  persistence, the Dashboard view, and the real profile/key plumbing, so it
  proves less than the user sees and leaves the UI showing the previous run.
- The regression test must be strong enough that the same class of problem
  cannot silently return: assert the exact failing condition (error status,
  rejected parameter shape, missing config, visual state), at the layer where
  the user encountered it. A fix without such a test does not pass review.

## Main Checkout Protection

Several Pi sessions may work on this repository at once. Never implement
changes directly in the `main` checkout: the main worktree may hold another
session's uncommitted work, and competing edits on the same tree corrupt each
other. Instead:

1. Create an isolated worktree and branch from the latest `origin/main`:
   `git worktree add ../rinca-<topic> -b <feat|fix>/<topic> origin/main`.
2. Implement, test, and commit entirely inside that worktree. Never touch the
   uncommitted files in the main checkout.
3. When done, push the branch and open a pull request against `main`. Do not
   merge back into `main` automatically; merging is the user's decision.
4. After the PR merges, remove the worktree and the local branch.

## Development Workflow

Use spec-driven development and TDD for behavior changes in this repo:

1. Update the relevant spec first.
2. Review and resolve open spec questions before implementation.
3. Review the spec internally against the requested scope; ask only when a
   material decision requires user input.
4. Write failing tests for the approved behavior.
5. Implement the smallest change that makes the tests pass.
6. Refactor only after tests pass.
7. Run focused tests and build verification before summarizing.

For persistent schema or stored-data changes, follow the
[storage migration checklist](docs/spec/02-storage-db-schema.md#persistent-schema-change-checklist)
before review; an application startup migration alone does not pass this gate.

Every business-behavior change must update its owning spec or design document
in the same change set. This includes API behavior, workflows, validation,
state transitions, user-visible business rules, and operational diagnostics.
If no owner document exists, create one under `docs/spec/` before implementing
the code. Pure refactors with no observable behavior change may instead state
that explicitly in the change summary.

Do not start implementation for a reviewed feature while unresolved review
markers or unfurled answers remain in the relevant spec sections.

When writing specs, define each concept in one owner document. Other specs or
`AGENTS.md` should link or refer to that owner instead of copying the same rule.
If a duplicated rule is found, collapse it back to a reference before review.

## Server-Backed Frontend State

For frontend state whose source of truth belongs on the server:

1. Apply the user's edit to a staged frontend state immediately.
2. Send the corresponding mutation to the backend for persistence.
3. On success, let the backend push the corresponding authoritative update to
   all connected frontends.
4. On failure, notify the originating frontend and revert its staged state to
   the last authoritative state.

Do not introduce a `busy` state for this pattern. Do not use transient busy
flags to lock frontend controls while the mutation is in flight; represent
staged changes and authoritative updates directly.

Use this pattern for new server-backed frontend state. Do not proactively
refactor existing code that does not follow it. When changing existing code
encounters a mismatch with this pattern, refactor that touched code to follow
the pattern in the same change.

## Release Flow Gate

Publishing to `ai-preview` and releasing to `ai` are two different flows,
selected from the user's request. Never upgrade a flow without an explicit
user ask, and ask when the request is ambiguous:

- **Flow A — preview candidate (default for publishing `ai-preview`):**
  prerelease version only
  (`<candidate>-preview.<UTC-YYYYMMDD>.<random-lowercase-hex>`), no
  changelog entry, no Git tag, preserve Preview data by default.
- **Flow B — formal release (explicit production deployment or release request):**
  finalize the version, add the changelog
  entry, merge the release PR and tag the merged commit. Preview validation
  of the tag is recommended, not required; honor an explicit skip before
  starting it. Use the production runbook in `deploy/SPEC.md` (Scenario 3).

An explicit request such as "deploy preview" or "deploy prod and preview"
preauthorizes the deployment sequence. Preview automatically selects and
reports its Git-derived version unless the user chooses a bump or version;
no version approval is required. For production, show the exact proposed
stable version and wait for confirmation before the first release action.

Flow A's plan review and final pre-state check, and Flow B's plan review and
immediate pre-production go review, remain mandatory. Keep runtime safety checks and any production approval flags intact. After
production version confirmation, do not ask for duplicate approval unless
scope or safety state changes.

Authorization is scoped to the requested deployment, not unrelated or future
deployments. Stop and ask if a safety check fails or scope materially changes.
The normative contract, including version defaults, review contents, backups,
verification, and rollback requirements, lives in the
[Release Flow Contract](deploy/SPEC.md#release-flow-contract).

## Release Workflow

This workflow is flow B of the [Release Flow Gate](#release-flow-gate).
Gate 1 must pass before step 1, and Gate 2 passes immediately before the
production deploy step (step 8) of [Merge and Production Deployment
Order](#merge-and-production-deployment-order).

When the user asks to release a version tag, for example "release 0.5.0 tag",
complete this sequence end to end:

1. Confirm the repo root, current branch, clean worktree, latest remote state,
   and existing tags. Releases should happen from `main` unless the user
   explicitly says otherwise.
2. Inspect commits since the previous stable tag and update
   `app-metadata.json`: set `version` to the requested version and prepend an
   English changelog entry that follows
   [Changelog Convention](docs/spec/91-changelog-convention.md), based on the
   git history. This file is the product
   version source used by the web surfaces and health endpoints.
3. Build the metadata-consuming surfaces:

   ```bash
   pnpm --filter @hub/server build
   pnpm --filter @hub/app build
   pnpm --filter @hub/admin build
   ```

4. Commit the metadata as `chore: release vX.Y.Z` on a release branch and
   open a PR against protected `main`. Keep the metadata commit separate
   from any accompanying policy changes. Do not tag a PR head.
5. After merge, verify the reviewed scope on `main`, then create the annotated
   `vX.Y.Z` tag on the merged release commit. Run `pnpm release:changelog`;
   require no `app-metadata.json` diff before pushing the tag. Resolve any
   mismatch through review, never by rewriting published history.

## Preview Candidate Workflow

This workflow is flow A of the [Release Flow Gate](#release-flow-gate).
The plan states the exact candidate version string and the data-refresh
decision (keep Preview data by default); the final Preview pre-state
is checked automatically after candidate preparation.

Deployment is scripted: `deploy/scripts/deploy-preview.sh` (tests:
`deploy/tests/deploy-scripts.test.sh`) prints the plan without prompting,
enforces the automatic pre-state check, deploys the
exact pushed candidate commit, preserves Preview data
(unless explicitly `--data-refresh auto`), and supports `--rollback`. The
`deploy-ai-proxy-hub` skill (`.codex/skill/deploy-ai-proxy-hub/SKILL.md`)
maps user intent to script arguments; do not hand-write the ssh/cp
sequence.

For both Preview modes the protected PR merge is sufficient test evidence.
Do not run tests or check CI again before deployment. Keep the deployment
safety checks, backups, and post-deployment verification in the contract.

For small Preview updates, Flow A Light is available with `--light`.
Light mode requires Preview to be an ancestor of the
candidate and keeps Preview data and Agent workspaces. It replaces only the
Hub for Hub-only changes; Pi, dependency, Compose and unknown changes retain
the full Compose start and workspace readiness checks. Final pre-state,
health, public auth/version verification, production-version comparison and
rollback requirements are unchanged. See
[`deploy/SPEC.md`](deploy/SPEC.md#flow-a-light).

An ordinary deployment to `ai-preview` is not a formal release unless the user
explicitly asks for a release or version tag:

1. Inspect commit subjects and bodies from the newest stable Git tag to the
   candidate base. Infer `major` for breaking changes on stable versions,
   `minor` for breaking changes while the stable major is `0`, `minor` for
   `feat` commits, and `patch` otherwise. Preview-preparation commits do not
   count as feature evidence. Use `--branch main` to infer and apply the
   version without waiting for approval. The plan reports the evidence and
   version. In the temporary build context only, set the top-level `version`
   in `app-metadata.json` to `<base>-preview.<UTC-YYYYMMDD>.<random-lowercase-hex>`.
2. Do not add a formal changelog entry and do not create a Git tag.
3. Deploy the existing merged tip with `--branch main`, or pin a merged SHA
   and prerelease version with `--candidate-commit` and `--build-version`.
   No Preview-only version commit, push or PR.
   Use the [Preview artifact pipeline](deploy/SPEC.md#preview-build-and-distribution);
   never build on the deployment host, including during rollback.
4. Tag the Docker image as `v<preview-version>` and make the Preview `.env`
   `IMAGE_TAG` match it.
5. Run the same online Preview verification gate used for release candidates.

The formal [Release Workflow](#release-workflow) applies later only when the
user explicitly promotes accepted work into a stable version/tag.

## Merge and Production Deployment Order

Use this order for a user-visible release that will be merged into `main` or
deployed to the production instance. The detailed release rules live in
[Release Workflow](#release-workflow); deployment mechanics and rollback live
in [`deploy/SPEC.md`](deploy/SPEC.md); public acceptance checks live in
[`deploy/VERIFICATION.md`](deploy/VERIFICATION.md).

1. **Define the release.** Choose the version explicitly and update
   `app-metadata.json` with an English changelog entry based on the actual
   user-visible changes. Stop if the version or changelog is not ready.
2. **Freeze the scope.** Confirm the repository root, branch, remote state,
   tags, and intended diff. Commit all intended feature changes; do not reset
   or discard existing user work.
3. **Integrate `main`.** Fetch the latest `main` and rebase the feature branch
   onto it. This repository keeps a linear history: create no merge commits
   (rebase, then push main as a fast-forward). Resolve conflicts and rerun the
   focused tests from the rebased tip. Do not deploy a branch that still has
   unresolved integration or unreviewed changes.
4. **Run the local build and lint gate.** Flow B does not require automated
   test suites to pass as a condition of deployment; report known test failures
   and risks in the release review. Development-stage test and Storybook
   policies remain applicable to changes in their scope.

   ```bash
   pnpm lint
   pnpm build
   pnpm lint:docker
   ```

5. **Create an immutable candidate.** Complete the commit, tag, and
   tag-derived metadata check in [Release Workflow](#release-workflow). Verify
   the new version appears in `/app/changelog` and is the same version reported
   by `/health`.
6. **Validate Preview (recommended, optional).** If the operator skips this
   step, record the decision in Gate 2 and leave Preview unchanged. Otherwise
   deploy the tag according to [`deploy/SPEC.md`](deploy/SPEC.md), then run:

   ```bash
   bash deploy/scripts/verify-online-deployment.sh \
     --base-url "https://<preview-domain>"
   ```

   Also perform the cookie-free `curl` `/admin` and `/app` login checks from
   [`deploy/VERIFICATION.md`](deploy/VERIFICATION.md); do not use an existing
   signed-in browser session as proof of anonymous access. Keep production
   running and untouched while Preview is being validated. A failed check
   stops the release; it cannot be reclassified as a skip.
7. **Prepare production safety.** Before changing production, freeze writes,
   back up the actual production `server/data`, verify the archive, record the
   current image/config for rollback, and confirm the production `.env`,
   reverse-proxy target, port, data mount, and `TRUSTED_LAN_MODE` boundary.
   Follow the independent production-candidate and backup rules in
   [`deploy/SPEC.md`](deploy/SPEC.md); do not improvise an in-place overwrite
   or stop, rewrite, or move the preview instance.
8. **Deploy production and verify.** Follow Scenario 3 with `DEPLOY_ENV=prod`
   on the shared `deploy/scripts/deploy-preview.sh` entry point. Use the exact
   approved stable version; never move the Preview checkout. Wait for the
   production health check, then run the same verification gate against the
   production HTTPS hostname. Repeat the cookie-free `curl` login checks from
   [`deploy/VERIFICATION.md`](deploy/VERIFICATION.md) and record the acceptance
   result. A deployment is not successful until this gate passes.
9. **Rollback on failure.** If any post-deploy check fails, stop reporting
   success and restore the recorded production image/config/data using the
   rollback procedure in [`deploy/SPEC.md`](deploy/SPEC.md).

## Design Principles

### 1. No protocol translation in this codebase

This proxy exposes multiple public protocols (Anthropic Messages, OpenAI
Chat-Completions, OpenAI Responses). **Every public surface maps to the
resolved provider's upstream endpoint that natively speaks that exact
protocol.** No wire-shape conversion happens here, ever. No exceptions.

Why: every translation layer is a long tail of edge cases (tool calls,
streaming events, finish reasons, usage accounting, vision parts) that
silently drift between protocols. Two protocols, one wrapper, infinite bugs.

How to apply this when adding a model or provider:

1. Discover the model from its provider catalog, e.g. Copilot `/models` or a
   vLLM/OpenAI-compatible `/models` response. Keep provider identity attached
   to the model throughout resolution.
2. Pick the public surface whose URL/wire-shape matches a native endpoint on
   the resolved provider. Use the provider's upstream model id verbatim unless
   the provider has an explicitly documented local alias rule.
3. If no existing surface matches, add a new same-protocol public surface or
   provider-native passthrough route. Do not bolt the model onto an existing
   surface that speaks a different protocol.
4. `/api/v1/models` is the authoritative available-model catalog for API
   users. It must return only models the authenticated key can use, and each
   model must include enough protocol/endpoint metadata for clients to call the
   matching public endpoint.
5. Unscoped compatibility routes such as `/api/v1/messages` are only URL
   syntax sugar. They select a provider by the spec-defined priority among
   providers that expose the requested model and that the key may use, then
   internally behave as the equivalent provider-scoped URL.
6. Provider-scoped routes such as `/api/{provider}/v1/messages` select the
   provider first, then forward to that provider's native endpoint. After the
   provider is selected, do not fall back across providers.

If a future client needs a protocol this proxy doesn't expose (e.g. a
Gemini-native SDK), build a separate adapter service in front of this one.
Translation does not belong in this codebase.

### 2. API Overview

Detailed route contracts live in `SPEC.md` and `docs/spec/*`. This table is the
repo-level map of current and target-supported route families only.

#### Health and Web Entry

| URL | Purpose | Access |
| --- | --- | --- |
| `GET /health` | Process health and version. | Public. |
| `GET /app/*` | User web app entry and assets. | Public entry; concrete API calls require user auth. |
| `GET /admin/*` | Admin web app entry and assets. | Auth boundary is defined in `docs/spec/01-runtime-auth-storage.md`. |

#### Admin APIs

| URL | Purpose | Access |
| --- | --- | --- |
| `/admin/api/*` | Admin key, provider, session, and usage management. | Admin auth. |

#### Model Catalog and Extra / Media APIs

| URL | Purpose | Access |
| --- | --- | --- |
| `GET /api/v1/models`, `GET /api/{provider}/v1/models` | Aggregate or provider-scoped model catalog plus protocol/endpoint usage metadata. | User auth; returns only models the key can use. |
| `GET /api/extra` | Non-LLM extra/media config, such as image defaults and future media capabilities. | User auth; filtered by key/provider permissions when applicable. |
| `POST /api/extra/images/generations` | Image generation. | User auth; media permission applies when configured. |
| `POST /api/extra/images/edits` | Image edits. | User auth; media permission applies when configured. |

#### LLM Provider APIs

Basic rules:

- Unscoped routes (`/api/v1/...`) are lightweight URL syntax sugar. They
  search providers in the spec-defined priority order after applying the
  user's provider permissions and the endpoint support advertised by
  `/api/v1/models`, then internally behave as the equivalent provider-scoped
  URL.
- Provider-scoped routes (`/api/{provider}/v1/...`) select the URL provider
  first, then verify the user can access that provider/model/endpoint.
- `/api/v1/models` is the source of truth for available models and endpoint
  support. If a client needs deterministic provider selection, it should use
  the provider from the model row and call the provider-scoped URL.

| URL | Purpose | Access |
| --- | --- | --- |
| `POST /api/v1/messages`, `POST /api/{provider}/v1/messages` | Anthropic Messages. | User auth; provider permission applies. |
| `POST /api/v1/chat/completions`, `POST /api/{provider}/v1/chat/completions` | OpenAI Chat-Completions. | User auth; provider permission applies. |
| `POST /api/v1/responses`, `POST /api/{provider}/v1/responses` | OpenAI Responses. | User auth; provider permission applies. |

Do not add `/messages/count_tokens`, `/completions`, `/embeddings`,
`/audio/*`, `/tokenize`, or `/detokenize` in the first multi-provider tranche.
Add a focused spec and TDD plan first if a real caller needs one of those later.

#### Usage APIs

| URL | Purpose | Access |
| --- | --- | --- |
| `/api/usage/*` | API-key scoped usage from local proxy logs. | User auth; never provider-native `/usage`. |

### 3. Shared web layer (公共层) — changes land on every consumer

Some features are written ONCE in `web/shared` (the 公共层 / shared layer)
and consumed by several SPAs. The usage page is the canonical case: the
template in `web/shared/src/usage` + every `usage-*` style and consumer-facing
string, the user-app consumer (`web/app`, Bearer `/api/usage/*` routes,
English AND Chinese i18n) and the admin consumer (`web/admin`, session
`/admin/api/stats/*` routes) together form ONE layer — a change to any one
part of it is a change to the WHOLE layer.

Rule: when a usage-page (or any multi-consumer `web/shared`) behavior
changes, update every affected part of that layer in the same change set
and verify BOTH consumers. A feature that renders on only one side, or that
is missing captions/layout on one side, is not done; one-sided changes are
review-blockable. The concept and its per-file inventory are defined in
`docs/spec/46-usage-shared-template.md` (owner document) — read it before
touching usage-page behavior.
