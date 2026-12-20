# Docker Deployment

Two paths: **Local** (for testing on your dev machine) and **Cloud** (for production on a VPS behind a reverse proxy).

- [Local testing](#local-testing) — Docker Desktop, plain HTTP on `127.0.0.1:4002`
- [Cloud deployment](#cloud-deployment) — Linux VPS behind a reverse proxy with TLS
- [Common operations](#common-operations) — updates, logs, backup, troubleshooting

---

## Local testing

Runs the proxy in Docker on your dev machine so you can exercise the full flow (Admin-managed provider setup, admin panel, `/api/v1/messages`) before deploying to a server.

### Optional trusted-LAN mode

For a local or trusted private LAN deployment, you can explicitly skip both the
browser API-key prompt and Admin login:

```dotenv
TRUSTED_LAN_MODE=1
HOST_BIND=127.0.0.1
```

Use `HOST_BIND=0.0.0.0` only when the Docker host is on a trusted LAN and the
port is protected by the host firewall. Trusted-LAN mode gives every reachable
client access to the Admin panel, provider settings, usage data, and configured
upstreams; it is not suitable for a public hostname or internet-facing VPS.
No `credentials.json` or one-time Admin setup is required in this mode. Keep
`TRUSTED_LAN_MODE=0` (or omit it) for normal authenticated deployments.

### Prereqs

- Docker Desktop (Windows/macOS) or Docker Engine + Compose v2 (Linux)
- Node.js on the host (only for generating a session secret — or use `openssl` instead)
- The repo cloned locally

### 1. Clone and enter the repo

```bash
git clone <your-repo-url> ai-proxy-hub
cd ai-proxy-hub
```

### 2. Create `.env`

```bash
cp .env.example .env
```

Generate a session secret and paste it into `.env`:

```bash
# Option A — Node
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# Option B — OpenSSL (works without Node)
openssl rand -hex 32
```

Open `.env` and replace `SESSION_SECRET=change-me` with the output.

### 3. Local HTTP and cookies

Local plain-HTTP testing works without a proxy override. For production,
terminate TLS at the trusted reverse proxy and use HTTPS for Admin access.

### 4. Create the `server/data/` directory

Will hold credentials, API keys, and the request log:

```bash
mkdir -p server/data
```

### 5. Run the one-time interactive setup

This runs a throwaway container that shares the `server/data/` volume and sets the Admin credentials:

```bash
docker compose run --rm -it --entrypoint "" ai-proxy-hub npx tsx src/setup.ts
```

First run will build the image (~2 min). Then set the Admin username and password.
After the proxy starts, connect the optional GitHub Copilot provider from the
Admin dashboard.

The container exits on completion, leaving `server/data/credentials.json` on your host.

> **Windows Git Bash issue:** if `-it` mangles the prompt, use PowerShell or cmd instead.

### 6. Start the proxy

```bash
docker compose up -d --build
```

`-d` = detached (background). `--build` = rebuild the image if anything changed.

### 7. Tail the logs

```bash
docker compose logs -f ai-proxy-hub
```

Expect: `HTTP server on port 4000`. Ctrl+C to stop tailing (the container keeps running).

### 8. Smoke test

Health check:
```bash
curl http://127.0.0.1:4002/health
# {"ok":true,"uptime":...}
```

Open `http://127.0.0.1:4002/admin` in a browser, log in with the admin creds, create an API key, copy it.

End-to-end API test:
```bash
KEY=cpx_your_key_here

curl http://127.0.0.1:4002/api/v1/messages \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"claude-sonnet-4.6","max_tokens":50,"messages":[{"role":"user","content":"say hi in one word"}]}'
```

If you get Claude's reply back, the GitHub Copilot Messages forwarding path is working.

### 9. Stop / reset

```bash
docker compose down           # stop and remove the container (server/data/ preserved)
docker compose down -v        # also nukes anonymous volumes
rm -rf server/data/           # fully reset state — next `up` requires setup again
```

---

## Cloud deployment

For a Linux VPS (Ubuntu/Debian) with a reverse proxy already installed and terminating TLS.

### Prereqs

- VPS with Docker Engine + Compose v2 installed (`docker --version`, `docker compose version`)
- A reverse proxy listening on 80/443
- A TLS cert for your hostname (e.g. `api.your-domain.com`) — via acme.sh, certbot, or similar
- DNS A record for the hostname pointing at the VPS IP (and **not** proxied through Cloudflare — see note at the bottom)

### 1. Clone the repo on the VPS

```bash
sudo mkdir -p /opt/ai-proxy-hub
sudo chown $USER:$USER /opt/ai-proxy-hub
git clone <your-repo-url> /opt/ai-proxy-hub
cd /opt/ai-proxy-hub
```

### 2. Create `.env` with a strong session secret

```bash
cp .env.example .env

SECRET=$(openssl rand -hex 32)
sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$SECRET/" .env
```

The app trusts the first reverse-proxy hop by default. For cloud deployment,
terminate TLS at your trusted reverse proxy and access Admin over HTTPS. No
proxy setting belongs in `.env`.

### 3. Create the `server/data/` directory

```bash
mkdir -p server/data
```

### 4. Run one-time interactive setup

```bash
docker compose run --rm -it --entrypoint "" ai-proxy-hub npx tsx src/setup.ts
```

Set the Admin username and password. Connect GitHub Copilot from the Admin
dashboard if you use that provider.

> If you SSH'd in via tunneling and Ctrl+C misbehaves, run this inside `tmux` or `screen` so you can safely detach if needed.

### 5. Start the proxy

```bash
docker compose up -d --build
docker compose logs --tail 50 ai-proxy-hub
```

Verify locally on the host:

```bash
curl http://127.0.0.1:4002/health
# {"ok":true,"uptime":...}
```

### 6. Configure the reverse proxy

Configure the reverse proxy for your hostname to terminate TLS and forward to
`http://127.0.0.1:4002`. Keep the application upstream bound to localhost.

The proxy configuration should preserve `Host`, `X-Real-IP`,
`X-Forwarded-For`, `X-Forwarded-Proto`, and `X-Forwarded-Host`. For streaming
responses, disable response buffering and use an HTTP/1.1 upstream with read
and send timeouts of at least 600 seconds. Allow request bodies up to 25 MB.

Use your proxy's native configuration validation and reload commands after
updating the virtual host. Caddy users can adapt the example in
[`deploy/SPEC.md`](../deploy/SPEC.md), which documents the supported layout.

### 7. Verify end-to-end

```bash
curl https://api.your-domain.com/health
# {"ok":true,"uptime":...}
```

Open `https://api.your-domain.com/admin` in a browser, log in, create an API key.

### 8. Point Claude Code at the proxy

In `~/.claude/settings.json` on your dev workstation:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.your-domain.com/api",
    "ANTHROPIC_AUTH_TOKEN": "cpx_your_api_key_here"
  }
}
```

Restart Claude Code.

### Cloudflare note

If your DNS goes through Cloudflare, set the record for `api.your-domain.com` to **DNS only** (grey cloud), not Proxied (orange cloud). Cloudflare's Universal SSL only covers one level of subdomain, so two-level names like `api.ai.your-domain.com` would fail the TLS handshake when proxied.

---

## Common operations

### Update the proxy after a code change

```bash
cd /opt/ai-proxy-hub    # or your local path
git pull
docker compose up -d --build
```

`./data` persists across rebuilds — no data loss.

### View logs

```bash
docker compose logs -f ai-proxy-hub         # tail
docker compose logs --tail 200 ai-proxy-hub # last 200 lines
```

### Restart / stop

```bash
docker compose restart ai-proxy-hub
docker compose stop ai-proxy-hub
docker compose down                          # stop + remove container
```

### Rotate GitHub token or admin password

```bash
docker compose run --rm -it --entrypoint "" ai-proxy-hub npx tsx src/setup.ts
docker compose restart ai-proxy-hub
```

### Inspect the request log

```bash
docker compose exec ai-proxy-hub node -e \
  "const { DatabaseSync } = require('node:sqlite'); \
   const db = new DatabaseSync('data/hub.db', { readOnly: true }); \
   console.log(db.prepare('SELECT provider,model,COUNT(*) requests,COALESCE(SUM(input_tokens),0) input_tokens,COALESCE(SUM(output_tokens),0) output_tokens FROM requests WHERE status BETWEEN 200 AND 299 GROUP BY provider,model ORDER BY requests DESC').all())"
```

### Backup

Back up the `./server/data` directory — it's the only stateful thing:

- `credentials.json` — GitHub token + admin password hash (scrypt)
- `hub.db` — API keys, provider switches, sessions, and per-request raw usage facts

The container entrypoint does not make a second full database copy on startup.
Deployment and disaster-recovery backups capture the complete `server/data`
directory.

### Single-container SearXNG bundle (opt-in)

The default image is lean and hub-only; web search uses a separate `pi-agent`
sidecar plus an operator-owned SearXNG. If you want **one Hub container** that also
ships SearXNG, build the `searxng-runtime` image target:

```bash
docker compose -f docker-compose.yml -f docker-compose.searxng-bundle.yml up -d --build
```

What changes:

- `ai-proxy-hub` is built as ONE image (`ai-proxy-hub-searxng`) that runs the
  Hub (port 4000) **and** SearXNG (port 8080) inside the same container.
- The `pi-agent` bridge still runs as a separate sidecar, but now talks to the
  bundled SearXNG at `http://ai-proxy-hub:8080` on the private Compose network
  (this is set by the override, overriding `.env`'s `PI_SEARXNG_BASE_URL`).
- SearXNG is **never published to the host** — only the ordinary Hub port
  `HOST_PORT` is exposed; `:8080` stays on the private network.

Notes:

- This image is ~450 MB (Hub ≈ 266 MB + SearXNG ≈ 255 MB) and adds a second
  runtime plus a small shell supervisor; prefer the separate-sidecar setup for
  production unless you specifically need the single container.
- SearXNG's `server.secret_key` is generated at container start
  (`/etc/searxng/settings.yml` placeholder `__SEARXNG_SECRET__`).
- Hub still runs as uid 1000 and SearXNG as uid 977; volumes, backups, and the
  `/health` check behave exactly like the hub-only image.

### Troubleshooting

| Symptom | Fix |
|---|---|
| `Credentials not found` on container start | Run the one-time setup: `docker compose run --rm -it --entrypoint "" ai-proxy-hub npx tsx src/setup.ts` |
| Admin login redirects to `/admin/login` in a loop over `http://` locally | Check browser cookie/site settings and use the documented local HTTP address; for remote deployments use HTTPS through a trusted reverse proxy. |
| Permission denied writing to `/app/server/data` | `chown -R 1000:1000 server/data/` on the host — the `node` user inside the container is uid 1000 |
| Container crashes with `SESSION_SECRET` warning | `.env` missing or still has `change-me` — regenerate and retry |
| 502 from the reverse proxy | `docker compose ps` — container up? `docker compose logs ai-proxy-hub` — any crashes? |
| TLS handshake fails from the public internet but works locally | DNS pointed at Cloudflare-proxied IP. Toggle the record to DNS-only (grey cloud) — see Cloudflare note above. |
