# Project Architecture

The overall project architecture reference. This committed Mermaid source is
the maintained diagram source; do not commit generated diagram images.

The reference is organized as one overview graph plus one detail diagram per
subsystem, each in its own section. Keep every Mermaid block small enough to
render legibly at documentation width; add a new section instead of growing
an existing graph.

Engine-monitoring slots and native device cards are owned by
[`../spec/56-sparkdash-companion.md`](../spec/56-sparkdash-companion.md).
The independent inference sampler reuses self-host HTTP endpoints and hardware
bindings; it does not store engine samples in the physical telemetry history.

## Contents

- [Web surfaces & ingress](#web-surfaces-ingress)
- [LLM provider routing](#llm-provider-routing)
- [Media & workflow](#media-workflow)
- [Pi agent & web search](#pi-agent-web-search)
- [Fleet & device Gateways](#fleet-device-gateways)
- [Hardware monitoring & control](#hardware-monitoring-control)
- [Notation](#notation)
- [Invariants and notes](#invariants-and-notes)
- [Device Gateway migration](#device-gateway-migration)

## Overview

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 40, "rankSpacing": 70, "padding": 12}}}%%
flowchart TB
  browser["Browser user"]
  api_clients["API clients<br/>(OpenAI / Anthropic / SDKs)"]
  admin["Admin operator"]
  gateway["Device Gateways<br/>(per machine, Pi SDK worker)"]

  subgraph edge["Host / reverse proxy"]
    caddy["Caddy<br/>TLS, public hostname"]
  end

  subgraph hub["ai-proxy-hub<br/>Docker Compose, Node.js 22 + Express"]
    web["Web surfaces<br/>/app SPA · /admin SPA"]
    policy["Ingress & policy<br/>keys · sessions · CSRF · capabilities"]
    apis["HTTP APIs & domain services"]
    db[("SQLite<br/>server/data/hub.db")]
  end

  sidecars["Compose sidecars (private)<br/>pi-agent · SearXNG"]
  llms["LLM upstreams<br/>Copilot · Codex · Azure · DeepSeek · self-host"]
  media["Media & workflow upstreams<br/>Foundry · Breeze · Azure Speech · ComfyUI"]
  hosts["Monitored / paired hosts<br/>hardware agents · device-compat"]

  browser --> caddy
  api_clients --> caddy
  admin --> caddy
  caddy --> web
  web --> policy
  policy --> apis
  apis --> llms
  apis --> media
  apis <--> sidecars
  apis <--> hosts
  apis --> db
  gateway <-->|"WebSocket / HTTP/3"| apis

```

## Web surfaces & ingress

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 40, "rankSpacing": 60, "padding": 12}}}%%
flowchart TB
  browser["Browser user"]
  admin["Admin operator"]
  api_clients["API clients<br/>(OpenAI / Anthropic / SDKs)"]
  preflight_cli["Preflight CLI<br/>authenticated HTTP client; no SQLite access"]

  subgraph edge["Deployment boundary: host / reverse proxy"]
    caddy["Caddy / reverse proxy<br/>TLS termination, public hostname"]
    host_port["Host loopback binding<br/>127.0.0.1:4002"]
  end

  subgraph hub["ai-proxy-hub (Docker Compose service)"]
    subgraph web_surfaces["Web surfaces"]
      app_spa["/app SPA<br/>user chat, Agent, images, TTS/history, ComfyUI<br/>Fleet Chat + native Pi TUI emulator"]
      admin_spa["/admin SPA<br/>keys, providers, usage, preflight,<br/>hardware (Fleet + endpoint tabs)<br/>and ComfyUI operations"]
      catalog_revalidation["Browser catalog coordinator<br/>invalidation + focus/online<br/>single-flight authorized reload"]
      history_cache["API-key scoped browser history cache<br/>Chat: committed turns + failed attempts + raster images<br/>Image/TTS blobs: IndexedDB"]
      tts_session["TTS browser session<br/>native engine request builders<br/>stale-result guard + PCM/WAV preview"]
      static_web["Static asset serving /<br/>optional Vite dev proxy"]
    end

    subgraph policy["Ingress and policy"]
      auth["Auth<br/>API keys + admin sessions"]
      csrf["CSRF / same-origin<br/>session and capability cookies"]
      capabilities["Provider/key access<br/>independent LLM + Extra switches<br/>ComfyUI child capabilities"]
      ratelimit["Rate limiting<br/>API-key or source-IP buckets"]
      trusted_lan["Trusted-LAN mode<br/>explicit high-risk bypass"]
    end

    services["HTTP API and domain services"]
  end

  browser -->|HTTPS| caddy
  api_clients -->|HTTPS| caddy
  admin -->|HTTPS| caddy
  preflight_cli -->|"Admin session + CSRF<br/>start and poll same job"| caddy
  caddy -- "HTTP on host loopback" --> host_port
  host_port -- "127.0.0.1:4002 to container:4000" --> hub
  browser -- "same-origin /app/* via Hub" --> app_spa
  admin -- "same-origin /admin/* via Hub" --> admin_spa

  app_spa -->|API key| auth
  admin_spa -->|admin session| auth
  app_spa --> tts_session
  tts_session --> history_cache
  admin_spa -- "publish invalidation" --> catalog_revalidation
  catalog_revalidation -- "reload key projection" --> app_spa
  catalog_revalidation -- "reload admin diagnostics" --> admin_spa
  app_spa -- "/api/*" --> services
  admin_spa -- "/admin/api/*" --> services
  static_web --> app_spa
  static_web --> admin_spa

  auth --> csrf
  auth --> capabilities
  policy -. "applies before forwarding" .-> ratelimit
  trusted_lan -. "explicit deployment mode" .-> auth
  trusted_lan -. "internal owner + all capabilities" .-> capabilities
```

### Notes

- Web clients use Hub-owned auth and APIs; they never receive private
  upstream URLs.
- The standalone artifact preview route is outside the App layout; see the
  Pi agent & web search section below.

## LLM provider routing

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 40, "rankSpacing": 60, "padding": 12}}}%%
flowchart TB
  capabilities["Provider/key access<br/>independent LLM + Extra switches"]
  llm_routes["LLM route handlers<br/>/messages, /chat/completions, /responses"]
  model_catalog["Authenticated model catalog<br/>one set of upstream facts<br/>general rows + Codex field adapter<br/>provider-qualified duplicate selectors"]
  resolver["Compatibility resolver<br/>model + key + provider priority<br/>Codex provider/id → exact provider<br/>legacy Luna selector → Azure"]
  forwarder["Provider-resolved forwarder<br/>one selected provider; explicit Azure stays pinned<br/>Hub CORS: strip browser Origin/Referer/Fetch metadata"]
  llm_helpers["SSE / timeout / usage<br/>and request logging"]
  provider_ping["Admin provider Ping<br/>session + CSRF; draft or saved connection<br/>catalog / health / auth only; no generation"]
  endpoint_registry["Existing self-host registry<br/>endpoint URL + own upstream key"]
  azure_connections["service_config<br/>Azure LLM credentials + ordered model IDs"]
  codex_releases["GitHub openai/codex Releases<br/>latest published stable client version"]

  subgraph llm_upstreams["LLM upstreams"]
    azure_llm["Azure LLM<br/>independent endpoint + key<br/>native OpenAI routes"]
    copilot["GitHub Copilot<br/>native Anthropic Messages,<br/>OpenAI Chat, OpenAI Responses"]
    vllm["Self-host vLLM<br/>native OpenAI-compatible routes<br/>and optional Anthropic Messages"]
    deepseek_api["DeepSeek official API<br/>native Messages, Chat, Responses"]
    codex_responses["OpenAI Codex<br/>native Responses API"]
    codex_bridge["Codex Chat compatibility bridge<br/>Hub-local structural adapter"]
  end

  capabilities --> llm_routes
  llm_routes --> resolver
  resolver -- "resolved route" --> forwarder
  forwarder --> llm_helpers
  auth["Auth<br/>API keys + admin sessions"] --> model_catalog

  model_catalog -- "native catalogs" --> copilot
  model_catalog -- "models + deployed OpenAPI" --> vllm
  model_catalog -- "configured IDs → native /models/{id} metadata" --> azure_llm
  model_catalog -- "native /models" --> deepseek_api
  model_catalog -- "native model manifest" --> codex_responses

  forwarder -- "native same-protocol forwarding<br/>when enabled" --> copilot
  forwarder -- "native same-protocol forwarding<br/>self-host Responses role shim" --> vllm
  forwarder -- "native same-protocol forwarding" --> deepseek_api
  forwarder -- "native OpenAI routes; own LLM credentials" --> azure_llm
  forwarder -- "OpenAI Responses" --> codex_responses
  forwarder -- "only for OpenAI Chat" --> codex_bridge
  codex_bridge -- "Chat to Codex Responses,<br/>explicit scoped bridge" --> codex_responses

  azure_connections --> forwarder
  provider_ping --> endpoint_registry
  provider_ping --> azure_connections
  provider_ping -. "authenticated catalog" .-> azure_llm
  codex_releases -. "bounded version discovery<br/>for Codex model manifest" .-> resolver

  %% Upstream chain, top to bottom.
  azure_llm ~~~ copilot
  copilot ~~~ vllm
  vllm ~~~ deepseek_api
  deepseek_api ~~~ codex_bridge
  codex_bridge ~~~ codex_responses
```

### Notes

- **Compatibility routes are URL syntax sugar.** Resolution considers model,
  endpoint, key permissions, and provider priority. After selecting a
  provider, forwarding never re-resolves or falls back to another provider.
- **Protocol rule:** preserve native request/response wire shapes. The Codex
  Chat bridge is the only cross-protocol structural adapter; the self-host
  Responses role shim is a same-protocol upstream compatibility
  normalization, not a general protocol-translation layer.
- Provider-scoped passthrough routes (`/api/{provider}/v1/...`) select the
  provider from the URL first, then authorize model/endpoint and forward to
  that provider only.
- Local/self-hosted LLMs join by running an OpenAI-compatible server (vLLM,
  llama.cpp server, SGLang, …); the endpoint is registered in Admin and its
  catalog is discovered live.

## Media & workflow

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 40, "rankSpacing": 60, "padding": 12}}}%%
flowchart TB
  capabilities["Provider/key access<br/>independent LLM + Extra switches<br/>ComfyUI child capabilities"]
  auth["Auth<br/>API keys + admin sessions"]

  subgraph hub["ai-proxy-hub"]
    tts_catalog["TTS deployment capabilities + Breeze connection<br/>Admin settings in service_config<br/>secret-free /api/tts/config projection"]
    speech_routes["Speech route<br/>/api/tts/foundry"]
    image_routes["Image routes<br/>/api/image/gen + history"]
    azure_speech_routes["Azure AI Speech routes<br/>SSML audio + optional word boundaries"]
    breeze_routes["Breeze native multipart route<br/>bounded PCM + per-key history"]
    foundry_gateway["Azure OpenAI / Foundry gateway<br/>native images + audio/speech"]
    azure_speech_gateway["Azure AI Speech gateway<br/>regional key + REST / Speech SDK"]
    comfy_jobs["ComfyUI durable jobs<br/>prompt, history, outputs"]
    comfy_agent["ComfyUI agent WebSocket<br/>/api/comfyui/ws<br/>tasks + uploads + progress; HTTP output downloads"]
    comfy_native["ComfyUI native gateway<br/>HTTP + WebSocket /comfyui/*"]
    comfy_ops["ComfyUI Ops<br/>queue monitor, shared model downloads,<br/>plugins, maintenance and ownership"]
    comfy_worker["ComfyUI job monitor<br/>fair two-job dispatch window<br/>daily terminal/staging retention"]
    comfy_staging["Persistent ComfyUI staging<br/>verified shared blobs + owned references<br/>retry-aware 90-day retention"]
    tts_history["/api/tts/history<br/>per-key metadata + explicit audio GET"]
  end

  subgraph media_upstreams["Media / workflow upstreams"]
    foundry["Azure OpenAI / Foundry<br/>image generation + edits + TTS"]
    breeze["Rebecca Breeze TTS 2<br/>private native PyTorch streaming API"]
    breeze_tunnel["Preview-only encrypted FRP STCP<br/>Matrix producer → existing Rebecca LAN API"]
    azure_speech["Azure AI Speech<br/>regional native voices + SSML TTS"]
    comfyui["ComfyUI<br/>private workflow service<br/>native UI, queue, outputs, WebSocket"]
    ops_agent["Rebecca ComfyUI Ops agent<br/>bearer-protected /v1/*<br/>shared models + plugins"]
  end

  capabilities -->|"Extra access"| image_routes
  capabilities -->|"Extra access"| speech_routes
  capabilities -->|"Extra access"| azure_speech_routes
  capabilities -->|"Extra access"| breeze_routes
  capabilities -->|"Extra access + child capabilities"| comfy_agent
  capabilities -->|"Extra access + child capabilities"| comfy_native
  auth --> breeze_routes

  admin_spa["/admin SPA"] -- "declare TTS model families" --> tts_catalog
  tts_catalog -- "instruction + voice capabilities" --> tts_browser["TTS browser session"]
  speech_routes -- "validate declared capabilities" --> tts_catalog
  image_routes --> foundry_gateway
  speech_routes --> foundry_gateway
  azure_speech_routes --> azure_speech_gateway
  breeze_routes -->|Matrix: native multipart /v1/audio/speech| breeze
  breeze_routes -. "Preview: configured private origin" .-> breeze_tunnel
  breeze_tunnel -->|native bytes; Matrix-only allowed source| breeze
  breeze_routes --> tts_history

  foundry_gateway -- "native image + audio/speech APIs" --> foundry
  azure_speech_gateway -- "regional SSML API + admin issueToken ping<br/>subscription-key auth" --> azure_speech

  api_clients["API clients"] -- "Bearer-authenticated WS" --> comfy_agent
  comfy_agent --> comfy_jobs
  comfy_agent -- "streamed input staging" --> comfy_staging
  comfy_jobs -- "dispatch-time input materialization" --> comfy_staging
  comfy_jobs --> comfy_ops
  comfy_native -- "ownership filters" --> comfy_ops
  comfy_jobs -- "/prompt, /history, /view" --> comfyui
  comfy_native -- "native HTTP + WebSocket" --> comfyui
  comfy_ops -- "Admin-configured private URL + bearer token<br/>model and plugin operations" --> ops_agent
  ops_agent -- "model volume and plugin maintenance" --> comfyui
  comfy_worker --> comfy_jobs

  %% Media upstreams, top to bottom.
  foundry ~~~ breeze
  breeze ~~~ azure_speech
  azure_speech ~~~ comfyui
```

### Notes

- **Media endpoints stay outside LLM provider resolution.** Azure OpenAI /
  Foundry provides image generation/edit and OpenAI-compatible TTS; Azure AI
  Speech uses a separate regional-key/SSML gateway with an optional Speech
  SDK word-boundary path.
- **ComfyUI Ops is mutation-capable** and owns queue/plugin/model operations.
  Hardware Monitor agents are separate read-only agents; they are never
  treated as ComfyUI Ops agents.

## Pi agent & web search

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 40, "rankSpacing": 60, "padding": 12}}}%%
flowchart TB
  app_spa["/app SPA"]
  codex_search["Codex standalone search<br/>/api/v1/alpha/search<br/>and provider-scoped form"]
  auth["Auth<br/>API keys + admin sessions"]
  pi_gateway["Request-scoped Pi search gateway<br/>/api/agent/models, /api/agent/chat<br/>selected native API + optional user system prompt"]
  resolver["Compatibility resolver"]
  artifact_preview["Authenticated artifact preview shell<br/>/app/agent/preview/:id<br/>opaque-origin sandbox; no Hub credentials"]

  subgraph compose_sidecars["Compose sidecars (private network)"]
    pi_agent["pi-agent sidecar<br/>stateless agent + standalone search,<br/>native Chat / Responses / Messages<br/>backend user + search prompt composition<br/>unprivileged, no host port"]
    searxng_bundle["Optional single-container mode<br/>SearXNG bundled inside hub image,<br/>:8080 private, never host-published"]
  end

  searxng_external["SearXNG<br/>optional external service"]
  private_targets["vLLM / search endpoints<br/>private host or tunnel targets"]
  vllm["Self-host vLLM"]

  auth --> codex_search
  codex_search -->|"private authenticated POST /search<br/>no SDK or model loop"| pi_agent
  codex_search --> resolver
  pi_gateway --> pi_agent
  app_spa --> pi_gateway
  app_spa --> artifact_preview

  pi_agent -- "vLLM inference" --> private_targets
  pi_agent -- "optional web search" --> searxng_external
  pi_agent -. "configured private endpoint" .-> vllm
  pi_agent -. "private Compose route" .-> searxng_bundle
  searxng_bundle -. "alternative, not simultaneous" .-> searxng_external

  %% Sidecars above the endpoint chain, top to bottom.
  pi_agent ~~~ searxng_bundle
  searxng_bundle ~~~ searxng_external
  searxng_external ~~~ private_targets
