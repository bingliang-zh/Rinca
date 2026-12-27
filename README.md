# Rinca

A self-hosted AI proxy hub: one authenticated Docker service that fronts
multiple model providers, serves a user web app and an admin panel, and
pairs with per-device Gateways that run [Pi](https://github.com/badlogic/pi-mono)
agents and a native TUI over WebSockets.

> English; 中文版本见 [README.zh-CN.md](README.zh-CN.md)。

## Chat (`/app/chat`)

- **Use it**: open `/app/chat`, pick a model from your authorized catalog,
  and talk — streaming replies included.
- One-tap rendering toggle: **MD** (Markdown, code highlighting, **inline
  Mermaid diagrams**) / **raw** text.
- Images show inline — both attachments you send and images a model
  returns.
- Server-side web search: once SearXNG is wired up, answers can cite live
  web results.

## Fleet multi-device workspace (`/app/fleet`)

Fleet is the hub's core: every Pi session on every machine running a
Gateway lives in one workspace.

- **Use it**: open `/app/fleet` and click a session in your device list to
  open a working split (pane).
- **Flexible layout**: split, drag and resize panes freely, recombining
  the layout like a terminal multiplexer.
- **Endlessly extensible**: no cap on panes or workspaces; every machine
  with a Gateway joins one cluster.
- **One session, many panes**: open the same Pi session in several panes
  at once — TUI on the left, rich text on the right.
- **Chat / TUI modes**: each pane flips between rich rendering and the
  native Pi terminal view of the same session.
- **Rich chat extras**: the rich view renders images and Mermaid graphs;
  the terminal view replays raw ANSI output faithfully.
- **Mobile-first**: everything starts from a phone screen — stacked
  cards, touch gestures for picking models and answering dialogs, usable
  down to 100px wide; desktop expands into multi-pane.
- **Voice input**: the composer has a microphone; speak and send.
- **All your devices, one state**: pane layouts sync transactionally
  through the server — a layout you built on your phone is exactly there
  when you sit down at your desktop, live across browsers.
- **Kanban**: see every session across todo / in-progress / done; drag
  cards between columns and across devices.

## Proxy APIs & supported providers

- **Use it**: create a `cpx_` API key in Admin and point any
  OpenAI-compatible or Anthropic-compatible client at the hub; provider
  credentials stay server-side.

| Provider | How to connect |
| --- | --- |
| GitHub Copilot | GitHub device OAuth in Admin (Claude Opus/Sonnet, GPT, …) |
| ChatGPT / Codex subscription | OpenAI device-code login in Admin; native `/responses` plus a `/chat/completions` bridge — Codex CLI connects directly |
| Azure AI Foundry | Admin connection config (OpenAI-compatible deployments, models validated upstream) |
| DeepSeek | Official API key in Admin |
| Local / self-hosted LLM | Run an OpenAI-compatible server next to your local model (vLLM, llama.cpp server, SGLang, …); add that endpoint in Admin and it becomes a self-host provider with auto-discovered catalogs |

Clients: Claude Code (`ANTHROPIC_BASE_URL`), Codex CLI, OpenCode, any
OpenAI / Anthropic SDK. See the [API reference](docs/API.md).

## Image & speech

- **GPT-Image** — generation and editing (Azure keys stay server-side).
- **Text to speech (TTS)** — Azure OpenAI / Foundry voices, playable in
  the app.
- **Azure AI Speech** — regional engine with SSML and word-level
  timestamps.
- **ComfyUI** — authenticated workspace plus a shared model store.

## Admin panel (`/admin`)

- **Use it**: manage API keys, providers and model catalogs; read daily,
  per-key usage and cost charts; inspect the device Fleet, hardware
  telemetry (GPUs, inference engines) and preflight diagnostics.

## Device Gateways

- **Use it**: one `curl` per machine installs a user service that joins
  its local Pi to the Fleet — live session streams, hardware mode
  control, optional scheduled kanban runs. See
  [fleet Gateway on a device](hub-fleet-gateway/README.md).

## Quick start (local dev)

Requires **Node 22** (`nvm use`) and **pnpm**; on macOS the install hook
also provisions Buf and Go via Homebrew (Protobuf contracts).

```bash
pnpm install
pnpm dev        # isolated debug stack: Hub :4100, Storybook :6006
```

Open `http://127.0.0.1:4100/app/fleet`. Debug data stays in
`.runtime/debug/<hub-port>`; Ctrl+C stops everything. Read
[`AGENTS.md`](AGENTS.md) before contributing — it owns the repo's tooling
and process rules.

## Tests

```bash
pnpm test       # quick gate while editing: lint + compile + fast units
pnpm test:all   # every suite, incl. Docker, Go, browsers, AI review
```

The full command map and prerequisites live in
[`docs/TESTING.md`](docs/TESTING.md).

## Deploy

Single Docker Compose service behind any reverse proxy; the production
topology adds a preview instance and a release-tag deploy flow.

- [Docker deployment](docs/DOCKER.md) — from `.env` to smoke test.
- [Deployment spec](deploy/SPEC.md) — instance contract, release flows
  A/B, backup and rollback.
- [API reference](docs/API.md) — endpoints and client integration.
- [FAQ / troubleshooting](docs/FAQ.md).

## Update an installed Rinca Engine

Run as the installing user **on the Engine host**. Replace `https://hub.example` with the trusted Hub that should supply the build. No `TOKEN`, admin login or re-enrollment is needed.

Linux / macOS:

```bash
curl -fsSL https://hub.example/engine/enroll.sh | bash -s -- --check
curl -fsSL https://hub.example/engine/enroll.sh | bash -s -- --update
```

Windows (PowerShell):

```powershell
$installer = [scriptblock]::Create((Invoke-RestMethod https://hub.example/engine/enroll.ps1))
& $installer --check
& $installer --update
```

`--check` only compares the published artifact digest. `--update` installs the selected Hub's build **if different**, even if older. A running Engine briefly restarts (all paired Hubs reconnect); a stopped Engine stays stopped. Pairings and `~/.rinca/engine/engine-services.json` are preserved. For first install, use the enrollment command from Admin instead. See [Engine updates](docs/spec/61-device-compat.md#operator-triggered-engine-updates).

## License

Rinca is source-available under [PolyForm Noncommercial 1.0.0 with the No
Claude / Anthropic Supplement](LICENSE). Commercial use or use excluded by the
supplement requires separate written permission. See [third-party notices](THIRD_PARTY_NOTICES.md)
for separately licensed components.

## Where to read next

| Topic | Start here |
| --- | --- |
| Architecture | [Mermaid architecture diagram](docs/architecture/project-architecture.md) |
| Feature specs | [docs/spec/00-overview.md](docs/spec/00-overview.md) |
| Working conventions | [AGENTS.md](AGENTS.md) |
| Gateway on a device | [fleet Gateway on a device](hub-fleet-gateway/README.md) |
| Storybook / visual regression | [mock/workspace/README.md](mock/workspace/README.md) |
