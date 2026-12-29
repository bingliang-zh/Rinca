# Engine media services (spec 63 data plane)

```mermaid
flowchart LR
  Hub -->|Direct URL| Runtime
  Hub -->|paired 8192| Engine
  Engine -->|native HTTP and WS| Runtime
  Engine -->|local ComfyUI Ops| Files
```

The optional service kind is llm, breeze-tts or comfyui. Missing kind preserves legacy isLlm or management only. Explicit media services require a loopback endpoint. Announce them separately from LLM children, with id, name, kind and Ops availability, never paths or commands. Keep the existing service panel and memory controls. Presence is not readiness; probe the actual runtime. No automatic startup.

Admin selects one live service per kind by pairing and service id, or keeps Direct URL (empty disables). Persist only logical references in service_config. Resolve each operation against the current pairing and announcement. Missing or disabled pairings fail closed, never fail over. Reject ComfyUI changes during active jobs. Preserve native Breeze multipart, ComfyUI HTTP, uploads and WS. Do not forward Hub credentials to local runtimes. Built-in Ops has a separate authenticated namespace inaccessible to native paths.

Ops defaults on for a configured ComfyUI installation (rootDir, optional modelsDir override); ops:false disables it. Direct URL remains standalone, without Ops. Retire the Python service and ignore its obsolete settings. Linux first; other platforms unverified, not prohibited. See spec 22 for operation semantics.
