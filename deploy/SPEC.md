# Deployment Spec Draft

This document owns the deployment design for `ai-proxy-hub`.

Status: approved target design; implemented by the templates and scripts in
this directory. The Pi sidecar additions below are approved but not yet
implemented and remain subject to the implementation gate in
`docs/spec/22-target-web-search-adapter.md`.

## Current Observed State

This spec uses deployment variables instead of hard-coded hostnames or ports.

| Variable | Meaning |
| --- | --- |
| `<service-root>` | Parent directory for service instances, usually `~/Services`. |
| `<prod-host>` | SSH host for the production server. |
| `<prod-domain>` | Public production hostname, defaults to `ai.example.invalid`. |
| `<preview-domain>` | Public preview hostname, defaults to `ai-preview.example.invalid`. |
| `<repo-url>` | Git URL for this repository. |
| `<release-tag>` | Git release tag being deployed, for example `v0.5.0`. |
| `<preview-commit>` | Exact pushed Git commit selected for a non-release preview deployment. |
| `<preview-version>` | Prerelease identifier derived from the requested candidate version, for example `0.7.3-preview.20260820.a1b2c3`. |
| `<from-version>` | Current data-compatibility version of a data directory, read from `server/data/DATA_VERSION`. Form `YYYYMMDD.N`, for example `20260702.0`. **Not an app version** — passing `vX.Y.Z` makes `migrate-data.sh` fail with `invalid data version`. |
| `<to-version>` | Data-compatibility version the release requires, read from `deploy/migrations/data/VERSION`. The deploy scripts auto-detect both versions when `--from`/`--to` are omitted (recommended). |
| `<prod-dir>` | Production instance directory: `<service-root>/ai-proxy-hub` on the live host. |
| `<prod-dir-name>` | Basename of `<prod-dir>`: `ai-proxy-hub`. The production scripts default to `ai-proxy-hub-prod`, so pass `--prod-dir-name ai-proxy-hub`. |
| `<preview-dir>` | Preview instance directory, usually `<service-root>/ai-proxy-hub-preview`. |
| `<backup-dir>` | Backup directory, defaults to `<service-root>` so backups are visible with a direct `ls <service-root>`. |
| `<preview-data-backup-root>` | Preview data-refresh backup root, defaults to `<service-root>/ai-proxy-hub-preview-data-backups`. |
| `<prod-container>` | Production container and Compose project name: `ai-proxy-hub`. |
| `<preview-container>` | Preview container name, usually `ai-proxy-hub-preview`. |
| `<prod-pi-container>` | Production Pi bridge container, `ai-proxy-hub-pi-agent`. |
| `<preview-pi-container>` | Preview Pi bridge container, `ai-proxy-hub-preview-pi-agent`. |
| `<port-prod>` | Localhost-bound production host port. |
| `<port-preview>` | Localhost-bound preview host port. |
| `<container-port>` | Container HTTP port, usually `4000`. |

Reverse proxy:

- `<prod-host>` uses Caddy as its public reverse proxy.
- Caddy serves `<prod-domain>` and reverse proxies it to
  `127.0.0.1:<port-prod>`.
- `127.0.0.1:<port-prod>` is reserved for `<prod-domain>` only. Other
  hostnames should not forward to this production ai-proxy-hub port.

Temporary production cleanup note:

- If the live Caddy config has a temporary non-production hostname that also
  proxies to `127.0.0.1:<port-prod>`, that block is not part of the
  ai-proxy-hub deployment contract and should be removed. After the live cleanup
  is done, remove this note from this spec.

Service layout:

- Current production directory: `<prod-dir>`.
- Current container: `<prod-container>`.
- Current Docker image tag: `<current-image-tag>`.
- Current host port: `127.0.0.1:<port-prod> -> container <container-port>`.
- Current persistent data mount: `./server/data:/app/server/data`.

Legacy deploy files:

- The old provider-specific TLS and reverse-proxy files have been removed;
  they described a retired deployment path rather than the current Caddy
  deployment.

## Goals

The deployment design should make releases predictable, short-lived, and easy
to roll back.

Target properties:

- Build and lint before production. Online validation on Preview is
  recommended and may be skipped under the Flow B rules.
- A preview instance exists at a separate subdomain.
- Preview and production have separate service directories, container names,
  host ports, data directories, and Pi containers.
- Caddy is the only public reverse proxy layer.
- The application container only listens on localhost-bound host ports.
- Deployment operations are configuration-driven: changing hostnames, ports,
  image tags, and env values should not require editing app code.
- Rollback starts from a filesystem backup of the previous production
  directory.

Non-goals:

- This spec does not define app behavior, provider routing, API auth, or usage
  accounting. Those are owned by `SPEC.md` and `docs/spec/*`.
