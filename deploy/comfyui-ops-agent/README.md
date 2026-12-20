# ComfyUI operations agent

This LAN-only service exposes only versioned status, registry-backed plugin
operations, and scoped model-store operations. It intentionally has no shell,
raw Docker, arbitrary filesystem, or arbitrary URL endpoint. Model downloads
are limited to approved HTTPS hosts and paths below `COMFYUI_MODELS_DIR`;
categories may be added by ComfyUI custom nodes. Configure
`COMFYUI_OPS_TOKEN`,
bind it to the server's private network address, and allow only the Hub host
through the firewall.

Plugin installation is disabled until `registry.json` contains reviewed,
pinned repository entries. The installer keeps bounded rollback snapshots,
uses a persistent dependency overlay, restarts the ComfyUI service, and verifies
ComfyUI health before reporting success.

Dependency installation runs in a short-lived `COMFYUI_WORKER_IMAGE` container on
`COMFYUI_INSTALLER_NETWORK` (default `bridge`). It receives only the candidate
plugin as a read-only mount and the dependency overlay as a writable mount;
the ComfyUI model, profiles, inputs, outputs, and Hub credentials are not mounted.

The model store defaults to `/home/bl/comfyui-models`. It is mounted into the
ComfyUI container as `/opt/ComfyUI/models:rw`, but is not part of the
`~/Services` backup tree.

Model downloads are asynchronous and use a maximum of five concurrent
transfers by default (set `COMFYUI_MODEL_DOWNLOAD_CONCURRENCY` to tune it);
additional jobs remain queued. Hugging Face `resolve` and `blob` links use the
installed `huggingface_hub` downloader (with retry/resume support) and report
byte progress through the status endpoint; other approved hosts use the
bounded streaming downloader. The agent rejects HTML pages and Git LFS pointer
files even when the requested filename looks like a model file.
