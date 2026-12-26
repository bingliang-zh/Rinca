# Deploying ai-proxy-hub

The current deployment target uses Caddy as the public reverse proxy.

Read [`SPEC.md`](./SPEC.md) first. It owns the deployment design, including the
production/preview instance split, backup plan, rollback flow, and deploy
helper scripts. Production deploys from an immutable release tag through a
temporary candidate checkout; preview remains an independent, long-lived
instance and must not be stopped or consumed by production deployment.

After each online deployment, follow [`VERIFICATION.md`](./VERIFICATION.md).
It includes the cookie-free `curl` checks for the anonymous `/admin` and `/app`
login boundaries that must pass before the deployment is accepted; no browser
session is needed.

## Public deployments

Use the same script for both targets. Preview is the default. For production,
confirm the stable version, inspect the plan, then remove `--dry-run` after
reviewing [the release gates](SPEC.md#release-flow-contract).

```bash
bash deploy/scripts/deploy-preview.sh --branch main --preview-domain <preview-domain> --prod-domain <prod-domain>
DEPLOY_ENV=prod bash deploy/scripts/deploy-preview.sh --candidate-version 0.19.0 --prod-domain <prod-domain> --dry-run
```

Production uses its own configuration, data, backup and rollback point. An
old installation that lacks the managed ingress needs migration first.

## Build once on Actions

1. In the repository's Actions secrets, set `PUBLICATION_DENYLIST` to one
   case-insensitive literal per line (private domain suffixes, server IPs,
   developer emails, home paths and retired project identities). Never put
   the list in source control. No personal access token is needed.
2. Run **Actions → Build Preview** on `main`. Use the full merged SHA, the
   exact build version (for local auto-selection, the revision-derived
   version described below) and `searxng-runtime` for the bundled Hub. Only a successful
   publication scan permits the workflow to upload anything to GHCR.
3. For anonymous distribution the package owner must explicitly set all
   three GHCR packages (`rinca-hub`, `rinca-pi-agent`, `rinca-bundle`) to
   public after reviewing the release. Anyone can then download them.
   Copy the Actions **run ID**, not a job ID. Use ORAS 1.3+ on the operator
   machine. A public run ID requires neither `gh auth login` nor a PAT.
4. For Preview, use `deploy-preview.sh --branch main` with the actual domains
   to infer a version and dispatch or reuse a build without a version prompt.
   To deploy a specific published build, pin `--candidate-commit SHA`,
   `--build-version VERSION` and `--artifact-run RUN_ID` instead. Use
   `--data-refresh keep` (default) to preserve Preview data, or explicitly
   opt into `--data-refresh auto` for allowlisted imports. Nothing is built on the
   deployment host, including during rollback. Production stable versions
   still require confirmation. See the [distribution contract](./SPEC.md#preview-build-and-distribution).

## Application and Tailnet maintenance

Normal upgrades keep the existing Hub ingress identity and do not restart
Headscale. On Preview use `deploy-preview.sh` as above. It verifies the same
online ingress ID, machine identity and IP before and after replacement. If
an identity is missing or the control plane is offline, restore it first;
never use re-enrollment or an implicit network reset to repair an upgrade.
Existing peer-to-peer sessions do not need the Hub to forward traffic. Hub
WebSockets can disconnect and reconnect during the application restart.

For an existing installation **owned by the private Docker-host installer**:

```bash
bash deploy/scripts/deploy.sh --name rinca-local --plan
bash deploy/scripts/deploy.sh --name rinca-local --recreate --plan
bash deploy/scripts/deploy.sh --name rinca-demo --rotate-node --plan
bash deploy/scripts/deploy.sh --name rinca-demo --clean-install --plan
```

- `--recreate` uses the installed images and replaces only Hub and Pi.
- `--rotate-node` is a maintenance operation, not a routine upgrade. It keeps
  the Hub instance ID, stops the Hub, replaces its embedded ingress, checks
  the replacement and only then retires the pinned previous node. This can
  briefly interrupt Hub requests. Before rotating, ensure Engine and Fleet
  clients have the new `dial_peer` enrollment metadata. Older clients and
  explicit IP overrides cannot automatically follow a changed IP. Do not
  rotate if those clients cannot be migrated.
- `--clean-install` archives existing data and resets the instance, including
  its own managed Headscale store, sessions and Pi workspace. It retains the
  fixed domain configuration and existing admin login. Devices must enroll
  again. Both maintenance operations require `--confirm-instance NAME` in
  place of `--plan`, and reject external Headscale or custom mounts. Managed
  reset targets the standard `headscale/data/db.sqlite` layout with one local
  Headscale user. Its new management key must be renewed before 90 days.
- Backups are private. For an online control plane restore `headscale.sqlite`
  alongside `service.tar.gz` as `headscale/data/db.sqlite` with Headscale
  stopped and no stale WAL/SHM. A reset backs up the stopped control plane
  inside the archive. Never restore a retired node over a live replacement.
- Local flags do not adopt or bypass public Preview or production release gates.

## Private local installation

Run from a Git checkout **on the Docker host** with Bash, Python 3.9+, Docker
Compose v2, curl, shasum, tar, gzip and ORAS (published builds only).
There is no host Go or Buildx installation. For trusted local builds the
installer runs a pinned Docker CLI + Buildx image with `--rm`, read-only
source and the local Docker Unix socket (full daemon access). Docker Engine
must support BuildKit. Go runs inside the build stage, without the socket.
The build images and Docker cache may remain for reuse; no builder service
is installed. Published builds skip these tools entirely.

```bash
# First install, only on an access-controlled LAN: disables authentication!
bash deploy/scripts/deploy.sh --auth-mode off
# Upgrade the same instance to latest origin/main
bash deploy/scripts/deploy.sh
# Matrix: plan an in-place upgrade of the existing named instance
bash deploy/scripts/deploy.sh --name rinca-local --instance-dir "$HOME/Services/rinca-local" --plan
```

`--name` defaults to `rinca` and controls the Compose project and container
names. The default directory is `$HOME/.rinca`, or `$HOME/Services/<name>` for
named instances; `--instance-dir` lets you choose independently. Legacy
`deploy-local.sh` commands retain their defaults. `--plan` does not access
Docker or modify the instance; it is not a health or ownership check.
`deploy.sh` and `deploy-local.sh` remain private local installers. Use the
shared public deployment command above for Preview or production.
For `--auth-mode on`, provision managed
[Headscale](headscale/README.md) and its five `.env` settings first. Use
`--commit SHA` to pin a revision or `--artifact-run ID` to pin a verified
Build Preview run and keep its published version. Otherwise the installer uses
`<base>-preview.<YYYYMMDD>.<sha8>` (e.g. `0.19.0-preview.20261224.a538d981`),
using the commit's own calendar date and changing only the temporary archive.
With no run, prefer a matching bundled build on amd64;
otherwise compile both images and installers locally. Older revisions must
support the chosen search backend. No SSH or proxy changes. A proxy needs
its own upstream connection to the Hub (e.g. optional `docker-compose.local.yml`).

`.env` records the explicit `TRUSTED_LAN_MODE` choice. Optional overrides:
`HOST_PORT` (4002), `HOST_BIND` (127.0.0.1; keep loopback reachable),
`PI_SEARCH_PROVIDER` (exa), `EXA_API_KEY` (blank uses hosted Exa MCP; queries
leave the LAN), `PI_SEARXNG_BASE_URL` (optional for bundled SearXNG).
Keep `.runtime` private and persistent. The generated `.runtime/local-images.yml`
comes last in Compose file order. See the [local contract](./SPEC.md#private-local-installation).

The old provider-specific TLS and reverse-proxy deployment files have been
removed because they described a retired deployment path and referenced domains
that are no longer part of the current service contract.
