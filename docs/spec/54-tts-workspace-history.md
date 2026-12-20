# TTS Workspace and History

Status: Accepted. This document owns TTS-specific workspace, engine, and
history storage/API behavior. The shared history navigation and
Resume/Download/row-scoped Delete interaction contract is owned by
[`49-workspace-history-template.md`](./49-workspace-history-template.md).
Breeze-specific engine and deployment contracts are owned by
[`57-breeze-tts.md`](./57-breeze-tts.md). Other engine request/voice contracts remain in `52-foundry-media-catalogs.md` and
`53-azure-ai-speech.md`; shared visual rules remain in `web/shared/DESIGN.md`.

## Navigation and workspace

The TTS Generate/History routes and shared history navigation behavior are
defined in spec 49. TTS-specific generation-form layout and engine behavior
remain below.

TARGET: Label the Generate tab **TTS** in the App. The form's primary submit
button remains **Generate**.

TARGET: Follow the canonical topbar → full-width shared `SquareTabs` →
`.page-body` template. The Generate workspace fills the available width and
uses the Image page's responsive two-column pattern: result/player preview
on the left; text plus controls on the right. On desktop, only the form fills
the available page-body height at rest; the left player panel remains compact
and top-aligned. The text input takes the remaining control-column space.
When expanded controls or a short viewport need more
height, `.page-body` remains the only scrolling surface, without clipping
controls or adding nested scrolling. On mobile, a compact preview precedes
text and controls in one naturally scrolling column. Use shared square
controls, design tokens, setting-row alignment, and English/Chinese
localization. Before generation, the left panel shows only an inactive native
audio player with no source, not an empty-state message or tall placeholder.

TARGET: The App topbar already names the page, so neither desktop block has
another header. Remove the preview eyebrow/title ("Generated result" / "Your
audio"), the form eyebrow/title/description ("Audio tools" / "Text to speech"
/ the engine explanation), and their decorative ready/unavailable status
badges. The left block contains only the inactive player before generation.
After generation it shows the audio player, the exact submitted text as a
readable transcript beneath the player, concise engine/voice/format metadata,
and a Download action. Do not show a preview Clear button. The transcript
stays visible during playback but does not claim word-level timing: neither
synthesis route returns alignment timestamps. Editing the form after
generation does not change the displayed transcript; New resets the form and
removes the preview and transcript. Keep the functional Azure/Foundry unavailable
explanation inline near the engine selector, not as a block heading. The
expanded parameters need no repeated section title: the More/Fewer toggle
names them, with Restore defaults alongside it when expanded.

TARGET: Match Image Generate's form composition, not the current TTS
two-column options grid. The right block starts with a full-width, growing
multiline Text field. Its label and character count share one header row:
label on the left, count on the right; never place the count below the field.
When the selected engine/model supports natural-language voice instructions,
reuse one shared input component directly below Text, outside More parameters.
Text and instructions split the growing input area equally (1:1), including
expanded controls and mobile. Breeze binds this field to `breeze_instruction`
and labels it Voice design instruction; supported Foundry models bind it to
`instructions` and label it Voice instructions. Keep these values independent
across engine switches. `tts-1`/`tts-1-hd` and native Azure AI Speech hide the
instruction field and never submit its value. All multiline input counters use
the same header-row layout; there is no duplicate advanced instruction field.
Below it, one vertical stack of right-packed setting rows shows Engine,
Foundry model (only for Foundry), Voice, and Output format in that order.
Breeze's fixed model/speaker/format facts use only the Engine help control
defined in spec 57, not separate setting rows.
Every ordinary setting row uses the Image row geometry: uppercase muted
caption immediately left of the control with a 12px gap; a 120–240px
right-aligned control gate; the caption/control pair wraps without horizontal
overflow on narrow widths. Voice hints and compatibility warnings stay
associated with the control without widening the gate. Azure AI Speech Voice
help follows the tooltip contract in spec 53 and is not shown inline beside
the field.
More/Fewer parameters is a ghost button on its own row, followed when
expanded by the same right-packed vertical rows for Speed and Azure Locale,
Style, Pitch, and Volume. The bottom toolbar
has no history-privacy note and keeps New / Generate grouped on the right
at both desktop and mobile widths, matching
the Image action hierarchy. Expanding parameters lets the text field shrink
to a usable minimum while still absorbing available height, including for Breeze;
it must not leave surplus blank space above the bottom actions. It never creates
a second scroll area.

Visual acceptance sketch (desktop; the tab bar and topbar remain shared):

```text
┌──────────── preview ────────────┐  ┌──────────── form ─────────────────┐
│ [inactive audio player]         │  │ TEXT                              │
└─────────────────────────────────┘  │ [multiline input grows to fill]  │
                                     │                         0 / 5000 │
After generation:                    │             ENGINE [         ]    │
┌──────────── preview ────────────┐  │              MODEL [         ]    │
│ [audio player]                  │  │              VOICE [         ]    │
│ submitted transcript            │  │      OUTPUT FORMAT [         ]    │
│ model · voice · format          │  │ [More parameters]                 │
│ [Download]                      │  │                      [New] [Go]   │
└─────────────────────────────────┘  └───────────────────────────────────┘
```

