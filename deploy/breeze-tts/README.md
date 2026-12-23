# Breeze TTS 2 on Rebecca

Research/non-commercial use only, including self-hosted outputs. Contract:
[spec 57](../../docs/spec/57-breeze-tts.md). The Hub is a native multipart
passthrough; browser PCM-to-WAV wrapping is playback-only, not an API adapter.

## Reproducible installation

Dedicated directory `/home/bl/Services/breeze-tts`; no existing model/service
is stopped or modified. Python 3.12 managed by `~/.local/bin/uv`.

- Official source: https://github.com/breezeblue-ai/breeze-tts
- Source commit: `6eba901d1845353802652c708a4740fdfc5baa75`
- Model: `BreezeBlue/Breeze-TTS-2`
- Model revision: `3e28c5151381a722f1d8661b4118c298caa77aa4`

```bash
mkdir -p ~/Services/breeze-tts
cd ~/Services/breeze-tts
git clone https://github.com/breezeblue-ai/breeze-tts.git upstream
git -C upstream checkout 6eba901d1845353802652c708a4740fdfc5baa75
~/.local/bin/uv venv --python 3.12 .venv
~/.local/bin/uv pip install --python .venv/bin/python -r upstream/requirements.txt
.venv/bin/python -c 'from huggingface_hub import snapshot_download; snapshot_download("BreezeBlue/Breeze-TTS-2", revision="3e28c5151381a722f1d8661b4118c298caa77aa4", local_dir="model")'
# Preserve the resolved environment alongside the deployment.
~/.local/bin/uv pip freeze --python .venv/bin/python > requirements-resolved.txt
sudo install -m 0644 breeze-tts.service /etc/systemd/system/breeze-tts.service
sudo systemctl daemon-reload
sudo systemctl enable --now breeze-tts
```

The unit binds only `192.0.2.10:7860`. systemd cgroup IP filtering permits
only Matrix (`192.0.2.10`) and loopback; it is not a public API. Checkpoint
loading is offline. Default eager PyTorch avoids FlashAttention compilation
and shares the GPU without changing other services. The upstream allows only
one concurrent synthesis and returns 409 when busy; the Hub does not retry.

In Admin → Extra settings → TTS, set Breeze TTS base URL to
`http://192.0.2.10:7860`, use **Ping**, then **Apply**. The setting takes effect
without restarting the Hub. An empty saved value disables Breeze.
`BREEZE_TTS_BASE_URL` remains a legacy fallback only until an Admin value is
saved. Keep existing trusted-LAN access and data on Matrix.

## Public Preview private transport

A settings page cannot make a LAN address reachable from a cloud server.
Preview uses a dedicated FRP STCP producer on Matrix and dedicated visitors on
Sailor, reusing the installed `ghcr.io/fatedier/frpc:v0.68.0` image and existing
FRP server. Existing FRP containers and Rebecca's source filter are untouched.

- Producer target: `192.0.2.10:7860`, reached from Matrix's allowed LAN address.
- Visitor binds: `127.0.0.1:17860` and `192.0.2.10:17860`, never `0.0.0.0`.
- Preview Admin URL: `http://host.docker.internal:17860`.
- Both clients use TLS and `transport.useEncryption = true`; STCP uses a
  separately generated 32-byte random secret. No public Breeze port is opened.
- Existing FRP TLS uses its default server certificate without certificate
  identity verification. This retains the existing transport trust model;
  do not describe it as certificate-pinned or mutually authenticated TLS.
- Dedicated configuration directory on each host:
  `~/Services/breeze-preview-transport` (0700), `frpc.toml` (0600).
  Keep server auth and STCP secrets out of Git and diagnostics.
- Dedicated container name: `breeze-preview-transport`, host networking,
  read-only config mount at `/etc/frp/frpc.toml`, restart policy
  `unless-stopped`, running as the host config owner's UID/GID so the 0600
  mount is readable, with all capabilities dropped and no new privileges.
  Verify each generated config with `frpc verify` before starting it.
  Do not overwrite an existing directory or container.

After provisioning, check `/health` on Matrix, Sailor loopback, and from
inside the Preview container using `host.docker.internal`. Confirm listener
addresses with `ss -lnt`. Deploy Preview with the repository Flow A script,
then configure the URL with Admin Ping/Apply (production-data refresh would
otherwise replace it). Check real synthesis/history and anonymous login gates.
Preserve Preview's existing session secret; a shared production/Preview
secret is a known security exception retained at the user's explicit request,
not proof of instance session isolation.

Transport-only rollback: clear the Breeze URL in Preview Admin and stop/remove
only the new `breeze-preview-transport` container on each host. Retain its
restricted config directory for investigation; do not stop existing FRP,
Matrix Hub, production Hub, or Rebecca's inference service. Application
rollback uses `deploy-preview.sh --rollback` and its recorded image/data backup.

## Verification

```bash
# Run from Matrix; direct calls from other LAN hosts should be denied.
curl --fail http://192.0.2.10:7860/health
curl --fail http://192.0.2.10:7860/v1/model
curl --fail http://192.0.2.10:7860/v1/audio/speech \
  -F 'text=Hello from Breeze.' -F 'instruction=A warm, clear narrator.' \
  -F cfg_scale=4 -F seed=42 -o /tmp/breeze.pcm
# Run HTTPS checks on a client that trusts the local certificate authority.
curl --fail https://ai.matrix.example.invalid/api/extra
# Same native fields through /api/tts/breeze; expect
# audio/pcm and X-TTS-History-Id, then retrieve that entry and its audio.
```

