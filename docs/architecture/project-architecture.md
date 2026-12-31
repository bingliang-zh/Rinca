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
  gateway <-->|"WebSocket"| apis

```

## Web surfaces & ingress

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 40, "rankSpacing": 60, "padding": 12}}}%%
flowchart TB
  browser["Browser user"]
  admin["Admin operator"]
  api_clients["API clients<br/>(OpenAI / Anthropic / SDKs)"]
  preflight_cli["Preflight CLI<br/>authenticated HTTP client; no SQLite access"]
  subgraph hub["Hub runtime"]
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
      unified_enroll["Unified device enrollment<br/>/engine/enroll.sh + /engine/enroll.ps1 (aliases: /enroll.*)<br/>mint 24h single-use enrollment tokens (Admin + CSRF; Fleet UI for fleet)<br/>hash-only device tokens; Fleet device-surface confirmation<br/>tailnet admission in auth-on only"]
      compat_headscale["Managed Headscale (required in auth-on, absent in LAN-only)<br/>co-located profile-gated Compose service on this Hub's network<br/>private management API; HTTPS client control<br/>server-assigned tags; Hub-generated default-deny policy"]
      fleet_devices["Fleet device management<br/>/fleet/enroll.sh + /fleet/enroll.ps1 (aliases: /connect.*, /fleet-enroll.*)<br/>Gateway manifest + archive, five bundled binaries<br/>/api/fleet/enroll, devices<br/>/api/fleet/device/* token auth<br/>per-key ownership + device token hashes"]
      fleet_transport["Device transports<br/>standard WebSocket over TCP<br/>per-device connection registry (fleet and engine daemon)"]
      fleet_browser["Fleet browser transport<br/>one ticket-authenticated WebSocket per Fleet tab<br/>owner-scoped topics + bounded terminal streams"]
      workspace_state["Workspace preferences<br/>/api/fleet/workspaces + devices-order<br/>per-key transactional pane tree<br/>shared device order"]
      history_sync["Client history APIs<br/>/api/chat/history + /api/image/history<br/>metadata / blobs / thumbnails"]
      tts_history["/api/tts/history<br/>per-key metadata + explicit audio GET"]
      ops_routes["Usage / stats / preflight"]
      usage_worker["Usage worker thread<br/>scoped scatter and in-memory 6h cache"]
      provider_ping["Admin provider Ping<br/>session + CSRF; draft or saved connection<br/>catalog / health / auth only; no generation"]
    end

    subgraph workers["Background workers"]
      comfy_worker["ComfyUI job monitor<br/>fair two-job dispatch window<br/>daily terminal/staging retention"]
      hw_worker["Hardware sampler<br/>15 s interval"]
      inference_worker["Inference sampler<br/>5 s interval; 3 s / 1 MiB reads<br/>one sample per bound enabled endpoint"]
      preflight_worker["Admin preflight worker<br/>Hub probes via HTTP loopback<br/>WebSocket progress"]
    end

    comfy_staging["Persistent ComfyUI staging<br/>verified shared blobs + owned references<br/>retry-aware 90-day retention"]
    db[("SQLite<br/>server/data/hub.db<br/>durable tailnet retirement queue")]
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
    breeze["Breeze TTS 2<br/>Engine /services/{id} or Direct URL<br/>native PyTorch multipart API"]
    azure_speech["Azure AI Speech<br/>regional native voices + SSML TTS"]
    comfyui["ComfyUI<br/>Engine /services/{id} or Direct URL<br/>native UI, queue, outputs, WebSocket"]
    ops_agent["Engine built-in ComfyUI Ops (Go)<br/>pairing-authenticated /ops/{id}/v1/*<br/>shared models + plugins"]
  end

  subgraph monitored_hosts["Monitored hosts / private network"]
    hw_agents["Hardware agent(s)<br/>monitor + control, systemd unit or unprivileged Docker sidecar<br/>/:/host ro bind + HARDWARE_AGENT_ROOTFS<br/>per-host token, Connect-only contract routes"]
    hw_control_agents["Hardware Control agents<br/>separate least-privilege service-control boundary<br/>Rebecca, Spark worker, Spark 2 head<br/>token-authenticated status + fixed mode operations"]
    compat_agent["hub-engine-daemon (Linux, macOS, Windows)<br/>systemd user service, LaunchAgent or Windows per-user Engine tray task<br/>independent of Fleet tray<br/>tailnet or LAN :8192 LLM + media + built-in ComfyUI Ops<br/>device token + per-pairing provider API key"]
    compat_engine["Local LLM endpoints<br/>Strata, Basalt, TensorFold, vLLM, SGLang, llama.cpp or Unknown"]
    host_services["Optional host config.json<br/>service commands + memoryBudget estimates"] --> compat_agent
    compat_agent -->|manual service ID + start or stop| local_services["Host-managed workloads"]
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
  admin -- "public /admin/login" --> admin_login["Server-rendered login form"]
  admin_login -->|"hydrate only the shared field"| login_field["Public /app/secret-input assets"]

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
  device_gateway -- "WebSocket over TCP" --> fleet_transport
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
  ops_routes --> usage_worker
  usage_worker -->|read-only requests| db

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
    breeze["Breeze TTS 2<br/>Engine /services/{id} or Direct URL<br/>native PyTorch multipart API"]
    azure_speech["Azure AI Speech<br/>regional native voices + SSML TTS"]
    comfyui["ComfyUI<br/>Engine /services/{id} or Direct URL<br/>native UI, queue, outputs, WebSocket"]
    ops_agent["Engine built-in ComfyUI Ops (Go)<br/>pairing-authenticated /ops/{id}/v1/*<br/>shared models + plugins"]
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
  breeze_routes -->|"Engine /services/{id} or Direct URL<br/>native multipart /v1/audio/speech"| breeze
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
  comfy_ops -- "Paired Engine /ops/{id}/v1/*<br/>model and plugin operations" --> ops_agent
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
  pi_agent -- "local default: keyless MCP or keyed REST" --> exa["Exa hosted search"]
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
  forwarder -- "authenticated inference over tailnet: /services/service-id" --> compat_agent
  inference_worker -- "device-token connection: service-scoped models and metrics" --> compat_agent
  hw_poller -- "device-token connection: snapshots" --> compat_agent
  hw_control -- "device-token connection: control" --> compat_agent
  compat_agent -- "persistent outbound connection" --> fleet_transport
  compat_agent -- "loopback" --> compat_engine
  hw_control -- "read-only origins/tokens" --> hw_control_config
  hw_worker --> hw_poller
  hw_poller -- "telemetry samples,<br/>7-day retention" --> db
  admin_spa -- "Realtime + History<br/>through authenticated Admin APIs" --> hw_poller
  admin_spa -- "Manual service controls or legacy modes<br/>through Admin session + CSRF" --> hw_control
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

## Preview and private local deployment

[Preview distribution contract](../../deploy/SPEC.md#preview-build-and-distribution).
Production is not a target of this pipeline.

```mermaid
flowchart LR
  previewctl[Preview deployment] -->|reuse or dispatch| build[GitHub Actions build on main]
  build --> inspect[Private-data scan of all staged outputs]
  inspect -->|Hub, Pi and installer bundle| registry[GHCR]
  inspect -->|bundle and digest receipt| bundle[Actions Artifact]
  bundle -->|public run metadata| previewctl
  previewctl -->|SSH orchestration| preview[Preview host]
  registry -->|pull images by digest| preview
  preview -->|backup, migrate and start without build| services[Preview Compose]
  bundle -->|matching run if available| localctl[Private local installer]
  registry -->|verified digest| localctl
  localctl -->|if no matching artifact| builder[Disposable Docker CLI and BuildKit stages]
  builder -->|images and installers| local[Local Compose]
  localctl -->|startup and loopback verification| local
  services -->|preserve on upgrade| previewNet[Preview Headscale and ingress identity]
  local -->|preserve on upgrade if managed| localNet[Instance Headscale and ingress identity]