```

### Notes

- **Pi Agent is a private sidecar.** The browser cannot connect to Pi Agent
  directly: browser -> Hub -> private pi-agent -> vLLM/SearXNG. The default
  Compose service exposes no host port; the SearXNG bundle is an opt-in
  single-container alternative, never host-published.
- The standalone artifact preview opens owner-authenticated ZIP downloads in
  an opaque-origin sandbox with no Hub credentials.
- Ordinary Chat must remain usable when Pi, SearXNG, or the agent model is
  unavailable.

## Fleet & device Gateways

Boundaries and API: [spec 61](../spec/61-hub-device-gateway.md),
[spec 62](../spec/62-hub-gateway-api-protocol.md).

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 40, "rankSpacing": 60, "padding": 12}}}%%
flowchart TB
  app_spa["/app SPA"]

  subgraph hub["ai-proxy-hub"]
    fleet_devices["Fleet device management<br/>/connect.sh + Gateway download set<br/>/connect.ps1 (Windows)<br/>/api/fleet/onboard, devices<br/>per-key ownership + device token hashes"]
    fleet_transport["Fleet transports<br/>standard WebSocket + RFC 9220 HTTP/3<br/>per-device connection registry"]
    fleet_browser["Fleet browser transport<br/>one ticket-authenticated WebSocket per tab<br/>owner-scoped topics + bounded terminal streams"]
    workspace_state["Workspace preferences<br/>/api/fleet/workspaces + devices-order<br/>per-key transactional pane tree"]
    db[("SQLite hub.db")]
  end

  subgraph device["One user machine"]
    device_gateway["Device Gateway<br/>device-token WebSocket / HTTP/3<br/>user service or logon task<br/>Pi SDK worker + component adapter"]
    device_pi["User-installed Pi SDK<br/>AgentSessionRuntime + InteractiveMode"]
    pi_kanban["Optional Pi Kanban agent<br/>device-local 5-minute job"]
    pi_kanban_glm["Configured GLM model"]
    pi_provider_setup["Node Pi provider setup<br/>optional; separate from device credentials"]
  end

  app_spa <-->|"Fleet WebSocket: workspaces, devices, Chat UI, PTY I/O"| fleet_browser
  app_spa -- "HTTP snapshots, session images, deletion" --> fleet_devices
  app_spa -- "owner-authenticated preferences" --> workspace_state
  fleet_browser <-->|"Pi subscriptions, interactive requests, live replies"| fleet_transport
  fleet_devices -- "session image chunks" --> fleet_transport
  fleet_transport -- "device-token authenticated upgrades" --> fleet_devices
  workspace_state -- "layout and list invalidations" --> fleet_browser
  workspace_state -- "fleet_workspaces, fleet_workspace_clients, fleet_device_order" --> db
  fleet_devices -- "device records and token hashes" --> db
  fleet_transport -- "active device connections" --> db

  device_gateway -- "onboard and transport discovery" --> fleet_devices
  device_gateway -- "WebSocket or RFC 9220 over HTTP/3" --> fleet_transport
  device_gateway -- "per-session SDK worker + PTY" --> device_pi
  device_gateway -- "optional one-time Pi setup" --> pi_provider_setup
  pi_provider_setup -- "user-only local configuration" --> device_pi
  device_pi -- "local transcripts and activity markers" --> pi_kanban
  pi_kanban -- "changed final assistant replies only" --> pi_kanban_glm
  pi_kanban -- "local classification snapshot" --> device_gateway

  %% Device column, top to bottom.
  device_gateway ~~~ device_pi
  device_pi ~~~ pi_kanban
```