The text field is primary. Engine and the selected engine's configurable
model, voice, and output-format controls stay visible. A collapsible
More parameters section contains speed and only controls supported by the
selected engine/model: Breeze CFG
and seed; Azure AI Speech locale, style, pitch, and volume.
Azure voice, locale, and style are manual text fields with no catalog request.
When a voice ID contains a recognizable locale prefix and it differs from the
entered locale, require an explicit correction rather than silently changing
either. Show character counts by the text field, actual defaults, and a
Restore defaults action for the active engine's advanced parameters only.
It must not clear the main instruction field or another engine's preferences.
A missing Azure AI Speech
region/key retains the unavailable state and disables generation; its
configuration lives in Admin, not `.env`.

TARGET: A successful result appears in a compact audio preview with Play and
Download only. Do not show a preview Clear button. New resets the current
text, options, and preview without deleting history. A failed request keeps
the input for retry.

Preview transcript and engine/model/voice/format metadata are a snapshot of the
successful request or resumed entry, not the current editable form. Switching
engines or editing controls must never relabel already-generated audio.

## Request and preview lifecycle

Keep per-engine native request builders separate from workspace rendering.
Each builder selects only that engine's fields, output descriptor and public
route. No engine falls back to another provider, and no unified wire format or
server-side transcoding is introduced. Restore history options with an
engine-scoped pure helper; resuming one engine must not erase another engine's
instruction/advanced preferences. Existing engine-switch voice defaults remain.

One session hook owns the in-flight request, immutable preview result,
busy/error state, and object URL. A newer operation, New, key change, or unmount
invalidates prior results and aborts cancellable requests. Late network or PCM
conversion completions must not create a URL or restore old audio/errors.
Revoke each URL once when replaced/reset/unmounted; an aborted browser request
does not promise cancellation of already-started upstream synthesis/history.

All current engines' raw PCM contracts are mono 24000 Hz s16le. A shared
browser-only audio helper wraps PCM as WAV for generation and history Resume,
and uses `.wav` for preview downloads. Leave MP3/WAV/other encoded audio
unchanged. API responses, cached native blobs and History Download remain
byte-identical native audio, with their original format and extension.
Reject empty, oversized or truncated PCM before publishing a browser preview.
The PCM descriptor is explicit (rate, channel count, sample encoding), not
inferred from a MIME string alone.

## Implementation and verification plan for the visual revision

1. Add focused DOM/source-style tests for header removal, the TTS tab label,
   form field order, the Voice info tooltip, the absence of the privacy note
   and preview Clear action, the one-column right-packed rows, and the
   expanded conditional controls. Assert that Image and TTS form columns fill
   desktop height while their previews remain compact.
2. Update `SpeechPage.tsx` and the scoped Image/TTS layout rules in
   `web/app/src/index.css`. Reuse the established Image setting-row geometry
   rather than introducing a new grid. Implement the TTS history actions and
   IndexedDB cache in `TtsHistoryPanel.tsx`/`ttsHistory.ts`, following the
   shared History contract in spec 49. Set the localized TTS tab label to TTS,
   remove the unused privacy-note and preview Clear strings if no longer
   referenced, and keep unavailable and voice-warning copy. Do not change
   synthesis protocol behavior.
3. Verify desktop at the normal viewport and a short viewport: the right form
   reaches the page-body bottom while the left stays content-sized, and the
   page body alone scrolls when advanced controls expand. Verify mobile at and below the
   768px breakpoint: preview first, controls readable with no horizontal
   overflow, no forced full-height empty card.
4. Run focused Chat/Image/TTS History tests and Speech/Image layout tests,
   design/i18n lint, then the app build. Capture before/after screenshots on
   the Desktop and use the browser to check both engines, More/Fewer,
   disabled/unavailable state, result actions, TTS cache behavior, and
   Generate↔History navigation. The separate preview deployment keeps
   existing preview data and never refreshes it from production.

## History and lazy audio

TARGET: Successful synthesis from any TTS engine creates an API-key-scoped,
durable history entry with text, engine, applicable non-secret parameters,
creation time, output format, and audio bytes. It survives refresh and is
available on another device with the same key. The History row displays an
excerpt of the input text; it does not store a separate or editable title.
Do not put credentials or audio bytes in metadata responses or request logs;
input text is stored only in the authorized history entry, not in logs.
Failed synthesis creates no entry.

TARGET: TTS History follows the shared History template and action contract in
spec 49, including its visual styling. TTS History must use the same panel,
row, spacing, typography, borders, backgrounds, responsive layout, and action
styling as Chat and Image; do not add TTS-specific History CSS. Resume restores
the saved text, compatible options, and audio into the Generate workspace
without calling a synthesis endpoint. The History list reads metadata only;
Resume and Download use the selected audio on explicit user action. Do not
prefetch audio or mount a history-list player whose source downloads
automatically. The Generate result player is the playback control. New resets
the Generate workspace without deleting a history entry. Delete removes only
the selected entry's audio bytes together with its metadata; TTS History has
no bulk-delete action.