- This spec does not require Kubernetes or a cluster orchestrator.
  Docker Compose plus Caddy hosts the application. Fleet devices connect via
  their own Gateways; see [Fleet and the retired hosted overlay](#fleet-and-the-retired-hosted-overlay).

## Target Server Layout

Use explicit instance directories under `<service-root>`:

```text
<service-root>/
  ai-proxy-hub/            # production: Compose project, container, and directory
    .env
    docker-compose.yml
    .runtime/hardware-control/
    server/data/
  ai-proxy-hub-preview/
    .env
    docker-compose.yml
    .runtime/hardware-control/
    server/data/
  ai-proxy-hub-prod-backup-YYYYMMDD-HHMMSS.tar.gz
  ai-proxy-hub.failed-YYYYMMDD-HHMMSS
```

Each instance uses the repo root `docker-compose.yml` from its own git checkout.
Do not maintain a second compose template under `deploy/`.

Production predates the preview instance and is named `ai-proxy-hub`, not
`ai-proxy-hub-prod`. Renaming it would change the Compose project, container
name, and every volume and network name, so the name is the live layout rather
than a migration in progress. Two consequences are intentional and must not be
"fixed" independently:

- `backup-prod.sh` names archives `ai-proxy-hub-prod-backup-*` regardless of
  `<prod-dir-name>`, because its retention glob matches that prefix.
- The production scripts keep `ai-proxy-hub-prod` as their default
  `--prod-dir-name`, so a production invocation always passes the real name
  explicitly instead of relying on a default.

Production follows the deployment scenario below: optionally validate the
release in Preview, create an independent production candidate checkout of
the immutable tag, freeze and back up production, migrate a copy of
frozen production data in the candidate, then switch only the production
directory. Preview stays online and unchanged throughout the production
switch.

## Instance Contract

### Instance lifecycle

An environment owns a fixed public Hub origin and, in managed mode, a fixed
Headscale origin. Neither changes with a container or release. Compose service
names are not node identities. The private deployment entry point distinguishes:

| Operation | Hub / Pi | Hub data and ingress identity | Dedicated Headscale |
| --- | --- | --- | --- |
| ordinary upgrade | reconcile images, migrate if required | preserve | leave running |
| `--recreate` | force recreate application containers | preserve | leave running |
| `--rotate-node` | maintenance of an existing authenticated installation | keep Hub ID and DB, replace ingress only | keep DB and every unrelated node |
| `--clean-install` | explicit rebuild | verified backup, initialize new state | reset only an instance-owned control plane after backup |

Maintenance modes are mutually exclusive; a plan never makes changes. Never
interpret missing state as permission to initialize during upgrade. Reject
external control-plane reset, cross-project resources and unconfirmed destructive
operations. Dedicated Headscale image/config changes are separate maintenance,
not implicit consequences of an application upgrade. Back up an unchanged live
Headscale SQLite store using the SQLite backup API, not a file copy of a live
WAL database. Preserve stopped-Hub data and rollback images. A clean install
requires fresh admissions; do not reuse old join keys or device registrations.

On Preview, keep existing data by default. Reuse the single ingress node when
it also carries the Hub link. Validate its identity, node ID and address before
and after a deploy. Never issue an extra link admission, change the Tailnet ACL
or replace a missing ingress as a side effect of application deployment. Do not
restart Headscale alongside an ordinary Hub roll. Distinct device identities
and existing peer routes survive this process. WebSockets terminating at the
Hub may reconnect; this is not a zero-downtime application handover.

### Private local installation

Run `deploy/scripts/deploy.sh` on the Docker host. `--name` defaults to
`rinca` and sets the Compose project and Hub container; the Pi and managed
Headscale containers use `-pi-agent` and `-headscale` suffixes. Compose
service DNS names are unchanged. `--instance-dir` overrides `$HOME/.rinca`
(or `$HOME/Services/<name>` for a named instance) independently of the project.
The compatibility entry point `deploy-local.sh` keeps its old `rinca-local`
project and directory defaults. `--plan` reports the selected instance,
authentication, data version, backup and artifact request without contacting
Docker or writing state. A different name is not a rename or adoption: a
colliding project or existing unmarked data must stop the operation. The
public Preview and production release gates stay in their existing entry points.
First install needs explicit `--auth-mode`
(`off` only on an access-controlled LAN, `on` requires managed Headscale).
Preserve the decision on upgrade. Generate independent Pi and (only for on)
admin secrets once in private `.runtime` files, never in user `.env`. Default
local search to Exa (spec 22). Keep `docker-compose.local.yml` optional.
Use an explicit successful `--artifact-run` or resolve `--commit` (default
latest origin/main) and reuse a matching verified build. Without an explicit
run, derive `<base>-preview.<YYYYMMDD>.<sha8>` from the selected commit's
metadata version core, committer calendar date (Git `%cs`, in its recorded
time zone) and first eight SHA digits. Use this version for artifact lookup,
the temporary build tree, image labels, receipt and health check. Never edit
the checkout. An explicit run keeps its published version. Only absence of a
matching build permits a local build from the selected tree. Never replace
a failed verification with compilation. Local compilation uses a temporary
pinned Docker CLI image with Buildx and the local daemon's Unix socket. This
is privileged daemon access: only trusted builds on a local Docker host are
supported. Build Go installers in a separate BuildKit stage without that
socket. Do not install or require host Go or Buildx. Check the builder before
compilation; a verified artifact skips all build tooling. Stage both images
before downtime,
retain previous image IDs, use `.runtime/local-images.yml` and `up --no-build
--pull never`. Preserve user files. On upgrade verify a backup before sync
and stop the Hub for pending data migration. This is not a release flow.
Back up the current stopped-Hub data/config and retain image IDs before
changing the installation; verify the archive before proceeding.
Use the running Pi sidecar's immutable Debian image (which includes GNU tar)
as a network-disabled backup reader with
a read-only service-root mount. It may read container-owned private files
without changing their ownership/mode; stream the archive to the host user's
private backup directory. Never omit unreadable data or make it world-readable
to pass the backup gate. Build/dependency exclusions (including the root
`.pnpm-store`) are scoped to known source directories, never similarly named
descendants of `server/data`.
A failed archive restarts the old Hub and must not reach source sync or deployment.
Set `HUB_LOCAL_BACKUP_TEST_IMAGE` to an existing Pi image for the Docker
backup regression. Verify both container images and health and the published
loopback `/health` version. Do not manage SSH, DNS, TLS or reverse proxies.

Each instance has its own Docker Compose project identity:

| Instance | Directory | Container | Image tag | Host port | Public host |
| --- | --- | --- | --- | --- | --- |
| production | `<prod-dir>` | `<prod-container>` | release tag | `127.0.0.1:<port-prod>` | `<prod-domain>` |
| preview | `<preview-dir>` | `<preview-container>` | preview version or release tag | `127.0.0.1:<port-preview>` | `<preview-domain>` |

Rules:

- Do not use the same container name for production and preview.
- Do not bind either instance to `0.0.0.0`.
- Do not share writable `server/data` between production and preview.
- Do not let preview write to the production SQLite database.
- Service code and checked-in deployment templates are git-managed. Create or
  update `<preview-dir>` with `git clone` / `git fetch --tags` /
  `git checkout <preview-commit-or-release-tag>`, not by copying files from
  `<prod-dir>`.
  Runtime `.env` remains instance-owned and must be applied separately.
- Initialize Preview with independent credentials and `server/data`. Do not
  seed it by copying a live production database or production credentials.
- `.runtime/hardware-control/` is the single hardware runtime directory. Its
  `config.json` carries the optional Hardware Monitor topology under
  `monitor` and the optional fixed host-controller origins under `control`;
  each section is enabled by its own presence, so one directory can never
  disagree with the other about which hosts exist. Token files live in
  `tokens/monitor/` and `tokens/control/`, mode `0600`, one per target and
  capability. The directory is instance-owned like `.env`, git-ignored, never
  baked into the image, and never copied wholesale from one instance to
  another; a host-controller token is shared only when two instances are both
  allowed to control that host, because a host controller authenticates with a
  single token. Compose mounts it read-only at `/run/hardware-control`; the
  contract, template, and setup steps are owned by
  `docs/spec/24-hardware-monitor.md` and `deploy/hardware-control/README.md`.
  Preview refresh never changes `.runtime`.
- Preview and production own their respective application data. Do not purge
  either database as part of Preview setup, refresh or rollback. The only
  automatic imports are listed in [Flow A](#flow-a-preview-candidate-default-for-publishing-ai-preview).
- Verify Preview against its own credentials and endpoints. Check that its
  key inventory stays unchanged and its local health, model and service API
  responses reflect the intended config, without logging secrets.
- Ordinary Preview deployments use an exact pushed commit and a prerelease
  version formatted as `<candidate-version>-preview.<UTC-YYYYMMDD>.<random-hex>`.
  Set only the top-level `app-metadata.json` version, do not add a formal
  changelog entry, and do not create a Git tag. Tag the image
  `ai-proxy-hub:v<preview-version>`.
- Use immutable release tags only when the user explicitly requests a formal
  release or final tagged-release validation.
- Avoid relying on `latest` for a release candidate after this spec is
  implemented.

### Fleet and the Retired Hosted Overlay

Fleet connects to Pi on registered devices via `hub-fleet-gateway`, as specified in
[spec 61](../docs/spec/61-hub-device-gateway.md). Current deployments do not
provision an Agent container, Docker network or volume per API key. The
instance-local `.agent-workspaces/` directory held the old Compose overlay,
runtime bindings and supervisor state. It is not a current runtime dependency
or the storage location for Fleet workspaces or device-side session files.

The production upgrade procedure below removes only the legacy overlay entry
from the candidate configuration and retains the original installation for
rollback. The local installer does not remove legacy containers, volumes,
networks or cron entries. Treat any remaining resources as a separate migration
or cleanup operation, not as a Fleet readiness signal.

### Pi Agent Sidecar Contract

The shared Pi sidecar is separate from Fleet device runtimes. Production and
Preview have their own Hub and sidecar containers:

| Instance | Hub container | Pi container |
| --- | --- | --- |
| production | `<prod-container>` | `<prod-pi-container>` |
| preview | `<preview-container>` | `<preview-pi-container>` |

The checked-in service name is `pi-agent`; `PI_AGENT_CONTAINER_NAME` gives each
deployed instance its explicit container identity. Production and Preview must
never use the same container name or internal bearer token. Both may use the
same operator-owned SearXNG endpoint.

Agent mode is a required capability, not a separately toggled feature. The Hub
derives availability from the bridge's static configuration, health response,
policy registration, SDK probe, and an eligible provider/model route. When the
capability is healthy and a model is eligible, fresh conversations start in
Agent mode by default; otherwise the capability and preflight fail closed.

The Pi image must make its deployed package and runtime configuration readable
by its non-root `node` user even when the source checkout has restrictive file
modes. The image build verifies that the non-root user can read package metadata.

The Pi service:

- is built from the pinned `deploy/pi-agent/` pnpm workspace package and its
  dedicated Dockerfile;
- uses `restart: unless-stopped`;
- runs the bridge directly as PID 1 under a non-root user;
- has no host `ports` entry and is reachable only on the instance's private
  Compose network;
- uses a read-only root filesystem, bounded tmpfs, `no-new-privileges`, and
  dropped Linux capabilities;
- has no writable persistent volume and no repository, host filesystem, Docker
  socket, or Hub `server/data` mount;
- has a lightweight health check that does not call vLLM or SearXNG; and
- may resolve `host.docker.internal` through the host gateway when an approved
  vLLM or SearXNG endpoint is host-local.

The Hub service has no health-gated `depends_on` relationship with Pi. Compose
may start both services together, but a missing, starting, unhealthy, or
restarting Pi container must not block or restart the Hub. The Hub's ordinary
routes remain available, while the required agent capability reports
unavailable and preflight fails.

The bridge owns the in-process Pi SDK and request-scoped AgentSessions. Docker
Compose supervises the bridge container. A failed health check alone does not
restart a container, so a fatal bridge state must exit nonzero; ordinary
vLLM/SearXNG outages remain request/preflight failures rather than restart
loops. When no search backend is configured for the instance —
`PI_SEARCH_PROVIDER` defaults to `searxng` and its
`PI_SEARXNG_BASE_URL` is absent, or the provider is `exa` and `EXA_API_KEY`
is absent — the bridge stays running in an unconfigured mode:
answers `503` on `/health` (so the Hub's readiness check reports the agent
unavailable) and answers `503` on agent routes. Container replacement may discard all Pi runtime memory without losing
conversation state because the browser supplies its portable checkpoint and
uncompacted history tail on each turn.

## Caddy Contract

Caddy owns TLS and public routing.

The target HTTP request-body limit is `100MB` (100,000,000 bytes), including
multipart overhead. This is not a WebSocket frame limit or the upstream
ComfyUI file-size limit (which defaults to 100 MiB). Template updates do not
change live instances: apply a Preview-only migration separately and leave
the production site unchanged unless a production change is authorized.
Reloading the shared Caddy service can close existing WebSocket connections,
including connections on other sites; account for that impact before applying.

Target route shape:

```caddyfile
<prod-domain> {
	encode gzip zstd
	request_body {
		max_size 100MB
	}
	reverse_proxy 127.0.0.1:<port-prod> {
		flush_interval -1
		transport http {
			read_timeout 600s
			write_timeout 600s
		}
	}
}

<preview-domain> {
	encode gzip zstd
	request_body {
		max_size 100MB
	}
	reverse_proxy 127.0.0.1:<port-preview> {
		flush_interval -1
		transport http {
			read_timeout 600s
			write_timeout 600s
		}
	}
}
```

Headers should be centralized in the Caddy snippet used by both instances:

- `Host`
- `X-Real-IP`
- `X-Forwarded-For`
- `X-Forwarded-Proto`
- `X-Forwarded-Host`

Clear the upstream `Connection` header only on ordinary HTTP requests. A
WebSocket handshake is a `GET` with a case-insensitive `websocket` Upgrade
value and an `upgrade` token in the comma-separated Connection header. Route
those requests through a separate reverse proxy that sets `Connection Upgrade`
and `Upgrade websocket`; preserve the remaining auth and handshake headers.
The Hub remains responsible for authentication and handshake validation.
Both routes use the same upstream, forwarding headers, and transport timeouts.
See `deploy/caddy/Caddyfile.example` for the maintained matcher implementation.

If the deployment is behind Cloudflare, the Caddy snippet must map
`CF-Connecting-IP` to the upstream real-IP headers. Otherwise, use Caddy's
remote client IP. This choice belongs in the shared Caddy snippet, not in
per-release deployment steps.

Do not add an extra Caddy auth layer. Preview is public at the hostname level
and uses the same application API-key/admin-session auth boundaries as
production.

## Environment Contract

Each instance has a separate `.env`. `.env` is runtime config, not a git-managed
artifact, but it still needs a controlled migration step when an instance is
created or deployed.

Production `.env`:

- Contains production-only bootstrap and sidecar secrets. Provider credentials
  and provider settings live in Admin-managed application data, not `.env`.
- Uses a production-only `PI_AGENT_INTERNAL_TOKEN` and
  `PI_AGENT_CONTAINER_NAME=<prod-pi-container>` for the required Pi capability.

Preview `.env`:

- Contains preview-specific `SESSION_SECRET`.
- Uses instance-local provider credentials, endpoints and application data.
  Catalog imports follow [Flow A](#flow-a-preview-candidate-default-for-publishing-ai-preview).
- Uses a Preview-only `PI_AGENT_INTERNAL_TOKEN` and
  `PI_AGENT_CONTAINER_NAME=<preview-pi-container>` for the required Pi
  capability. Copying the production `.env` must replace these values before
  Preview starts.

Pi's Hub/bridge environment-variable semantics are owned by
`docs/spec/01-runtime-auth-storage.md`. The Hub uses the fixed private
`http://pi-agent:4317` address for the sidecar. The bridge uses the Compose
service name `ai-proxy-hub` to reach the Hub provider relay. Secrets must be
generated before the capability is started. Deployment must not generate
transient secrets on every container start.

## Data Migration Script Contract

Data migration format and validation rules are owned by
`docs/spec/02-storage-db-schema.md`. This deployment spec only defines when the
deployment scenarios invoke `deploy/scripts/migrate-data.sh`.

`.env` migration rules:

- Preview `.env` may be generated from production `.env`, but it must be
  reviewed before preview starts.
- Preserve bootstrap secrets and optional topology paths. Provider endpoints,
  credentials, model catalogs, and runtime tuning are persisted in Admin-
  managed application data or use code defaults; they are not `.env` values.
- Change instance-specific values: localhost port, public domain / callback
  host values if present, container or compose identity if represented in env,
  data directory/path values if present, and `SESSION_SECRET`.
- Each instance keeps its own `.runtime/hardware-control/`; migrating or
  regenerating `.env` must not rewrite it. Compose mounts it at
  `/run/hardware-control`; no `.env` override is needed.
- Preview requires independently initialized `server/data`; never point it at
  production data or implicitly inherit production credentials.
- Production deployment must copy the existing production `.env` into the
  independent candidate and change only release-derived values such as
  `IMAGE_TAG`. Never copy preview secrets or preview instance identity into
  production.

Preview uses real provider credentials. Treat preview as a public candidate
version that authorized users can keep using before, during, and after the
same release tag is deployed to production.

## Release Flow Contract

This section nails down the release flows for the two public instances.
Every publish must follow the selected flow and pass its applicable gate
reviews. An explicit deployment request preauthorizes deployment to the
requested instance(s). Preview picks and reports its Git-derived version
without manual confirmation. For production, present the exact proposed
stable version and wait for confirmation before the first release action.
The mechanical steps stay with the Deployment Scenarios and the script contracts
in this spec.

Flow selection is made from the user's request, and the flow must never be
upgraded without an explicit user ask. An ambiguous request is clarified
with the user, not guessed:

| User request | Flow |
| --- | --- |
| Publish or deploy `ai-preview` without formal-release wording (for example "deploy ai-preview", "publish to preview", "merge to main and publish the preview") | A — Preview candidate |
| Explicit formal-release or production wording (for example "cut a release", "formal release", "release vX.Y.Z", "release tag", "promote to production", "ship to ai") | B — Formal release to production |

### Authorization and review gates

Requests such as "deploy preview", "deploy prod", or "deploy prod and preview"
preauthorize the corresponding deployment sequence. A Preview deployment
does not pause for version approval. A production release does: confirm the
exact stable version before preparing or publishing the release. Do not ask
for a second approval unless the user requested it, or scope or safety state
materially changes.

Use these defaults unless the user specifies otherwise:

- Preview-only deployment uses Flow A. Infer the bump from commits since the
  newest stable Git tag: a breaking-change marker or `!` means `major` for
  stable versions >=1 and `minor` while the stable major is 0; `feat` means
  `minor`; all other changes default to `patch`. Ignore Flow A preview-prep
  commits. Report the evidence and exact selected version without blocking
  on confirmation, and honor any requested version or bump.
  The prerelease suffix is
  `-preview.<UTC-YYYYMMDD>.<random-lowercase-hex>`.
- A production deployment uses Flow B. Its final version is the next patch
  above the newest stable Git tag, or the accepted candidate's base version
  when finalizing the same work cycle.
- Flow B recommends validating the immutable tag on Preview. The operator
  may explicitly skip this step before it starts, for example after accepting
  the same work cycle's Preview candidate. Record the skip and any prior
  evidence separately; a prerelease check is not a tagged-release check.
  When both instances are requested, validate Preview first. Never skip a
  failed check or waive production safeguards. Flow A is unchanged.
- Keep the existing data-refresh, backup, migration, instance-isolation, and
  rollback defaults of the selected flow. These normal workflow operations
  are covered by the deployment request.

Authorization covers only the requested deployment and its normal recovery,
not unrelated or future deployments. A feature request alone never
authorizes deployment. Honor user constraints such as "ask before production",
"preview only", or a specific version. Ask when the target or scope is
materially ambiguous, a consequential decision cannot be resolved from these
defaults, or destructive operations outside the selected workflow are needed.

The agent must still produce a complete plan and perform the applicable
reviews internally:

1. Flow A's Gate 1 review checks the exact scope, version, Git operations,
   data operations, backup location, expected image/health version,
   verification gates, and rollback point. The script rechecks the final
   preview pre-state after candidate preparation and aborts on drift.
2. Flow B's Gate 1 review checks the exact scope, version, changelog, Git
   operations, data operations, backup location, expected image/health
   version, verification gates, and rollback point.
3. Flow B's Gate 2 review checks the reversible preparation, current instance
   state, backup/disk preconditions, migration versions, exact next command,
   and rollback readiness immediately before the state-changing step.

Continue without another user prompt when the reviews pass and the actual
state matches the requested scope. Routine version selection, changelog
drafting, and execution details are not scope expansion. For Flow A, merging
through the protected PR is the test gate. Deploy the exact merged commit
without running pre-deployment tests or querying, waiting for, or retrying CI.
Failures in separate runs on `main` do not block Preview. Flow B does not gate
production deployment on automated test-suite results, including Storybook:
record known failures and associated risks in the release review. This does
not waive development-stage testing policies. A failed safety check, failed
required online verification, missing backup, insufficient disk space, or
material scope/state drift is a hard stop in either flow. Report the failure
and ask before proceeding with a changed plan. Never bypass a failed gate.

A release action is: creating a candidate or release version commit,
creating or pushing a Git tag, deploying or recreating either instance, or
purging or refreshing instance `server/data`. Ordinary feature commits to
`main` are not release actions.

1. **Gate 1 — plan review**, before the first release action. Produce the
   complete plan and review it internally. Confirm the exact version for
   production; request any other approval only if the user asked or a
   material decision needs input:
   - the flow (A or B) and the instance(s) it touches
   - the exact version string (candidate or final)
   - the changelog entry text, when any (flow B)
   - the exact Git operations (commit messages, tag name, what is pushed)
   - the data operations (refresh from production or keep, and the backup
     location)
   - the expected image tag and `/health` version after the deploy
   - the verification gates and the rollback or backup point

   Keep any required script approval flags and use their exact reviewed
   values. Do not treat an internal review as production version confirmation.
2. **Flow A pre-state check**, after candidate preparation and
   immediately before the step that changes Preview state. This is automatic,
   not a second user confirmation: re-probe the Preview checkout, dirty state,
   and running image; abort if they drifted from the reviewed plan, then run
   the exact deployment commands.
3. **Flow B Gate 2 — go review**, after all reversible preparation is done and
   its preconditions verified, immediately before stopping production and
   swapping directories. Produce the current pre-state and exact commands
   that follow next. Review them internally by default, or obtain an explicit
   go when the user requested confirmation or a material decision needs input:
   - flow B: the tagged Preview results or the operator's explicit skip,
     the production backup plan and path, the migration `<from-version>` /
     `<to-version>`, and the exact `deploy-release-to-prod.sh` invocation

If a user-facing gate is required, a non-explicit or negative response stops
that flow. A failed internal review or automatic pre-state check also stops
the run. Report where it stopped; do not treat silence as new authorization
or proceed outside the requested scope.

### Flow A (preview candidate, default for publishing ai-preview)

Scripted implementation: the steps below are executed by
`deploy/scripts/deploy-preview.sh` (tests:
`deploy/tests/deploy-scripts.test.sh`). The script prints the plan without a
version prompt and automatically rechecks the final Preview pre-state after
candidate preparation, and supports `--data-refresh keep` and `--rollback
--preview-commit <sha>` to undo a deploy; `--up-to plan` prints a read-only
plan.

#### Preview build and distribution

Only GitHub Actions compiles Preview. The operator runs `deploy-preview.sh`
from a trusted checkout. Public downloads need ORAS 1.3+ and Python 3, not
GitHub credentials. Only automatic dispatch needs an authenticated GitHub CLI;
otherwise dispatch in the Actions UI and specify the run ID. `--branch main`
selects the merged tip without writing Git; use `--candidate-version` to
repeat the exact version from the read-only plan. `--candidate-commit <sha>`
selects an immutable ancestor of `origin/main`; `--candidate-version`, if
supplied here, must match the committed version. For Preview-only version
injection use `--build-version` instead. No release tag or version PR.

After approval, reuse a matching successful `build.yml` workflow dispatch
or start one on `main`. `--artifact-run <id>` pins a specific build and
must never silently trigger another. This is a build, not a CI test gate.
The workflow accepts only a main-history revision, version and Hub target
(`runtime` or `searxng-runtime`). A clean staging tree receives the version
before the web and server build. Publish Linux amd64 Hub and Pi images to
GHCR under the repository owner, labelled with revision and version. Publish
`manifest.json` and six precompressed Engine Daemons (Linux, Darwin and
Windows on amd64 and arm64) as an OCI artifact and retain an Actions copy.
The Actions artifact name carries the immutable OCI digest for anonymous
pulls. Only accept successful main dispatches from the same repository.
The manifest binds the revision, version, platform, target, image digests
and installer checksums.
Never consume a PR artifact. The workflow requires package write permission;
public distribution requires the owner to make each of the three packages
public individually. No deployment credentials or instance files go to Actions.

Before any package, artifact or build cache publication, inspect every final
OCI layer (including files later deleted), image configuration, installer and
manifest. Require `PUBLICATION_DENYLIST` as a newline-separated Actions secret
of private literal domains, IPs, addresses and paths. Scan case-insensitively;
never print match contents. Also reject sensitive files and recognizable
credential formats. Missing policy, unreadable layers or findings stop the
build. No tokens, production domain list or instance settings in Docker args.
The denylist is not proof against unknown or encoded data.

Validate the manifest and fetch images by digest before changing the instance.
Retain versioned local aliases, not a shared mutable Pi `latest`. Transfer
only the verified installer bundle when needed. Keep the existing Git checkout
for Compose, migrations and operational scripts. Run Compose with `--no-build`
and `--pull never` on deployment and rollback. Keep the old images and `.env`
for rollback; restore the recorded version even when the same SHA was stamped
twice. A missing, expired, untrusted or mismatched pinned artifact, pull failure
or missing rollback image stops the operation. Never compile on the host or
fall back to a local build. Production deployment remains separate.

1. After the intended feature commits on `main`, inspect commit subjects and
   bodies since the newest stable release tag. Infer the next SemVer version:
   breaking changes use `major` when the stable major is >=1, but use `minor`
   while the stable major is 0; `feat` uses `minor`; other changes default to
   `patch`. Ignore preview-preparation commits. `--branch main` picks the
   version automatically in both interactive and non-interactive runs, and
   `--up-to plan` reports the proposed version without deploying.
2. Review the plan for scope and safety; no version approval is required.
3. To pin a rollout, use `--candidate-commit <merged-main-sha>` with
   `--build-version <preview-version>`. Change only the top-level `app-metadata.json`
   version in the Actions build context, not in either deployment checkout.
   Record both SHA and image tag. No version commit, push, PR,
   changelog entry or Git tag is needed. Omit `--build-version` for immutable
   release deployments, which retain exact commit-version matching.
4. Re-probe the Preview pre-state automatically. Abort if the checkout, dirty
   state, or running image changed after Gate 1; no second user confirmation
   is requested.
5. Deploy the exact pushed candidate commit to the preview instance
   following [Scenario 1](#scenario-1-existing-production-create-preview):
   `git fetch origin --prune --tags` (deleting stale local tags that would
   clobber a fetched tag first), `git checkout <preview-commit>`, and
   `IMAGE_TAG=v<preview-version>` in the preview `.env`.
   Explicit `--data-refresh auto` imports only `service_config` keys explicitly
   allowed by the [storage policy](../server/src/storage-policy.json). Other
   configuration keys, credentials, endpoints, identity/permissions, sessions,
   histories, Fleet state, operations and local files stay in their original
   instance. Never copy production files, registrations, workspaces, or cursor
   rows. Use production read-only; do not checkpoint or otherwise write to it.
   Preflight both databases against the policy and stop if an unclassified
   table or orphaned Preview Fleet owner is found. The trusted-LAN sentinel
   is an instance-local owner, not a production account to match or import.
   Apply approved catalog changes in one transaction, on the existing Preview
   database. A missing allowlisted source key clears its destination override.
   `--data-refresh keep` (default) skips the imports.

   If a migration is pending, stop only the Preview Hub before taking the
   snapshot. Before a refresh or migration, snapshot Preview SQLite using
   its backup API, run `quick_check`, and save the adjacent instance files
   and data version in `<preview-data-backup-root>/pre-refresh-<UTC-timestamp>`.
   Do not copy loose SQLite WAL/SHM alongside the coherent snapshot. Then run
   `deploy/scripts/migrate-data.sh --data-dir <preview-dir>/server/data`.
   Then start the prebuilt candidate. A deployment with neither imports nor
   pending migrations does not need another database snapshot. If acceptance
   fails, roll back using the recorded old commit, environment and data
   backup; an image-only rollback after a schema change is insufficient.
6. Verify: the preview hub container healthy (the Pi sidecar, when present
   but unconfigured, must be `Up` in its disabled `503` state and never
   `Restarting`); the local `/health` reports the candidate version;
   `deploy/scripts/verify-online-deployment.sh --base-url
   https://<preview-domain>` passes; production version and uptime
   unchanged.
7. Report: candidate commit, image tag, data backup path, verification
   results, and the Pi sidecar state.

With `--data-refresh keep`, a full Preview deployment validates the existing
Preview database and backs it up before applying any pending data migration.
It never copies production data; use it when the rollout does not need a fresh
production dataset. Flow A Light refuses pending data migrations.

#### Flow A Light

Use `--light` for small changes that can retain Preview data. This mode is
an optimization of Flow A, not a weaker publication target:

- Preview's deployed commit must be an ancestor of the exact candidate commit.
  This proves a fast-forward deployment with no Preview-only commit to merge;
  ancestry alone is not test evidence.
- Keep Preview `server/data`, including Fleet state. Light mode requires
  `--data-refresh keep`.
- Classify changes between Preview and candidate. Always replace the Hub,
  which carries the candidate version and web assets. For Hub-only changes,
  build and recreate only `ai-proxy-hub`; leave the shared Pi bridge running.
  Changes to `deploy/pi-agent/`, workspace dependencies or Compose topology
  use the normal full Compose build/start.
- Keep the final Preview pre-state check, Hub and Pi process checks, local
  health/version check, public online authentication/version checks, and
  production version comparison. Rollback remains the same as normal Flow A:
  compare the reported health version literally with the expanded expected
  version before reporting success.

Unknown changed paths select the full Compose scope. `--light` does not skip
candidate immutability, plan review, remote drift detection or online gates.

#### Preview deployment timing logs

Remote shell payload generation must not execute explanatory comment text as
local commands. A successful deployment must not emit spurious command-not-found
errors while constructing its payload.

Every normal Flow A deployment records phase start/end markers and integer
elapsed seconds for Git operations plus the remote checkout, data refresh,
artifact preparation, container start, health checks, and online verification.
Build logs live in Actions. The deployment host never invokes the builder.
Runtime images should only adjust ownership on paths that need runtime
writes, rather than recursively changing ownership of the entire app/dependency
tree. Files read by the unprivileged runtime must explicitly retain readable
permissions when copied into the final image (including `app-metadata.json`).
The container build only bundles the web apps; lint, tests, and
TypeScript checks are expected to have passed in commit/merge CI.
The web bundle stage copies only the server modules directly imported by
browser setup screens; copy the rest of the server after that stage so
backend-only changes can reuse the SPA bundle layer.
The Pi runtime image keeps its application source maps but prunes dependency
documentation, examples, test fixtures, dependency maps, and demo videos from
the production-only dependency tree. Compilation and dependency flattening are
separate stages, so source-only edits do not repeat dependency flattening.
Data refresh markers include source/destination byte counts where available.

The remote transcript is stored under
`<service-root>/ai-proxy-hub-preview-deploy-logs/preview-deploy-<UTC-run-id>.log`.
The directory is mode `0700`, log files are mode `0600`, and only the newest
20 logs are retained. Log output must not include shell tracing or unmasked
runtime credentials; `.env` summaries continue to mask token values. Timing
records use `@timing start` / `@timing end` lines with a stable phase name,
status, UTC timestamp, and elapsed seconds so deploy bottlenecks can be
compared across runs.

Flow A never creates a formal release: no `chore: release` commit, no
changelog entry, no Git tag, no production change.

### Flow B (formal release to production)

Only when the user explicitly requests production deployment or a formal release.

1. Define the release: choose `vX.Y.Z` and the English changelog entry from
   the actual user-visible changes since the previous stable release.
   **Gate 1 — plan review**; the plan must include the exact changelog text
   and disclose known automated test failures and risks. Automated test-suite
   results are not a Flow B deployment gate. Review the plan internally under
   the explicit deployment request; ask only when required by the
   authorization rules above.
2. Open a release PR against protected `main`. The `chore: release vX.Y.Z`
   commit changes only `app-metadata.json` (set `version` to `X.Y.Z` and
   prepend the changelog entry). After merge, verify the reviewed changes,
   create the annotated tag `vX.Y.Z` on the merged release commit, and run
   `pnpm release:changelog`. Require unchanged metadata, including historical
   entries predating the available tags, before pushing the tag.
3. **Recommended, optional:** validate the tagged release on Preview. If
   explicitly skipped, leave Preview untouched and proceed to Gate 2.
   Otherwise deploy `vX.Y.Z` (Scenario 1, `IMAGE_TAG=vX.Y.Z`, data-refresh
   rule as in Flow A) and pass the full Preview checks including `/health`
   reporting `X.Y.Z`. On failure follow Scenario 2; do not deploy production.
4. **Gate 2 — go review**, immediately before stopping production. Review it
   internally under the explicit deployment request; ask only when required
   by the authorization rules above.
5. Deploy production: run `deploy-release-to-prod.sh --service-root
   <service-root> --prod-dir-name ai-proxy-hub --release-tag vX.Y.Z`
   (Scenario 3). The directory name is required, not defaulted. `--from <from-version> --to <to-version>` are optional
   data-compatibility versions and are auto-detected from
   `server/data/DATA_VERSION` and `deploy/migrations/data/VERSION` when
   omitted; never pass app versions here. Preserve production `.runtime` and
   retire the legacy hosted Agent Compose overlay as described in Scenario 3.
   Never deploy production by moving the preview checkout.
6. Verify and report: production smoke gates, preview still healthy, and
   the acceptance record (instance, image, version, production backup
   path, verification results, `TRUSTED_LAN_MODE` state, operator).

When the same work cycle is later formally released, the candidate base
version used by flow A becomes the version flow B finalizes, so the work
steps from "published on preview" to "released" without being
re-prepared.

### Deployment health boundaries

Gate the instance, not its clients. Check production before stopping it and
again after startup. A stopped or unhealthy Hub, unreadable or invalid local
configuration, or a failed required probe is a deployment failure. When the
Hub manages a Tailnet, require working Headscale management and an online
Hub node for this exact instance, not just any peer with a Hub tag. Allow
startup time for the node to rejoin. Trusted LAN requires no Headscale.
Preview and local deployments retain their own ingress identity checks.

Engine and Fleet device presence is diagnostic. Zero connected devices and
external controller timeouts or unavailability do not block deployment or
trigger rollback. A separate verifier process cannot see the live Hub's
in-memory device connections; its observations are not a device census.
Report reachability warnings separately from configuration and protocol
errors. See [hardware verification](../docs/spec/24-hardware-monitor.md#deployment-configuration).
The database, backup, migration, version, public access and rollback gates
remain mandatory. Failed production postchecks require rollback.

## Deployment Scenarios

Preview can validate a release but is not a production staging directory.
The production script never promotes, moves or stops Preview. Production uses
a temporary independent checkout of the immutable release tag.

```mermaid
flowchart TD
    S{Validate tag on Preview?} -->|Recommended| A[Checkout release tag in preview]
    S -->|Explicit skip| T[Record skip in Gate 2]
    A --> B[Build or pull release-tagged image]
    B --> C[Check Preview data and back up before changes]
    C --> D[Migrate if needed and preserve Preview data by default]
    D --> E[Smoke test preview domain]
    E --> F{Preview passed?}
    F -- No --> G[Discard or debug preview only]
    G --> A
    F -- Yes --> T2[Review production Gate 2]
    T --> T2
    T2 --> H[Create independent production candidate checkout]
    H --> I[Copy production env and set release image tag]
    I --> J[Build candidate]
    J --> K[Stop production to freeze writes]
    K --> L[Copy and migrate frozen production data in candidate]
    L --> M[Back up frozen production directory]
    M --> N[Switch production directory and start production]
    N --> O[Smoke test production domain]
    O --> P{Production passed?}
    P -- Yes --> Q[Release complete]
    P -- No --> R[Restore production backup]
```

### Scenario 1: Existing Production, Create Preview

Use this when production exists and a release candidate needs an online preview
environment.

1. Create or update `<preview-dir>` as a git checkout of the exact pushed
   `<preview-commit>`. A formal release-validation run may use
   `<release-tag>` instead:

   ```bash
   test -d <preview-dir> || git clone <repo-url> <preview-dir>
   cd <preview-dir>
   git fetch --tags
   git checkout <preview-commit-or-release-tag>
   ```

2. Use the [Preview artifact pipeline](#preview-build-and-distribution)
   for both Preview candidates and formal release validation.
3. Apply preview compose/env config:
   `<preview-container>`, `<port-preview>`, `<preview-domain>`, and
   independent `server/data`. If preview `.env` is generated from production
   `.env`, apply the `.env` migration rules before preview starts.
4. If needed, initialize Preview with its own credentials and database.
5. Use the [Flow A](#flow-a-preview-candidate-default-for-publishing-ai-preview)
   rules to validate and snapshot the existing Preview data.
6. Run the data migration orchestrator on Preview and apply only allowlisted
   catalog keys if requested; do not replace the database.

7. Start preview:

   ```bash
   cd <preview-dir>
   docker compose up -d --no-build --pull never
   docker compose ps
   docker compose logs --tail 100
   ```

8. Run smoke tests against `https://<preview-domain>`.
9. Keep production running and untouched while preview is being validated.

### Scenario 2: Preview Validation Fails

If preview validation fails:

1. Keep production running.
2. Either leave preview running for debugging or stop it.
3. Purge or recreate only preview data when retrying.
4. Fix the release candidate or config, then create preview again.

No production backup, production stop, or production directory change happens
in this scenario.

### Scenario 3: Deploy Release To Production

Use this after Gate 2 records either successful tagged Preview validation or
an explicit skip. The production backup, migration, rollback and verification
requirements apply in both cases.

This scenario is owned by `deploy/scripts/deploy-release-to-prod.sh`. It must
perform the risky mechanical steps while leaving `<preview-dir>` and
`<preview-container>` untouched.

The script operates on local directories only — it does not shell out over
SSH — so it must run on the deploy host itself (the machine hosting
`<service-root>`), not from a workstation checkout.

```bash
deploy/scripts/deploy-release-to-prod.sh \
  --service-root <service-root> \
  --prod-dir-name ai-proxy-hub \
  --release-tag <release-tag>
# --from/--to optional data-compatibility versions; auto-detected when omitted.
```

`--prod-dir-name` must name the real production checkout. The current
production directory is `ai-proxy-hub`; the script's legacy default
`ai-proxy-hub-prod` no longer exists on the deploy host, and an incorrect
value fails immediately with `production directory not found` before any
mutation.

1. Clone `<release-tag>` from the production checkout's origin into a temporary
   candidate under `<service-root>`. `--repo-url` may supply an explicit source.
2. Copy the current production `.env` into the candidate, change
   `IMAGE_TAG=<release-tag>`, and remove only the explicitly retired provider
   overrides listed in `deploy/scripts/deploy-release-to-prod.sh`. Preserve
   production identity, networking, secrets, and runtime settings.
3. If production has an existing `.runtime/` directory (Hardware Monitor
   topology plus per-target tokens), copy it into the candidate unchanged
   (`cp -a`). The candidate never takes runtime configuration from preview.
4. Remove only the retired `.agent-workspaces/compose.json` entry from the
   candidate's `COMPOSE_FILE`. Other Compose files, including the SearXNG
   bundle override, remain in order. Keep the original production checkout
   and its legacy configuration intact for backup and rollback.
5. Build the candidate image while production and preview remain online.
6. Stop only production using its original Compose configuration to freeze
   production writes and stop the retired hosted Agent services.
7. Copy only frozen `<prod-dir>/server/data` into the candidate's independent
   `server/data`.
8. Run the data migration orchestrator against that candidate data copy.
   `deploy-release-to-prod.sh` substitutes the detected
   `<from-version>`/`<to-version>` (production `DATA_VERSION` -> release
   `deploy/migrations/data/VERSION`). When you invoke `migrate-data.sh`
   directly, pass those data-compatibility versions explicitly:

   ```bash
   deploy/scripts/migrate-data.sh \
     --data-dir <production-candidate>/server/data \
     --from <from-version> \
     --to <to-version>
   ```

   Preview data is never copied wholesale. When a release explicitly requires
   promoting an approved service setting, the production deploy may be given
   `--tts-source-data-dir <preview-dir>/server/data`; it reads only the
   `azureSpeechRegion` and `azureSpeechKey` rows from Preview's `hub.db` and
   upserts those two rows into the migrated production candidate. All other
   production rows remain sourced from production. The source DB is opened
   read-only, and missing/incomplete settings fail before the backup/swap.

9. Back up the frozen production directory using the Production Backup Plan.
10. Move the old production directory aside after confirming the backup exists,
   then move the independent candidate into `<prod-dir>`.
11. Start production:

    ```bash
    cd <prod-dir>
    docker compose up -d
    docker compose ps
    docker compose logs --tail 100
    ```

11. Smoke test `https://<prod-domain>`.
12. Confirm preview is still healthy at `https://<preview-domain>`.

Preview smoke tests should include:

- the mandatory cookie-free `curl` machine gate
  `deploy/scripts/verify-online-deployment.sh --base-url https://<preview-domain>`;
- `GET /health`
- authenticated `GET /api/v1/models`
- authenticated catalog configuration endpoints
- authenticated LLM request for each enabled provider type when credentials
  are available
- anonymous `/admin/` redirect plus login-form HTML check from
  [`VERIFICATION.md`](./VERIFICATION.md)
- anonymous `/app/` login-bundle and protected-API checks from
  [`VERIFICATION.md`](./VERIFICATION.md)
- lightweight Pi health plus the manually confirmed real
  Pi branch in Admin preflight; existing native Chat/API routes must still work
  while the Pi service is intentionally stopped once during Preview acceptance

Production smoke tests should be a subset of preview smoke tests and should
avoid destructive admin changes.

The online deployment gate is defined in
[`VERIFICATION.md`](./VERIFICATION.md). A deployment agent must run the
verification script after the container is started and before reporting the
deployment as successful.

### Scenario 4: Restore Production From Backup

Restore is the simple rollback path.

1. Stop production.
2. Delete the current broken `<prod-dir>`, or move it aside if logs/data are
   still needed for diagnosis.
3. Extract the selected backup into `<service-root>`.
4. Start production.
5. Smoke test `https://<prod-domain>`.

Restore command shape:

```bash
cd <prod-dir>
docker compose down

cd <service-root>
mv <prod-dir-name> "<prod-dir-name>.failed-$(date +%Y%m%d-%H%M%S)"
tar -xzpf <backup-dir>/ai-proxy-hub-prod-backup-<timestamp>.tar.gz

cd <prod-dir>
docker compose up -d
docker compose ps
docker compose logs --tail 100
```

Restore rules:

- Caddy normally does not change during restore because production hostname
  continues pointing to `127.0.0.1:<port-prod>`.
- If Caddy was changed for the release, restore the previous Caddyfile before
  or during restore, then run `caddy validate` and reload Caddy.
- Do not copy preview data into production during restore.
- Keep the failed directory until logs and data needed for diagnosis are
  captured.

Additional scenarios to define only if they become necessary:

- First install with no existing production data.
- Caddy-only hostname/port changes.
- Backup pruning.

## Production Backup Plan

Before changing production, create a full backup of the current production
directory.

Target backup command:

```bash
mkdir -p <backup-dir>
tar -czpf \
  "<backup-dir>/ai-proxy-hub-prod-backup-$(date +%Y%m%d-%H%M%S).tar.gz" \
  -C <service-root> <prod-dir-name>
```

Backup rules:

- The backup includes `.env`, `docker-compose.yml`, the optional runtime
  directory `.runtime/hardware-control/` when present, and `server/data`.
- Every fresh archive is verified before it is reported (compressor stream
  check plus a full member listing); a backup that fails verification is
  treated as missing — the archive is deleted and the deployment fails. A
  corrupt rollback archive is worse than none.
- Pi has no persistent conversation volume to back up. Browser Chat history
  remains client-owned.
- The backup filename must include `prod` and a timestamp.
- Store backups outside the production instance directory. By default, store
  them directly under `<service-root>` so `ls <service-root>` shows both
  service directories and recent backups.
- Keep backup files readable only by the deploy user because they include
  secrets.

`deploy-release-to-prod.sh` runs `backup-prod.sh` before switching directories.
See [Backup and Disk Hygiene](#backup-and-disk-hygiene) for archive retention.

`deploy-release-to-prod.sh` also runs a disk-space precheck before touching
production: it requires at least the live `server/data` size plus 4&nbsp;GiB
headroom free on the filesystem hosting `<service-root>`, and aborts with a
clear message otherwise.

## Deploy Host Repository Access

`deploy-release-to-prod.sh` and `promote-preview-to-prod.sh` clone the
release tag directly from the repository origin on the deploy host, so the
deploy account needs a Git pull path with read access. Use public read-only
access or an instance-owned read-only deploy key. After rotation, verify access
(`git ls-remote` against the repository URL) before the next release. A local
`git bundle` copied to the host remains a documented escape hatch, not the
normal flow.

## Backup and Disk Hygiene

Observed 2026-09-04: running backups, previous-production directories, and
preview data-refresh snapshots accumulated on the single 29&nbsp;GiB system
disk until a production deploy failed mid-swap with `No space left on device`.

Retention rules that keep disk usage bounded:

- **Production backups** (`ai-proxy-hub-prod-backup-YYYYMMDD-HHMMSS.tar.gz`):
  at most **5 total** across `<service-root>`, its legacy
  `ai-proxy-hub-prod-backups/` directory, and the selected `<backup-dir>`
  (deduplicated). `--keep N` / `BACKUP_KEEP=N` may lower the count to 1–4,
  never raise it above 5. `backup-prod.sh` publishes the new archive only
  after verifying it, keeps it for the current rollback, and prunes other
  archives by filename timestamp before the production switch. A backup or
  retention error blocks the switch.
- **Previous-production directories** (`<service-root>/<prod-dir-name>.failed-*`,
  for example `ai-proxy-hub.failed-20260903-195051`): each deploy moves the
  previous production aside into one of these (~2&nbsp;GiB of data plus repo).
  Only the most recent one is the rollback point; it is kept until the next
  deploy. `deploy-release-to-prod.sh` prunes older `failed-*` directories
  automatically after every production swap (newest `DEPLOY_FAILED_KEEP`,
  default `1`, kept), so manual cleanup is no longer expected.
- **Preview data snapshots**: at most **5 total** under the Preview backup
  root. Count timestamped `pre-refresh-*` snapshots and the known historical
  `pre-cleanup-*`, `pre-fleet-recovery-*`, and `pre-riko-restore-*` snapshots
  together; preserve the current deployment's verified snapshot if it made
  one, then keep the newest remaining entries by filename timestamp. Prune
  only after successful deployment verification (including on `keep` runs),
  never on a failed deployment. A retention error is reported as a failure
  without undoing an otherwise healthy Preview. Dry-run and rollback do not
  prune. Symlinks, unrelated names, and other backup types are excluded from
  both environments' snapshot rotation.
- The deploy script refuses to run when free space would be insufficient (see
  Production Backup Plan / disk precheck), so clean up before rerunning rather
  than letting the swap fail.

## Config-Only Artifacts To Add

After this draft is approved, add deployment templates under `deploy/`:

```text
deploy/
  SPEC.md
  caddy/
    Caddyfile.example
  env/
    prod.env.example
    preview.env.example
  scripts/
    backup-prod.sh
    deploy-release-to-prod.sh
    migrate-data.sh
    promote-preview-to-prod.sh
    restore-prod.sh
    smoke.sh
```

Script rules:

- Scripts should automate the approved config workflow. They should not encode
  app behavior that belongs in server tests or app specs.
- Scripts may create or edit the real instance `.env` files. They must only
  change values allowed by the `.env` migration rules and should fail if a
  required replacement is missing or ambiguous.
- `deploy-release-to-prod.sh` owns the stateful production operations:
  creating an independent tagged checkout, copying production-owned config
  and runtime (`.runtime/` when present),
  migrating data, creating the production backup, switching directories, and
  starting production. It must not inspect or mutate preview.
- Production deployment inputs should be explicit variables or flags:
  `<service-root>`, `<prod-dir-name>`, `<backup-dir>`, `<release-tag>`, data
  versions, and optional `<repo-url>`.
- The production deployment script must fail before stopping production if the
  immutable release tag cannot be checked out or the production `.env` does not
  contain exactly one `IMAGE_TAG` entry. It must fail before the directory
  switch if the production backup cannot be created.
- `promote-preview-to-prod.sh` remains only as a compatibility wrapper. It
  delegates to the independent production deployment and ignores obsolete
  preview/identity flags; it must never restore the old preview-consuming
  behavior.
- Restore and backup scripts are also useful because they reduce command drift,
  but the independent production deployment is the highest priority to script
  first.

## Codex standalone search runtime

The public API, limits, and generated profiles are owned by
[`docs/spec/29-target-codex-client-web-search.md`](../docs/spec/29-target-codex-client-web-search.md).
The existing private pi-agent sidecar also serves authenticated `POST /search`
with its per-instance internal secret and existing SearXNG configuration. It
has no new host port, credential, volume, or inference loop. Lightweight
`GET /search/health` reports search configuration readiness independently of
Pi SDK/model readiness and performs no backend query. An unconfigured bridge
reports unavailable; process failure does not affect native Hub proxy health.
The existing container `/health` still reports the Pi agent's SDK readiness;
standalone callers/preflight use the separate search readiness endpoint.