```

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

## Device network modes and agent architecture

Chinese-language overview of the decided target (owner spec
[63-unified-device-enrollment](../spec/63-unified-device-enrollment.md));
the normative English text and per-kind diagrams live there.

A Hub runs exactly one network mode derived from its configuration —
auth-on (default, requires a managed Headscale) or auth-off
(`TRUSTED_LAN_MODE=1`, zero tailnet). Tailnet membership is an embedded
per-Hub node inside each agent; the host's Tailscale client is never used
or touched.

```mermaid
flowchart TB
    subgraph FEET["设备侧 · 两种模式同一套 agent"]
        subgraph FGD["Fleet 设备: hub-fleet-gateway (Go)"]
            FTSN["内嵌 tsnet 节点 (每个 auth-on 配对一个, 独立状态目录)"]
            SIDE["Node Pi worker sidecar"]
        end
        subgraph ENG["Engine 设备: hub-engine-daemon (Go)"]
            ETSN["内嵌 tsnet 节点 (仅 auth-on 配对)"]
            DP["数据面 :8192, provider API key 由 daemon 生成并校验 bearer"]
            INF["推理引擎 (loopback)"]
        end
        HOSTTS["主机自己的 Tailscale 客户端: 永不触碰, 共存"]
    end
    subgraph ON["auth-on Hub (默认, TRUSTED_LAN_MODE 未设)"]
        HS["Headscale (启动强制配置 HUB_HEADSCALE_*)"]
        BS["普通网络: 仅注册 bootstrap + 重新注册 (安装命令/脚本/二进制/tailnet-key/redeem)"]
        DS["设备面 @ Hub tailnet dial address（按配对内的节点名和标签解析）, 明文 HTTP（WireGuard 承载加密）: confirm-enrollment, transports, connect, revoke, unenroll; 普通网络到达 = 403 tailnet_required"]
        RT["目标路由: OpenAI HTTP/SSE 经 tailnet 转发到 engine:8192"]
        PLS["策略渲染器: 默认拒绝 + 3 条允许规则"]
    end
    subgraph OFF["auth-off Hub (TRUSTED_LAN_MODE=1, 残留 HUB_HEADSCALE_* = 配置错误)"]
        ALL["全部端点在 LAN URL 上, 零 tailnet"]
        RT2["目标路由: 推理经 LAN"]
    end
    FTSN <-->|"tagged 单次 PreAuthKey 准入 (tag 服务端定)"| HS
    ETSN <-->|"同一准入协议"| HS
    PLS -->|上传策略| HS
    FGD ==>|"redeem 应答里的 dial address"| DS
    ENG ==>|"同一 dial address"| DS
    BS -.->|仅注册流量| FGD
    BS -.->|仅注册流量| ENG
    RT ==>|推理转发| DP
    FGD --> SIDE
    DP --- INF
    FGD -->|"全部流量走 LAN, 允许零 token join"| ALL
    ENG -->|LAN 注册 + LAN 数据面| ALL
    RT2 ==>|推理转发 LAN| DP
