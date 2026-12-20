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
    subgraph services["HTTP API and domain services"]
      utility_routes["Health / downloads /<br/>public metadata"]
      model_catalog["Authenticated model catalog<br/>one set of upstream facts<br/>general rows + Codex field adapter<br/>provider-qualified duplicate selectors + source notes"]
      llm_routes["LLM route handlers<br/>/messages, /chat/completions, /responses"]
      resolver["Compatibility resolver<br/>model + key + provider priority<br/>Codex provider/id → exact provider<br/>legacy Luna selector → Azure"]
      forwarder["Provider-resolved forwarder<br/>one selected provider; explicit Azure stays pinned<br/>Hub CORS: strip browser Origin/Referer/Fetch metadata"]
      llm_helpers["SSE / timeout / usage<br/>and request logging"]
      image_routes["Image routes<br/>/api/image/gen + history"]
      speech_routes["Speech route<br/>/api/tts/foundry"]
      tts_catalog["TTS deployment capabilities + Breeze connection<br/>Admin settings in service_config<br/>secret-free /api/tts/config projection"]
      breeze_routes["Breeze native multipart route<br/>bounded PCM + per-key history"]
      azure_speech_routes["Azure AI Speech routes<br/>SSML audio + optional word boundaries"]
      foundry_gateway["Azure OpenAI / Foundry gateway<br/>native images + audio/speech"]
      azure_speech_gateway["Azure AI Speech gateway<br/>regional key + REST / Speech SDK"]
      comfy_jobs["ComfyUI durable jobs<br/>prompt, history, outputs"]
      comfy_agent["ComfyUI agent WebSocket<br/>/api/comfyui/ws<br/>tasks + uploads + progress; HTTP output downloads"]
      comfy_native["ComfyUI native gateway<br/>HTTP + WebSocket /comfyui/*"]
      comfy_ops["ComfyUI Ops<br/>queue monitor, shared model downloads,<br/>plugins, maintenance and ownership"]
      codex_search["Codex standalone search<br/>/api/v1/alpha/search<br/>and provider-scoped form"]
      pi_gateway["Request-scoped Pi search gateway<br/>/api/agent/models, /api/agent/chat<br/>selected native API + optional user system prompt"]
      artifact_preview["Authenticated artifact preview shell<br/>/app/agent/preview/:id<br/>existing owner-authenticated ZIP download<br/>opaque-origin sandbox; no Hub credentials"]
      hw_poller["Hardware Monitor<br/>snapshots from daemon connection"]
      hw_control["Hardware Control API<br/>Admin session + CSRF<br/>device catalog with legacy enum fallback"]
      unified_enroll["Unified device enrollment<br/>mint 24h single-use enrollment tokens (Admin + CSRF; Fleet UI for fleet)<br/>single device token per device, hashes only<br/>optional tailnet admission"]
      compat_headscale["Optional Preview Headscale<br/>private management API; HTTPS client control<br/>server-assigned tags; Hub-generated default-deny policy"]
      fleet_devices["Fleet device management<br/>/connect.sh + Gateway download set<br/>(manifest.json + fleet-gateway.tar.gz + tools)<br/>/connect.ps1 (Windows Fleet setup)<br/>/api/fleet/enroll, devices<br/>/api/fleet/device/* token auth<br/>per-key ownership + device token hashes"]
      fleet_transport["Device transports<br/>standard WebSocket + RFC 9220 HTTP/3<br/>per-device connection registry (fleet and engine daemon)"]
      fleet_browser["Fleet browser transport<br/>one ticket-authenticated WebSocket per Fleet tab<br/>owner-scoped topics + bounded terminal streams"]
      workspace_state["Workspace preferences<br/>/api/fleet/workspaces + devices-order<br/>per-key transactional pane tree<br/>shared device order"]
      history_sync["Client history APIs<br/>/api/chat/history + /api/image/history<br/>metadata / blobs / thumbnails"]
      tts_history["/api/tts/history<br/>per-key metadata + explicit audio GET"]
      ops_routes["Usage / stats / preflight"]
      provider_ping["Admin provider Ping<br/>session + CSRF; draft or saved connection<br/>catalog / health / auth only; no generation"]
    end

    subgraph workers["Background workers"]
      comfy_worker["ComfyUI job monitor<br/>fair two-job dispatch window<br/>daily terminal/staging retention"]
      hw_worker["Hardware sampler<br/>15 s interval"]
      inference_worker["Inference sampler<br/>5 s interval; 3 s / 1 MiB reads<br/>one sample per bound enabled endpoint"]
      preflight_worker["Admin preflight worker<br/>WebSocket progress"]
    end

    comfy_staging["Persistent ComfyUI staging<br/>verified shared blobs + owned references<br/>retry-aware 90-day retention"]
    db[("SQLite<br/>server/data/hub.db")]
    inference_cache["Bounded in-memory engine cache<br/>unified snapshots; 15 s freshness"]
    endpoint_registry["Existing self-host registry<br/>endpoint URL + own upstream key"]
    azure_connections["service_config<br/>Azure LLM credentials + ordered model IDs<br/>independent Foundry media credentials<br/>one-time legacy connection copy"]
    hw_config["Read-only runtime mount<br/>/run/hardware-control/config.json<br/>monitor + control sections, 0600 tokens"]
    hw_control_config["Read-only runtime mount<br/>/run/hardware-control<br/>fixed host origins + 0600 tokens"]
  end

  subgraph compose_sidecars["Compose sidecars (private network)"]
    pi_agent["pi-agent sidecar<br/>stateless agent + standalone search,<br/>native Chat / Responses / Messages<br/>backend user + search prompt composition<br/>unprivileged, no host port"]
    searxng_external["SearXNG<br/>optional external service"]
    searxng_bundle["Optional single-container mode<br/>SearXNG bundled inside hub image,<br/>:8080 private, never host-published"]
  end

  subgraph llm_upstreams["LLM upstreams"]
    azure_llm["Azure LLM<br/>independent endpoint + key<br/>native OpenAI routes"]
    copilot["GitHub Copilot<br/>native Anthropic Messages,<br/>OpenAI Chat, OpenAI Responses"]
    vllm["Self-host vLLM<br/>native OpenAI-compatible routes<br/>and optional Anthropic Messages"]
    v41_compat["Legacy Spark2 compatibility sidecar<br/>stable LAN / private tunnel port 8888<br/>1 s telemetry + 60 s peaks"]
    strata["Legacy Rebecca compatibility listener<br/>Strata or TensorFold; 1 s telemetry + 60 s peaks"]
    v41_engine["TensorFold V4.1<br/>native HTTP port 8080"]
    deepseek_api["DeepSeek official API<br/>native Messages, Chat, Responses"]
    codex_responses["OpenAI Codex<br/>native Responses API"]
    codex_bridge["Codex Chat compatibility bridge<br/>Hub-local structural adapter"]
  end
  strata -.->|TensorFold mode| compat_search



  codex_releases["GitHub openai/codex Releases<br/>latest published stable client version"]
  codex_releases -. "bounded version discovery<br/>for Codex model manifest" .-> resolver

  subgraph media_upstreams["Media / workflow upstreams"]
    foundry["Azure OpenAI / Foundry<br/>image generation + edits + TTS"]
    breeze["Rebecca Breeze TTS 2<br/>private native PyTorch streaming API"]
    breeze_tunnel["Preview-only encrypted FRP STCP<br/>Sailor loopback + Docker bridge visitor<br/>Matrix producer → existing Rebecca LAN API"]
    azure_speech["Azure AI Speech<br/>regional native voices + SSML TTS"]
    comfyui["ComfyUI<br/>private workflow service<br/>native UI, queue, outputs, WebSocket"]
    ops_agent["Rebecca ComfyUI Ops agent<br/>bearer-protected /v1/*<br/>shared models + plugins"]
  end

  subgraph monitored_hosts["Monitored hosts / private network"]
    hw_agents["Hardware agent(s)<br/>monitor + control, systemd unit or unprivileged Docker sidecar<br/>/:/host ro bind + HARDWARE_AGENT_ROOTFS<br/>per-host token, Connect-only contract routes"]
    hw_control_agents["Hardware Control agents<br/>separate least-privilege service-control boundary<br/>Rebecca, Spark worker, Spark 2 head<br/>token-authenticated status + fixed mode operations"]
    compat_agent["hub-engine-daemon (Rebecca or Spark)<br/>systemd user service; tailnet :8192 inference only<br/>device token + per-pairing provider API key"]
    compat_engine["Local Strata, Basalt or TensorFold engine"]
    private_targets["vLLM / search endpoints<br/>private host or tunnel targets"]
  end

  hw_control_agents -- "Rebecca Hybrid-only systemd lifecycle" --> breeze

  codex_search -->|"private authenticated POST /search<br/>no SDK or model loop"| pi_agent
  auth --> codex_search
  codex_search --> resolver
  codex_search --> llm_helpers

  %% Edge ingress and web clients.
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
  image_routes --> foundry_gateway
  speech_routes --> foundry_gateway
  azure_speech_routes --> azure_speech_gateway
  api_clients -- "Bearer-authenticated WS" --> comfy_agent
  comfy_agent --> comfy_jobs
  comfy_agent -- "streamed input staging" --> comfy_staging
  comfy_jobs -- "dispatch-time input materialization" --> comfy_staging
  comfy_jobs --> comfy_ops
  comfy_native -- "ownership filters" --> comfy_ops
  app_spa -- "per-key device management" --> fleet_devices
  fleet_devices -- "device records and token hashes" --> db
  device_gateway -- "optional one-time Pi setup" --> pi_provider_setup
  device_pi -- "local transcripts and activity markers" --> pi_kanban
  pi_kanban -- "changed final assistant replies only" --> pi_kanban_glm
  pi_kanban -- "local classification snapshot" --> device_gateway
  pi_provider_setup -- "user API key / GET models" --> model_catalog
  pi_provider_setup -- "user-only local configuration" --> device_pi
  device_gateway -- "enroll and transport discovery" --> fleet_devices
  device_gateway -- "WebSocket or RFC 9220 over HTTP/3" --> fleet_transport
  device_gateway -- "per-session SDK worker + PTY" --> device_pi
  app_spa <-->|"Fleet WebSocket: workspaces, devices, Chat UI and PTY I/O"| fleet_browser
  app_spa -- "HTTP snapshots, session images, prompts and deletion" --> fleet_devices
  fleet_devices -- "session image chunks" --> fleet_transport
  fleet_browser <-->|"Pi subscriptions, interactive requests and live reply completion"| fleet_transport
  workspace_state -- "layout and list invalidations" --> fleet_browser
  fleet_transport -- "device-token authenticated upgrades" --> fleet_devices
  fleet_transport -- "active device connections" --> db
  app_spa -- "owner-authenticated preferences" --> workspace_state
  workspace_state -- "fleet_workspaces, fleet_workspace_clients, fleet_device_order" --> db
  history_sync --> db
  app_spa --> history_cache
  history_cache -- "authoritative metadata reconciliation" --> history_sync
  history_cache -- "explicit Resume/Download audio hydration" --> tts_history
  speech_routes -- "atomic successful-result persistence" --> tts_history
  tts_history --> db
  ops_routes --> db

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

  %% Hardware collection and its isolated read-only boundary.
  hw_poller -- "authenticated polling via instance-private<br/>FRP visitors (Sailor / Matrix)" --> hw_agents
  hw_poller -- "read-only config/tokens" --> hw_config
  hw_control -- "catalog or legacy enum; no arbitrary commands" --> hw_control_agents
  admin_spa -- "mint and revoke" --> unified_enroll
  unified_enroll -- "authenticated enrollment updates" --> admin_spa
  compat_agent -- "one-time enrollment + locally configured profile" --> unified_enroll
  unified_enroll -- "issue scoped key; verify assigned Tailnet IP" --> compat_headscale
  compat_agent -- "join using a single-use key" --> compat_headscale
  unified_enroll --> db
  unified_enroll --> endpoint_registry
  fleet_devices -- "mint and redeem fleet enrollment tokens" --> unified_enroll
  forwarder -- "authenticated inference over tailnet" --> compat_agent
  inference_worker -- "device-token connection: models and metrics reads" --> compat_agent
  hw_poller -- "device-token connection: snapshots" --> compat_agent
  hw_control -- "device-token connection: control" --> compat_agent
  compat_agent -- "persistent outbound connection" --> fleet_transport
  compat_agent -- "loopback" --> compat_engine
  hw_control -- "read-only origins/tokens" --> hw_control_config
  hw_worker --> hw_poller
  hw_poller -- "telemetry samples,<br/>7-day retention" --> db
  admin_spa -- "Realtime + History<br/>through authenticated Admin APIs" --> hw_poller
  admin_spa -- "Mode switches + operation state<br/>through Admin session + CSRF" --> hw_control
  hw_agents -. "host-local read-only metrics" .-> private_targets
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
[spec 62](../spec/62-hub-fleet-gateway-api-protocol.md). The separate request-scoped
Pi web agent remains outside the device gateway.