Verify nonzero RMS and sensible duration at 24,000 samples/s; use the browser
player's WAV wrapper to confirm metadata readiness and actual playback time.
Check both English and Chinese instruction/text, desktop/mobile equal-height
textareas, engine switching, advanced defaults, history Resume and download.

### Accepted public Preview connection: 2026-10-28

- Preview candidate: `0.10.3-preview.20261028.10112836`, source commit
  `fb8a27bbeebf70142c9add58de8fac58ae2a2efd`, deployed with the Flow A script.
  Preview data was refreshed from production; no release tag was created.
- In `https://ai-preview.example.invalid/admin/services` → TTS → Breeze TTS 2,
  saved `http://host.docker.internal:17860` through Ping/Apply. Ping returned
  HTTP 200 in 171 ms; the UI showed Applied and Ready without a restart.
- The dedicated private transport described above passed health checks from
  Matrix, Sailor, and the Preview container. No public Breeze listener was
  created. Rebecca's inference service and source filter were unchanged.
- Real Chinese synthesis through `https://ai-preview.example.invalid/app/tts`
  produced 253440 bytes of mono PCM16 at 24000 Hz (5.28 seconds, RMS 2006.46).
  The player became ready without a media error and playback started.
  The downloaded WAV's PCM payload was byte-identical to the stored history
  audio; the instruction was preserved. History Resume and playback to
  completion were not re-run in this acceptance pass.
- Local gates passed: `pnpm lint`, `pnpm test`, `pnpm build`,
  `pnpm test:e2e:deploy`, `pnpm lint:docker`, and headless rendering of all
  23 tracked Mermaid blocks. Public health/version, anonymous Admin login,
  App entry, and protected-API authentication gates passed.
- Production Hub/Pi container identities and start times, existing API keys,
  Admin credentials, and session secrets were preserved. The shared
  production/Preview session secret remains the explicit exception above.
  Preview and production data mounts remain independent.
- Verified pre-refresh backup:
  `/home/bl/Services/ai-proxy-hub-preview-data-backups/pre-refresh-20261028T055231Z`.
  Environment backup:
  `/home/bl/Services/ai-proxy-hub-preview/.env.20261028T055231Z.bak`.
  Application rollback target: `015add9cbdd9093fb69340a26628017354f03c03`,
  using `deploy-preview.sh --rollback` with the recorded backup and reviewed
  approval arguments. Transport-only rollback is described above.
- Acceptance logs, settings screenshot, WAV, and download-integrity evidence
  are retained outside Git under `../tmp/breeze-research/preview-connect/`.

### Accepted Matrix deployment: 2026-10-28

- Matrix Hub: `https://ai.matrix.example.invalid/app/tts`, deployed with
  the retired private deployment helper; Hub and Pi agent health checks passed. Existing
  trusted-LAN access and other services were retained. No version bump or tag.
- Rebecca: `breeze-tts.service` enabled and active on `192.0.2.10:7860`.
  Health reported sample rate 24000; the model endpoint returned digest
  `dd53c513728ad562e40fb228334536fc91bed96dc3fb2cf64edb600908276794`.
  Matrix could reach the service; a direct workstation request timed out,
  verifying the intended source restriction.
- Real synthesis: direct English PCM was 161280 bytes (3.36 seconds,
  RMS 2430.6). Chinese synthesis through the deployed HTTPS Hub returned
  HTTP 200, `audio/pcm`, 284160 bytes (5.92 seconds, RMS 4129.44).
  Its history metadata preserved instruction, CFG and seed; downloaded
  history PCM was byte-identical to the synthesis response.
- Chrome: generated English audio decoded and played to its full 5.84-second
  duration without a media error. Preview download was verified as a PCM16
  mono 24000 Hz WAV. Resuming the Chinese history row restored both fields
  and playable 5.92-second audio without another synthesis.
- Equal textarea heights were measured at desktop (118.25/118.25 pixels),
  expanded parameters (80/80), and a 390×844 viewport (80/80), with no
  horizontal overflow. The viewport override was reset afterward.
- Verification gates passed: `pnpm test`, `pnpm build`, `pnpm test:e2e:deploy`,
  `pnpm lint:docker`, and headless rendering of all 25 repository Mermaid
  blocks. The root test/build commands include the repository lint gate.
- QA logs, native PCM, WAV previews and browser screenshots were retained
  outside the repository under `../tmp/breeze-research/`.

Known limits: reference-free voice design only, one upstream synthesis at a
time, native PCM for API/history downloads, and research/non-commercial use
of weights and self-hosted outputs. Missing optional FlashAttention/SoX
startup warnings did not prevent synthesis with the installed eager backend.

## Rollback

Before deployment, save the Matrix `.env`, Compose override, an SQLite online
backup, old image ID and a tag retaining that image under
`~/Services/ai-proxy-hub-config-backups/breeze-<timestamp>/`. Verify the SQLite
backup with `PRAGMA integrity_check`. Existing unrelated services stay running.
If rollback is needed, stop the Matrix Hub to freeze writes, copy the verified
SQLite backup to `server/data/hub.db` (remove stale WAL/SHM only after stopping),
restore `.env`, and start the retained old image through a temporary final
Compose override. Do not restore old schema under the new running process.
Rebecca rollback: `sudo systemctl disable --now breeze-tts`; keep the model
and venv for investigation. Never delete other services or GPU allocations.

For the accepted deployment, the verified Matrix backup directory is
`/home/bl/Services/ai-proxy-hub-config-backups/breeze-20261028T023614Z/`
(configuration plus SQLite online backup, `integrity_check=ok`).
The retained rollback tag is
`ai-proxy-hub:breeze-rollback-20261028T023614Z`, image ID
`sha256:cd4ffc72ab388f0afbc0cf55e08438d842a339b5d0ec50335ef6332f03a98102`.