```

The fleet gateway is a single Go program; Pi itself stays a Node
application run through the worker sidecar, whose seam is
loopback TCP plus a JSON-lines RPC. The Go process owns the worker's
pseudo-terminal per the validated Windows experiment (spec 61's worker
process launch and PTY contract).

```mermaid
flowchart LR
    HUB["Hub 设备面 (auth-on: tailnet dial address / auth-off: LAN URL)"]
    LOGIN["Windows 当前用户登录任务<br/>普通权限，失败重启"] --> TRAY
    subgraph GOM["hub-fleet-gateway: 单个 Go 运行进程"]
        TRAY["Windows 原生托盘入口<br/>CLI 内嵌分发，独立 GUI 子系统"] -->|"状态 / 重连"| TR
        TS["tsnet 内嵌节点 (每 auth-on Hub 配对)"]
        TR["WebSocket 传输, 证书身份 = 拨号身份"]
        OPS["Fleet ops / session / 终端中继 / 升级"]
        LCH["worker 启动器"]
        PT["PTY: Unix pty (macOS/Linux) 或 charmbracelet ConPTY (Win10 1809+)"]
        PP["os/exec 纯管道: pi -p / 探针, 无 PTY"]
    end
    subgraph SC["Node Pi worker sidecar"]
        WKR["pi-native-worker.mjs"]
        SDK["Pi SDK in-process + InteractiveMode TUI"]
    end
    KB[("设备本地 SQLite: kanban.db<br/>Gateway 和本地分类器共享")]
    NOTE["Windows: 直启 node.exe + Pi bundle 入口, 永不走 .cmd 包装或 cmd.exe /c"]
    HUB <-->|"transports / connect, op 帧"| TR
    TR --- TS
    OPS -->|"读取和写入 Kanban"| KB
    OPS --> LCH
    LCH -->|"交互式 TUI worker 入 PTY"| PT
    LCH -->|"非交互操作"| PP
    PT <-->|"终端字节流 + resize (ConPTY 会重写控制序列)"| WKR
    WKR <-->|"loopback TCP + 32 字节随机 token + JSON-lines RPC"| OPS
    WKR -->|"原生恢复同一会话"| SDK
    SDK <--> TRANSCRIPT[("Pi session.jsonl")]
    SSH["SSH 终端 Pi"] <--> TRANSCRIPT
    NOTE -.-> PT