TARGET: Cache the TTS metadata snapshot and audio in browser storage as part of
the shared cache contract in spec 49. Keep TTS metadata and audio in IndexedDB,
partitioned by the non-secret namespace for the active API-key scope. Store
metadata separately from audio blobs; never embed audio bytes in metadata
records. A successful History list response replaces the cached metadata
snapshot and evicts cached audio for entries no longer present. If the list
request fails, retain and render the valid cached metadata.

TARGET: Cache the generated audio response under its persisted entry id from
`X-TTS-History-Id`. Resume and Download read a valid cached audio blob first;
on a miss or invalid cached blob, fetch only that selected entry's audio,
validate it, and backfill the cache. History list rendering remains metadata
only and never fetches all audio. Row Delete calls the server first, then
removes only that entry's metadata and audio from the browser cache. Ignore
late audio reads after deletion so they cannot restore stale cache data. A
browser storage/quota failure must not fail synthesis or server history
operations; use the Hub on a later cache miss.

TARGET: Add authenticated, API-key-scoped metadata list, audio GET, individual
delete endpoints under `/api/tts/history`. Validate entry ownership,
metadata bounds, MIME/format, and audio size; commit each successful
generation's metadata and bytes together before reporting success. Missing
entries/audio return 404. Storage schema and exact limits are defined with
implementation in `02-storage-db-schema.md`; never expose another key's
history.

The API contract is:

| Method and path | Result |
| --- | --- |
| `GET /api/tts/history` | `{ entries: [...] }`, newest first; metadata only, never audio bytes. |
| `GET /api/tts/history/:entryId` | The selected metadata entry only; 404 for missing or other-key ids. |
| `GET /api/tts/history/:entryId/audio` | Selected audio bytes; Resume/Download use this on a cache miss. |
| `DELETE /api/tts/history/:entryId` | `{ removed: true }`; an unknown or other-key id returns 404. |

Each list entry contains `id`, `createdAt` (Unix milliseconds), `engine`
(`foundry`, `azure-speech`, or `breeze`), `model`, full `input`, `voice`,
`outputFormat`, `contentType`, `audioBytes`, and a `parameters` object of
non-secret synthesis options. It does not contain an audio/base64/blob field.
History IDs are server-generated UUIDs. Every route is Bearer API-key
authenticated and all SQL reads and mutations include that key id; an id owned
by another key is indistinguishable from a missing id.
All successful synthesis POST routes return the persisted entry id in the
`X-TTS-History-Id` response header. This lets the App fetch that exact entry
from the metadata endpoint without changing either synthesis response body.
The header is exposed to browser clients through CORS.

Fixed limits: Foundry and Breeze input text is at most 4,096 Unicode code units and Azure
AI Speech input text is at most 5,000 Unicode code units, matching their
existing engine request contracts; the history writer enforces the selected
engine's limit. One audio object is at most 64 MiB; one API key may retain at
most 500 entries and 512 MiB of audio in total. Entries are not evicted
automatically. An audio object over 64 MiB returns 413
`tts_history_audio_too_large`; an entry-count or aggregate
quota overflow returns 507 `tts_history_quota_exceeded`. Both fail the
synthesis request rather than return an unpersisted success. Invalid engine,
format, metadata, empty audio, or non-audio MIME also fails closed and writes
nothing. The accepted output formats are Foundry `mp3`, `wav`, `opus`, `aac`,
`flac`, and `pcm`, and Azure AI Speech `mp3`, `wav`, and `pcm`. Persist only
audio MIME types consistent with the selected format; if the upstream gives
`application/octet-stream`, infer the canonical audio MIME from the validated
format. Credentials and request-log metadata never include stored history
text or audio.

Synthesis remains on the existing media POST routes. After a successful
upstream synthesis, the server must insert metadata and audio in one SQLite
transaction before returning audio success. If storage fails, rollback and
return a JSON error instead of the generated audio. Failed upstream synthesis
must not attempt a history insert. Audio GET returns only the selected
entry's bytes with `Cache-Control: no-store`, `X-Content-Type-Options:
nosniff`, and an exact `Content-Length`; the client may use that response for
playback or an explicit download. `no-store` disables the browser's implicit
HTTP cache; it does not prevent the App from writing the validated blob to its
explicit IndexedDB history cache. Metadata list and delete responses never
fetch or include audio.

## Verification

Cover direct routes/back/forward, TTS tab labeling, responsive layout,
conditional controls, New and shared Resume/Download/row-scoped Delete
semantics, missing configuration, both engine history writes, key isolation,
atomic failure, deletion, and lazy audio. Visiting History transfers no audio
bytes; Resume and Download use only the selected entry. Test cached metadata
rendering and server reconciliation, generation audio caching, cache-first
Resume/Download, cache repair on a miss or invalid blob, key isolation, and
cache eviction after Delete. Cache failures must leave the server-backed
history usable.
