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

## Build once on Actions

1. In the repository's Actions secrets, set `PUBLICATION_DENYLIST` to one
   case-insensitive literal per line (private domain suffixes, server IPs,
   developer emails, home paths and retired project identities). Never put
   the list in source control. No personal access token is needed.
2. Run **Actions → Build Preview** on `main`. Use the full merged SHA, the
   exact approved version (for Matrix, the `app-metadata.json` version at
   that SHA) and `searxng-runtime` for the bundled Hub. Only a successful
   publication scan permits the workflow to upload anything to GHCR.
3. For anonymous distribution the package owner must explicitly set all
   three GHCR packages (`rinca-hub`, `rinca-pi-agent`, `rinca-bundle`) to
   public after reviewing the release. Anyone can then download them.
   Copy the Actions **run ID**, not a job ID. Use ORAS 1.3+ on the operator
   machine. A public run ID requires neither `gh auth login` nor a PAT.
4. For Preview, use `deploy-preview.sh --candidate-commit SHA --build-version VERSION
   --artifact-run RUN_ID` with the actual domains and the existing approval
   gate. See the [distribution contract](./SPEC.md#preview-build-and-distribution).
   Nothing is built on the deployment host, including during rollback.

## Private Matrix verification

From a clean checkout of the exact build revision, with `MATRIX_BASE_URL`
set privately to the instance HTTPS origin:

```bash
bash deploy/scripts/deploy-matrix-local.sh --artifact-run RUN_ID
```

The script checks the build receipt, downloads the OCI manifest and installers,
pulls Hub and Pi by digest, verifies a stopped-Hub backup, syncs deployment
files, migrates if needed and starts Compose without pulling or building.
It keeps the image references in `.runtime/matrix-images.yml` (include that
file after `docker-compose.matrix.yml` for subsequent Compose operations).
The instance's `.env`, certificates, owner state and overrides stay private.
`--local-images TAG` is a separate, explicit development path for existing
`rinca-matrix-{hub,pi}:TAG` Linux amd64 images labelled with the HEAD revision;
it cannot validate the Actions/GHCR path. There is no automatic fallback.
See the [Matrix deployment contract](./SPEC.md#private-matrix-verification).

The old provider-specific TLS and reverse-proxy deployment files have been
removed because they described a retired deployment path and referenced domains
that are no longer part of the current service contract.