### Notes

- A **pane** is the stable browser workspace identity; a **session** is the
  Hub-owned Pi conversation bound to it. The same session may be open in
  several panes, and layout synchronization is transactional (see the
  workspace-state APIs).
- The Hub never re-resolves sessions onto devices: kanban truth is
  device-local and reaches the board through the Gateway snapshot path.
- HTTP/3 client support remains unimplemented on some platforms; the
  standard WebSocket transport is the fallback.

## Hardware monitoring & control

The feature-level owner spec is [spec 24](../spec/24-hardware-monitor.md);
engine-monitoring slots and native device cards are owned by
[spec 56](../spec/56-sparkdash-companion.md).

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 40, "rankSpacing": 60, "padding": 12}}}%%
flowchart TB
  admin_spa["/admin SPA"]

  subgraph hub["ai-proxy-hub"]
    hw_poller["Hardware Monitor poller<br/>parallel read-only snapshots"]
    hw_worker["Hardware sampler<br/>15 s interval"]
    inference_worker["Inference sampler<br/>5 s interval; one sample per<br/>bound enabled endpoint"]
    inference_cache["Bounded in-memory engine cache<br/>unified snapshots; 15 s freshness"]
    hw_control["Hardware Control API<br/>Admin session + CSRF<br/>device catalog with legacy enum fallback"]
    compat_onboard["Hub-owned device onboarding<br/>Admin + CSRF; single-use install<br/>+ scoped registration tokens"]
    compat_headscale["Optional Preview Headscale<br/>private management API"]
    endpoint_registry["Existing self-host registry<br/>endpoint URL + own upstream key"]
    forwarder["Provider-resolved forwarder"]
    db[("SQLite hub.db")]
    hw_config["Read-only runtime mount<br/>/run/hardware-control/config.json<br/>monitor + control, 0600 tokens"]
  end

  subgraph hosts["Monitored hosts / private network"]
    hw_agents["Hardware agent(s)<br/>monitor + control; systemd or Docker sidecar<br/>/:/host ro bind, per-host token<br/>Connect-only contract routes"]
    hw_control_agents["Hardware Control agents<br/>separate least-privilege boundary<br/>token-authenticated status + fixed modes"]
    compat_agent["device-compat (Rebecca or Spark)<br/>systemd user service; tailnet :8192<br/>separate inference/control/monitor creds"]
    compat_engine["Local Strata, Basalt or<br/>TensorFold engine"]
    strata["Legacy Rebecca compatibility listener<br/>Strata or TensorFold"]
    v41_compat["Legacy Spark2 compatibility sidecar<br/>private port 8888"]
    v41_engine["TensorFold V4.1<br/>native HTTP port 8080"]
  end

  admin_spa -- "Realtime + History<br/>authenticated Admin APIs" --> hw_poller
  admin_spa -- "Mode switches<br/>Admin session + CSRF" --> hw_control
  admin_spa -- "authenticated hardware status" --> inference_cache
  admin_spa -- "mint and revoke" --> compat_onboard
  hw_worker --> hw_poller
  hw_poller -- "authenticated polling via private<br/>FRP visitors (Sailor / Matrix)" --> hw_agents
  hw_poller -- "read-only config/tokens" --> hw_config
  hw_poller -- "telemetry samples, 7-day retention" --> db
  hw_poller -- "authenticated Connect over tailnet" --> compat_agent
  hw_control -- "catalog or legacy enum;<br/>no arbitrary commands" --> hw_control_agents
  hw_control -- "authenticated Connect over tailnet" --> compat_agent
  hw_control -- "read-only origins/tokens" --> hw_control_config2["Read-only runtime mount /run/hardware-control"]
  hw_control_agents -- "Rebecca Hybrid-only<br/>systemd lifecycle" --> breeze["Breeze TTS host"]

  compat_agent -- "one-time enrollment + profile" --> compat_onboard
  compat_onboard -- "authenticated enrollment updates" --> admin_spa
  compat_onboard -- "issue scoped key; verify Tailnet IP" --> compat_headscale
  compat_agent -- "join using a single-use key" --> compat_headscale
  compat_onboard --> db
  compat_onboard --> endpoint_registry
  forwarder -- "authenticated inference over tailnet" --> compat_agent
  forwarder -- "Self-host Responses / Chat<br/>LAN or existing private tunnel" --> v41_compat
  v41_compat -- "Responses stays Responses<br/>loopback upstream" --> v41_engine
  inference_worker -- "authenticated model + metrics reads" --> compat_agent
  inference_worker -- "read-only GET metrics + models" --> strata
  inference_worker -- "read-only unified metrics + models" --> v41_compat
  inference_worker --> inference_cache
  hw_config -- "stable endpoint bindings only" --> inference_worker
  endpoint_registry --> inference_worker
  compat_agent -- "loopback" --> compat_engine

  %% Hosts column, top to bottom.
  hw_agents ~~~ hw_control_agents
  hw_control_agents ~~~ compat_agent
  compat_agent ~~~ compat_engine
