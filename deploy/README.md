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

## Fast local verification

For the private Matrix instance, use the current worktree directly without a
release or preview candidate:

```bash
bash deploy/scripts/deploy-matrix-local.sh
```

This is intentionally a separate fast path. It skips all release/preview
approval gates, version/tag work, data refresh, and candidate checkout. It
preserves Matrix's `.env`, `server/data`, `.runtime`, and
`docker-compose.matrix.yml`, then follows the preview-style build/recreate
flow with the Matrix Compose override and waits for both containers to become
healthy. This fast path does not refresh Fleet data or manage legacy hosted
Agent runtimes. See the [Matrix deployment contract](./SPEC.md#private-matrix-verification)
for edge checks, the scope of `--skip-health`, and legacy rollback considerations.

The old provider-specific TLS and reverse-proxy deployment files have been
removed because they described a retired deployment path and referenced domains
that are no longer part of the current service contract.
