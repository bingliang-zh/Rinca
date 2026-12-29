# Breeze TTS 2

Status: Accepted. This document owns Breeze voice-design integration. Workspace
and history mechanics remain owned by spec 54; storage limits by spec 02.

## Native service boundary

Run the pinned official `breezeblue-ai/breeze-tts` PyTorch API on Rebecca,
independently of existing inference services. Hub uses the private connection
configured in Admin; never expose this address to App browsers. `/api/tts/config`
advertises `breezeTts` with enabled, model `BreezeBlue/Breeze-TTS-2`, and
speechPath `/api/tts/breeze`. Do not add this model to the
Foundry deployment list. Missing configuration leaves Breeze selectable but
unavailable. Model weights and self-hosted output are research/non-commercial.

### Admin connection settings

[Engine media](67-engine-media.md) owns Engine binding and transport. For Direct URL,
Admin → Providers → Extra includes a separate Breeze TTS 2 connection card
with a base URL, configured status, Apply and Ping. The URL is reachable from
the Hub, not from the user's browser. Saving takes effect on subsequent catalog
and synthesis requests without restarting the Hub. An empty saved URL disables
Breeze. Store `breezeTtsBaseUrl` in the existing `service_config` table; PATCH
omission preserves the existing row. Until a row is explicitly saved, retain
`BREEZE_TTS_BASE_URL` as a compatibility fallback for existing Matrix installs.
An explicit empty row must not fall back to the environment.

Accept only bounded HTTP(S) origins without userinfo, paths, query strings or
fragments; invalid stored or legacy values fail closed. Validate before writing
any configuration. Only authenticated Admin settings responses include the
base URL. `/api/tts/config` remains limited to enabled/model/public speechPath.
Ping supports unsaved drafts without saving, uses GET `/health` with a bounded
timeout/body, and accepts only JSON `status=ok`, `sample_rate=24000`.
Return a fixed success/failure summary rather than the upstream response body;
never synthesize audio for a connection test. Retain existing Admin auth/CSRF.

The authenticated, rate-limited public POST accepts native multipart fields:
`text` (1–4096 UTF-16 code units), `instruction` (0–1500), `cfg_scale`
(finite number, 0 exclusive to 10 inclusive; UI default 4 for voice design,
native omitted-field default 1), and
`seed` (integer 0–2147483647; default 42). Reject duplicate, unknown, truncated,
file, and malformed fields before synthesis. This tranche exposes reference-free
voice design, not cloning/direction uploads. Forward the original multipart
bytes unchanged to the service's `/v1/audio/speech`. No JSON/OpenAI translation.
The service returns mono 24 kHz signed 16-bit little-endian PCM. Buffer at most
64 MiB and atomically persist history before returning success. Return upstream
status but sanitized errors; never log text, instruction, audio, private URLs,
or response bodies. No automatic inference retries.

## Workspace

Add Breeze TTS 2 to the engine selector. Use the shared Text-then-instruction
layout and header-row counters owned by spec 54, labeling the instruction
**Voice design instruction** (`instruction`, not System prompt). When Breeze
is selected, show one accessible question-mark help control at the far right
of the Engine row. Its hover/focus tooltip contains the fixed model, speaker
tag S0 and PCM 24 kHz s16le output with localized labels and explanations.
Do not allocate separate setting rows to these facts. The Engine selector
keeps a stable width across engine switches; reserve the help slot and keep
the tooltip within the page viewport on desktop and mobile. Other engines
do not show this Breeze help control. Breeze does not show Foundry voice
presets, instructions, speed, formats, or Azure locale/style/pitch/volume.
These three values are read-only service facts, not selectable request options:
the checkpoint is selected at service startup, S0 is the native internal
single-speaker tag (not a voice preset), and the API always returns raw PCM.
Provide contextual help explaining these limits and that the instruction
controls the designed voice; the browser WAV wrapper is not an upstream format
setting. More parameters contains only CFG scale and seed, with Breeze defaults 4/42.
Persist these non-secret options separately from the other engines. Switching
engines must not submit hidden options. New resets all fields. Instructions can
describe identity, tone, pace and emotion; use the same language as the text.

Store Breeze history as engine `breeze`, fixed model, voice S0, output `pcm`,
with instruction/cfg_scale/seed. Resume restores those fields without synthesis.
Retain history cache and per-key isolation. Shared browser PCM playback and
preview/history download rules are owned by spec 54. Migration must preserve all old rows and
indexes while extending SQLite's engine CHECK constraint transactionally.

## API manual

The English/Chinese **Image & TTS APIs** manual at `/app/manual/media-api`
includes a dedicated Breeze section. Use same-origin Bearer-authenticated
discovery and native multipart synthesis examples, never a private service
address or a real key. Explain `breezeTts.enabled`, `model` and `speechPath`
from `/api/tts/config`, the four accepted fields and their limits/defaults defined
above, and the singular `instruction` field rather than Foundry's
`instructions`. Do not imply JSON, a model/voice selector, file uploads,
cloning, or output-format selection.

Show how to save raw `audio/pcm` and wrap it as a mono PCM16 24000 Hz WAV for
playback without changing samples. Preserve the response headers in the
example and explain `X-TTS-History-Id` and the existing key-scoped history
routes owned by spec 54. Include Admin Ping/Apply configuration guidance
(Admin access, not API-key authentication), Hub-side network reachability,
research/non-commercial restrictions, unavailable/busy/validation failures,
and no automatic synthesis retries. Keep all existing media examples.

## Deployment and acceptance

The original private installation uses the repository's Matrix local deployment
path. Public Preview integration uses Flow A from `deploy/SPEC.md`; production
is unchanged. Back up the instance SQLite and configuration and retain its image
for rollback.
Use a dedicated Rebecca venv and systemd unit, pinned source/model revisions;
bind only the private LAN address and restrict the unit's network to loopback
and Matrix after the checkpoint has been downloaded. Do not stop other services.
Verify the service health and real Chinese/English non-silent PCM, Hub catalog,
public synthesis/history/resume/download, engine-specific controls, equal field
heights at desktop/mobile, and the pre-existing engine tests. Run focused tests,
lint, builds, deployment tests and Mermaid rendering. Record actual deployment
and test evidence, limitations and rollback commands in the deployment README.

For Preview, use an authenticated, encrypted FRP STCP tunnel through Matrix to
the existing Rebecca service. Matrix remains the only allowed LAN source;
do not relax Rebecca's source filter or publish its port. Provision dedicated
producer/visitor clients without restarting existing FRP or inference services.
The Sailor visitor listens only on loopback and the Docker bridge, never a
public interface. Admin configures the Hub-reachable visitor origin. Preserve
the user's explicit decision not to rotate Preview's session secret.
The settings page manages the connection address, not network provisioning:
entering an unreachable LAN URL cannot create a private tunnel.