```

### Notes

- **Hardware telemetry remains read-only** and independent from ComfyUI/vLLM;
  mode changes use separate token-authenticated agents with fixed operations
  workload attribution. The browser never receives agent URLs or tokens.
- Endpoint views join the live self-host endpoint registry with static
  per-target bindings. The separate inference sampler reads only bound
  enabled engines, using each endpoint's own upstream key. Safe device slots
  share one cluster-wide sample and never enter hardware history or Usage
  accounting.

## Notation

- Solid arrows are runtime request/data paths.
- Dashed arrows are optional, background, or read-only paths.
- The Caddy/reverse-proxy boundary is outside the Hub.
- The default Compose deployment publishes only
  `127.0.0.1:4002 -> hub:4000`.

## Invariants and notes

- **Compatibility routes are URL syntax sugar.** Resolution considers model,
  endpoint, key permissions, and provider priority. After selecting a
  provider, forwarding never re-resolves or falls back to another provider.
- **Protocol rule:** preserve native request/response wire shapes. The Codex
  Chat bridge is the only cross-protocol structural adapter shown here; the
  self-host Responses role shim is a same-protocol upstream compatibility
  normalization, not a general protocol-translation layer.
- **Media endpoints stay outside LLM provider resolution.** Azure OpenAI /
  Foundry provides image generation/edit and OpenAI-compatible TTS, while
  Azure AI Speech uses a separate regional-key/SSML gateway with an optional
  Speech SDK word-boundary path; route families use `/api/tts` and `/api/comfyui`.
- **ComfyUI Ops is mutation-capable** and owns queue/plugin/model operations.
  Hardware Monitor agents are separate read-only agents; they are never
  treated as ComfyUI Ops agents.
- **Hardware telemetry remains read-only** and independent from ComfyUI/vLLM;
  mode changes use separate token-authenticated agents with fixed operations
  workload attribution. The browser never receives agent URLs or tokens.
  Endpoint views join the live self-host endpoint registry with static
  per-target bindings. The separate inference sampler reads only bound enabled
  engines, using each endpoint's own upstream key. Safe device slots share one
  cluster-wide sample and never enter hardware history or Usage accounting.
- **Pi Agent is a private sidecar.** The browser cannot connect to Pi Agent
  directly: browser -> Hub -> private pi-agent -> vLLM/SearXNG. The default
  Compose service exposes no host port; the SearXNG bundle is an opt-in
  single-container alternative, never host-published.
- **Default deployment:** Hub host binding `127.0.0.1:4002 -> container:4000`;
  pi-agent is private Compose network only; the SearXNG bundle is an opt-in
  override; Caddy/TLS is outside this boundary.

## Device Gateway migration

The legacy device installer, tunnel, and harness routes have been removed. The
replacement has WebSocket connectivity over TCP or HTTP/3, Pi session creation, listing, reading,
deletion, change notifications and an ephemeral Pi state probe. The
HTTP/3 client remains unimplemented. Its boundaries and API are in
[spec 61](../spec/61-hub-device-gateway.md) and
[spec 62](../spec/62-hub-gateway-api-protocol.md). The separate request-scoped
Pi web agent remains outside the device gateway.