```

Enrollment and steady state, both device kinds on one skeleton; the
normative per-kind sequences are in spec 63's lifecycle diagrams, and this
merged view adds nothing to them:

```mermaid
sequenceDiagram
    autonumber
    participant UI as Admin / Fleet UI
    participant Hub as Hub
    participant HS as Headscale (仅 auth-on)
    participant AG as 设备 agent (gateway 或 daemon)
    UI->>Hub: 签发 enrollment token (24h 单次)
    Hub-->>UI: 一行安装命令 (Hub URL + token)
    UI->>AG: 操作者执行命令
    AG->>Hub: 普通网络 bootstrap: 脚本/二进制, 然后 POST tailnet-key
    alt auth-on Hub
        Hub->>HS: 单次 PreAuthKey, TTL 至多 10min, aclTags 固定于 DB 行
        Hub-->>AG: login_url + key (密封给 token 持有者, 丢包可重放)
        AG->>AG: 内嵌 tsnet 节点加入该 Hub 的 tailnet (主机 Tailscale 不动)
        AG->>Hub: redeem: hostname/platform + 已加入地址 (engine 另带数据面声明或 monitorOnly)
        Hub->>HS: 消费 token 前校验 tag + 地址归属
    else auth-off Hub
        Hub-->>AG: 无 admission 路由, 永不创建 tailnet 节点
        AG->>Hub: redeem 于 LAN URL (fleet 可零 token join, engine 恒带 admin token)
    end
    Hub-->>AG: device_token (+ auth-on 的 Hub tailnet dial address)
    opt Fleet 持 enrollment token
        AG->>AG: 私下暂存 device_token 与路由
        AG->>Hub: 经设备面 confirm-enrollment (device_token + protocol_version)
        Hub->>Hub: 原子消费 enrollment token 并激活设备
        Hub-->>AG: 204, Gateway 提升为活动配对
    end
    AG->>Hub: dial 模式地址: transports 然后 connect, Bearer device token
    Note over AG,Hub: 稳态: auth-on 断链只退避重试绝不回退公网, 普通网络设备面请求 403, 而 auth-off 一切留在 LAN
```

Retirement and the full lifecycle state machine, mirroring spec 63's
normative diagrams:

```mermaid
flowchart TB
    T1["Fleet UI 删除设备"] --> A1
    T2["设备自 unenroll"] --> A1
    T4["删除 API key (级联)"] --> A1
    T4 --> P1
    T3["撤销未用的 Fleet 注册；任一设备类型未用注册自然过期"] --> P1
    T5["Admin 撤销 engine 注册"] --> R{"该注册已 redeem 过?"}
    R -->|"是: 有设备行/token/活连接"| A1
    R -->|"否: pending"| P1
    T6["engine 设备自 unenroll"] --> A1
    A1["device token 失效 + 立即断开活连接, 设备行标记 removing"] --> A2{"设备面?"}
    A2 -->|"fleet"| A3["作废本注册准入 key, 删除确切节点并读回确认"]
    A3 -->|"未确认"| A6["503 removal pending; fenced 行持久保留, 重启后清扫重试"]
    A3 -->|"已确认"| A4["删 fleet 设备行, 随附 owner 目录缓存"]
    A2 -->|"engine"| A7["随注册行级联删设备行与 self_host_endpoints + 目录缓存; 准入 key 立即作废, 节点宽限后登出"]
    A4 --> A5["策略重渲染: owner 最后一个设备移除其 fleet tag"]
    A7 --> A5
    P1["未用 token 失效；过期 admission 持久入队，已加入节点删除后读回确认"]
```

```mermaid
stateDiagram-v2
    [*] --> Pending: 浏览器签发 enrollment token, tag 固定
    Pending --> Joined: auth-on 准入下发, 内嵌节点加入 Hub tailnet
    Pending --> Registered: auth-off Engine 或零 token Fleet, 全程 LAN
    Pending --> Staged: auth-off Fleet 持 token bootstrap
    Joined --> Pending: key 过期或丢包, Hub 退役节点后重发
    Joined --> Registered: Engine redeem 校验 tag+地址并消费 token
    Joined --> Staged: Fleet bootstrap 校验 tag+地址, token 仍可用
    Staged --> Registered: Fleet 经设备面确认后消费 token, 建设备行
    Staged --> Unenrolled: 过期或撤销, 清理节点
    Registered --> Online: 拨号 transports + connect (device token)
    Online --> Online: 瞬时故障退避重试, 凭据不动
    Online --> RetiredLocally: 权威 401 只清该 Hub 配对, 内嵌节点保留待重注册
    RetiredLocally --> Pending: 操作者签新 token 重新注册
    Online --> Unenrolled: 退役管线 (上一条图)
    Unenrolled --> [*]
    Pending --> [*]: token 过期或撤销, 清理 admission
    Joined --> Unenrolled: token 过期或撤销, 清理节点
```

## Device Gateway migration

The legacy device installer, tunnel, and harness routes have been removed. The
replacement has WebSocket connectivity over TCP, Pi session creation, listing, reading,
deletion, change notifications and an ephemeral Pi state probe. The Hub
publishes no separate UDP/QUIC device listener. Its boundaries and API are in
[spec 61](../spec/61-hub-device-gateway.md) and
[spec 62](../spec/62-hub-fleet-gateway-api-protocol.md). The separate request-scoped
Pi web agent remains outside the device gateway.
