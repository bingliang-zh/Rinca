# Optional manual service control

On an enrolled Linux, macOS or Windows inference host, give your LLM assistant the static [Engine
Services Skill](../../server/engine/services/SKILL.md) as the daemon user. The
Hub also serves it at `/engine/services/SKILL.md`, with the
[schema](../../server/engine/services/config.schema.json) next to it. The Skill
checks the existing host, asks which services to manage, and prepares one file at
`$HOME/.rinca/engine/engine-services.json` on Linux, macOS and Windows
(use the private directory created by enrollment). The running daemon detects
valid changes after outstanding service operations finish; no restart or
re-enrollment is needed. Invalid updates leave the last valid configuration in place.

For manual editing, see the [Windows Strata Desktop](../../server/engine/services/config.windows-strata.example.json),
[Linux systemd and Docker](../../server/engine/services/config.systemd-docker.example.json),
[basic dedicated GPU](templates/config.example.json), or
[unified memory](templates/config.unified.example.json) examples. Verify all
ports and service names locally and replace the illustrative budgets with
operator-approved estimates before writing a config. An explicit absolute
`HUB_ENGINE_SERVICES_CONFIG` overrides the default file. If neither exists,
there is no service control menu. Legacy modes are not supported.
Monitor-only workers ignore either file. Set
`HARDWARE_MEMORY_ARCHITECTURE=unified` on shared-memory machines as for existing
monitoring.

Treat this file as executable code. Keep it in a trusted directory, writable only by the operator, and run the daemon unprivileged. Commands run locally under `cmd.exe` on Windows or `/bin/sh` on Linux and macOS, never supplied dynamically by the Hub. Use a detached service or supervisor; start/stop must return 0 on success. `status` is a quick, read-only check: exit 0 running, 3 stopped, other unknown. `systemctl is-active` transitional and failed labels are distinguished. LLM start additionally waits for a nonempty `/v1/models`. Errors expose safe codes only. No service is started automatically.

### Windows: Strata Desktop with NemoChonk 95B

1. Load `nemochonk-compact` in Strata Desktop. Enable its OpenAI-compatible API at `http://127.0.0.1:47831/v1`. Bind **only to loopback** before disabling API key authentication. This applies to the local Strata API, not Hub authentication.
2. Download `/engine/services/config.windows-strata.example.json` from your Hub. Review the commands and merge the `strata` service into `%USERPROFILE%\.rinca\engine\engine-services.json`, preserving any existing services and device name. Use the **origin without `/v1`** for `endpoint`.
3. Check `http://127.0.0.1:47831/v1/models`. The status probe returns `0` when the model ID is listed, `3` if it is absent, and `1` if the request fails. If the port or model changes, update the probe and endpoint together.
4. Start and stop the model in Strata Desktop. The template's start and stop commands intentionally return failure instead of claiming to control the model.

### Service conventions

IDs must be unique. Only `isLlm: true` exposes an engine. Specify distinct local HTTP origins (127.0.0.1 or localhost with port 1–65535), not `/v1` URLs. All LLMs share pairing authentication, not catalogs, and use `/services/<id>` relative to the device origin. Array order does not choose an inference service. Non-LLM endpoints are metadata only. Do not put credentials here. Metrics may require enabling the engine's own metrics endpoint.

`memoryBudget` and `headroom` are **Hub-side estimates only**, checked again by its agent before accepting a start. They never change the server's memory budget, model settings, GPU allocations or OS limits. Omit unneeded budgets. MiB figures are compared to available RAM and free dedicated VRAM separately (one GPU), or to unified available memory once. Starts in flight reserve their estimate conservatively until completion. Missing required telemetry blocks that start. No automatic eviction or adjustment.
