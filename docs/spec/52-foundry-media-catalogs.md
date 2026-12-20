# Foundry Image and TTS Catalogs

Status: **approved**

## Context

The Foundry deployment page was inspected on 2026-09-28. It showed successful
deployments for the image models `gpt-image-2.5-flare`,
`gpt-image-2.5-sunburst`, `gpt-image-2`, and `gpt-image-1.5`, plus the speech
generation model `gpt-4o-mini-tts`. The catalog also supports Azure
OpenAI-compatible `tts-1` and `tts-1-hd` deployments when present at the
configured endpoint. It also showed `whisper`, which is a transcription model
rather than a TTS model and is not included in this scope.

On 2026-09-30 the deployed image catalog was re-verified against the
Foundry deployments page and narrowed to only the deployments actually present
in the configured Azure resource: `gpt-image-2.5-flare`, `gpt-image-2.5-sunburst`,
`gpt-image-2`, and `gpt-image-1.5`. Undated marketable IDs such as
`gpt-image-1` and `gpt-image-1-mini` are not deployed in this resource and are
not cataloged. DALL-E entries reported inference lifecycle dates in the past;
Stable Image and MAI Image entries have not been verified against this Hub's
OpenAI-compatible `/images/generations` route and are not added.

The production Admin **Providers → Extra** page currently reports the Azure /
Foundry service as not configured. The image app already supports image
generation/editing, but the configured catalog's defaults do not match all of
the deployments above, and there is no TTS app surface.

## Goals

- Keep image generation and TTS as distinct model catalogs and distinct user
  workflows in the App.
- Let an admin maintain the deployed image and TTS model IDs independently in
  **Admin → Providers → Extra**.
- Reuse the existing Foundry endpoint and secret key for both media types.
- Persist the Foundry endpoint, key, and image/TTS deployment catalogs through
  **Admin → Providers → Extra**. These UI-managed settings are not sourced from
  environment variables.
- Let an authenticated user adjust the supported generation options in the
  App, generate speech, listen to the result, and download it.
- Preserve existing image generation/edit behavior and the existing
  Foundry service configuration for existing installations.

## Catalog configuration

