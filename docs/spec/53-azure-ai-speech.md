# Azure AI Speech TTS

Status: **approved**

## Scope and separation

Azure AI Speech is a second, independent TTS engine alongside the existing
Azure OpenAI / Foundry-compatible `/audio/speech` engine. It uses Azure Speech's
regional REST endpoint, subscription-key header, SSML request format, native
voice IDs, and provider-specific audio formats. Do not route it through the
Foundry endpoint, use the Foundry key, or mix its voice IDs into the
OpenAI-compatible model catalog.

Admin configures this engine independently in **Admin → Providers → Extra**.
Its region and key are persisted as UI-managed service configuration and are
not read from environment variables. The
subscription key is secret: never return it to Admin/App responses, persist it
in browser storage, include it in URLs, or log it. Admin status responses may
show the region, `configured`, and `hasKey`.

## API

The authenticated Hub-owned route is:

- `POST /api/tts/azure-speech`: synthesize speech through Azure AI
  Speech.
- `POST /api/tts/azure-speech` with `include_word_boundaries: true`:
  synthesize speech and return Azure Speech SDK word-boundary timing metadata
  alongside the generated audio.

Both use the standard API-key auth. Speech generation shares the TTS rate
limit. The endpoint is constructed only from the validated configured region:
`https://{region}.tts.speech.microsoft.com/cognitiveservices/v1`. The request
uses `Ocp-Apim-Subscription-Key`, `application/ssml+xml`, and
`X-Microsoft-OutputFormat`; the body is escaped SSML, not an OpenAI JSON body.
The Hub does not request or expose `/cognitiveservices/voices/list`. The
public Microsoft Voice Gallery is a browsing aid, not a region-specific
availability guarantee.

The speech request requires `input` (1–5000 characters), `voice` (native
short-name such as `zh-CN-XiaoxiaoNeural`), and `locale` (such as `zh-CN`).
It supports:

- `style` (optional Azure SSML express-as style; free text is XML-escaped)
- `speed` (0.5–2.0; default 1.0)
- `pitch` and `volume` (-50 to +50 percent; default 0)
- `output_format`: MP3, WAV/RIFF PCM, or raw PCM using explicit Azure format
  values.

The existing binary response remains unchanged unless
`include_word_boundaries: true` is supplied. This opt-in request uses the
Azure Speech SDK against the configured regional Speech resource, subscribes
to synthesis word-boundary events, and returns JSON:

```json
{
  "audio": {
    "content_type": "audio/wav",
    "output_format": "wav",
    "base64": "..."
  },
  "word_boundaries": [
    {
      "text": "你好",
      "text_offset": 0,
      "word_length": 2,
      "audio_offset_ms": 50,
      "duration_ms": 650
    }
  ]
}
```

The SDK's audio bytes are persisted in TTS history as usual; the response
envelope must not be persisted as audio. `X-TTS-History-Id` remains available.
Audio offsets and durations are milliseconds relative to the synthesized
audio. `text_offset` and `word_length` refer to UTF-16 code-unit positions in
the original `input` text, so clients can reconstruct exact source-faithful
captions rather than treating Azure's possibly subword boundary text as
authoritative narration. Word boundaries are synthesis metadata, not ASR
verification. SDK failures use the existing sanitized JSON error contract;
neither input text, key, nor raw upstream error content may enter request logs.

Validate all fields before upstream access. XML-escape both text and attribute
values, do not allow caller-controlled endpoints or headers, and return raw
audio bytes with `Cache-Control: no-store`. Do not persist input text or audio
in request logs; the App's authorized history is owned by
`54-tts-workspace-history.md`.
Request logs may store voice, locale, style, format, speed, pitch, volume,
status, and duration, but never input text or upstream error response bodies.
Do not estimate speech cost.

## Admin and App

- Admin exposes a dedicated Azure AI Speech region and masked key editor in
  the TTS tab, distinct from the shared Azure OpenAI / Foundry endpoint/key.
  The Ping action exchanges the key at the regional
  `https://{region}.api.cognitive.microsoft.com/sts/v1.0/issueToken` endpoint
  using a bodyless POST. It checks authentication without synthesis or
  downloading the voice catalog; the returned token and response body are
  discarded and never displayed or logged. Ping does not guarantee any
  particular voice is available.
- The App TTS page has distinct engine choices: Azure OpenAI / Foundry and
  Azure AI Speech. Each engine has its own model/voice selection and request
  path. Azure AI Speech is unavailable with a clear configuration message
  until region and key are set.
- Azure AI Speech has a plain editable native short-name field, defaulting to
  `zh-CN-XiaoxiaoMultilingualNeural` when switching to this engine. Do not fetch
  a catalog, gate generation on catalog loading, or show datalist suggestions.
  Put an info button beside the Voice label. Hovering or keyboard-focusing it
  shows a tooltip with “Enter an Azure voice short name; availability depends
  on your region.” and a clickable “Browse Microsoft Voice Gallery” link to
  `https://speech.microsoft.com/portal/voicegallery`. Do not show that note or
  link inline beside the input. Locale and style are editable text fields
  without fetched suggestions.
  When a voice begins with a recognizable locale prefix, require its prefix
  to match the entered locale; other valid custom IDs remain usable. Switching
  back to Foundry restores its `alloy` default; saved Azure custom voices
  remain available when reopening the page.
- Its controls expose Azure-supported style, speed, pitch, volume, and output
  format. Do not show Foundry model or `instructions` controls in this mode.
- Persist only safe form preferences locally; authorized history persistence
  is specified separately in `54-tts-workspace-history.md`.

## Verification

Test region validation and Ping token redaction, XML escaping, field
validation, request URL/headers/SSML/format,
binary response handling, upstream errors and input privacy in logs. Admin
tests cover the separate region/key configuration and Ping. App tests cover
engine separation, manual voice selection, locale/style/options, disabled state, and
both request routes.

Update API/auth, overview and architecture documents. Never change or imply
the Foundry TTS protocol as part of this integration.