The endpoint/key shared by Images and TTS is not shared with Azure LLM.
Independent connection ownership and legacy migration are specified in
[the Admin settings contract](58-admin-settings-refactor.md#settings).

`GET /api/image/config` will continue to expose the non-secret image catalog and will
also expose a `tts` catalog, each with `models` and `defaultModel`. The default
is the first configured model. Foundry credentials and endpoint URLs must
never be included in this public response.

Admin **Providers → Extra** will retain one shared Foundry endpoint and API key,
clearly label them as shared by image and speech, and provide separate editable
model lists for Images and TTS. ComfyUI remains a separate service. The Foundry
deployment names observed above and supported Azure OpenAI TTS model names
become the fallback catalog values:

- Images: `gpt-image-2.5-flare`, `gpt-image-2.5-sunburst`, `gpt-image-2`,
  `gpt-image-1.5`
- TTS: `gpt-4o-mini-tts`, `tts-1`, `tts-1-hd`

CURRENT: The image catalog is exactly the set of deployments verified in the
configured Azure resource: `gpt-image-2.5-flare`, `gpt-image-2.5-sunburst`,
`gpt-image-2`, and `gpt-image-1.5`. It does not include undated marketable IDs
(`gpt-image-1`, `gpt-image-1-mini`) that are not deployed, dated aliases,
expired DALL-E models, or models whose compatibility with the current route is
unverified. The retired `gpt-image-2-1` is filtered from stored Admin settings
on read and from new Admin saves, so older settings cannot keep it in the App
picker. Keep these UI-managed values separate from `.env`; do not invent a
deployment ID based solely on a product name.

TARGET: If the administrator later deploys additional image models to the
Foundry resource, update the Admin-maintained catalog with the exact deployment
IDs after verifying their names and capabilities against the configured Azure
resource; the retirement of `gpt-image-2-1` remains as-is.

TARGET: Image generation pricing is owned by
`30-usage-accounting.md`. Use only the verified Azure per-million-token rates
there; model IDs without a verified rate remain explicitly unavailable.

An administrator can replace or extend these comma-separated deployment lists
through the Admin UI. Catalog visibility does not imply the Foundry endpoint
or key is configured; the Admin status indicator will continue to communicate
that separately. Azure deployment names are endpoint-specific: administrators
must replace or extend the TTS list with the exact deployment IDs configured
for their resource. These are OpenAI-compatible audio-speech deployments;
native Azure AI Speech synthesis uses a separate regional endpoint and SSML
protocol and is not implied by this catalog.

Breeze's independent connection card on the TTS tab is owned by
[`57-breeze-tts.md`](57-breeze-tts.md#admin-connection-settings); it does not use
the Foundry endpoint, key or deployment catalog.

### Explicit TTS deployment capabilities

Keep `tts.models` as a string list for existing clients. Add
`tts.capabilities`, keyed by exact configured deployment ID, with
`{ family, instructions, voices }`. The supported family declarations are
`gpt-4o-mini-tts`, `tts-1`, `tts-1-hd`, and `unknown`.
Only exact built-in IDs have default family declarations. Never infer a family
from a custom alias's prefix/suffix. Unknown deployments remain usable with
manual voice entry, no advertised preset list, and no instruction support.

Admin Providers → Extra exposes a family selector for each TTS deployment,
persisted in the existing `service_config` table as the JSON
`ttsModelFamilies` map. PATCH merges explicitly supplied deployment entries,
preserving omitted siblings, under the recursive settings-patch contract in
[spec 58](58-admin-settings-refactor.md#settings). Validate at most
50 nonempty deployment IDs of at most 200 characters and known family values
before saving any settings. Only currently configured IDs are advertised.
The model list remains unchanged and custom aliases never become new models.

App instruction visibility, voice suggestions, and native Foundry request
construction use the published capabilities. The server rejects nonempty
instructions for a deployment that does not declare support, without upstream
access; it never silently removes or translates a caller's instruction field.
An older server without capability metadata gets a conservative App fallback:
only exact built-in IDs have known capabilities. Existing custom aliases must
be assigned their real family by an administrator to enable instructions.

## Speech API

Add the Hub-specific route `POST /api/tts/foundry`. Do not add or imply
the generic `/audio/*` route family. The request requires the standard Hub
Bearer API-key authentication and is forwarded to the configured Foundry
endpoint's `/audio/speech` path using the shared Foundry key.

The request uses `model` (must be in the configured TTS catalog) and `input`
(required text, maximum 4096 characters). Supported adjustable options are:

- `voice` (default `alloy`; model-specific predefined choices plus custom text)
- `instructions` (optional free text where supported; not sent for `tts-1` or
  `tts-1-hd`)
- `speed` (0.25–4.0; default 1.0)
- `response_format` (`mp3`, `wav`, `opus`, `aac`, `flac`, or `pcm`; default
  `mp3`)

Reject malformed requests and model IDs outside the configured TTS catalog
before contacting Foundry. Forward the supported values without protocol
translation, preserve the upstream audio content type and bytes, and return a
useful JSON error for an upstream failure. Do not persist speech text or audio
in request logs; the App's authorized history persistence is defined in
`54-tts-workspace-history.md`. Record request model, options that are safe as metadata, status,
and duration using the existing request log; do not record the input text or
estimate a speech cost. Azure OpenAI `tts-1` and `tts-1-hd` deployments use
this same `/audio/speech` API. The native Azure AI Speech SSML API is not
called by this route.

## App experience

- Add a distinct Speech/TTS page and navigation entry; do not mix speech models
  into the image model picker.
- The speech form contains model, text, voice, instructions, speed, and output
  format controls, with clear validation and a generating/error state.
- On success, show an in-page audio player and a download action that uses the
  selected output format.
- Remember the non-sensitive TTS form options in local storage, following the
  existing image form preference pattern. Do not persist credentials in the
  browser; TTS History storage/API details are owned by
  `54-tts-workspace-history.md`, and shared history actions are owned by
  `49-workspace-history-template.md`.
- Keep the Image generation/edit workflow intact. Both catalogs use the
  authenticated `/api/image/config` configuration and are disabled with a clear
  explanation when no corresponding model is configured.
- Add English and Chinese UI strings and retain the existing repo typography,
  spacing, controls, and responsive layout conventions.

## Verification

- Unit tests cover catalog defaults, normalization, secret-free public config,
  speech validation, model allowlisting, upstream headers/body, binary
  response handling, and failure mapping.
- Admin tests cover separate image/TTS list persistence, shared Foundry
  credentials, and secret redaction.
- App tests cover distinct model catalogs, persisted safe preferences,
  adjustable speech fields, validation, audio playback/download, and upstream
  errors.
- Run focused tests, `pnpm lint`, and the relevant web/server builds.
- Update the API, runtime/auth, overview, architecture, and changelog/metadata
  documentation with the implementation.

## Out of scope

- Transcription (`whisper`), video (`sora-2`), voice cloning, streaming TTS,
  audio editing, or a generic `/audio/*` API. Persistent speech history is
  separately specified in `54-tts-workspace-history.md`.
- Automatically discovering deployments from Foundry. The admin-maintained
  catalogs are the source of truth.
