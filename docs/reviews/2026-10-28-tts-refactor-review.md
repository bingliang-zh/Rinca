# TTS workspace review — 2026-10-28

Scope: all three TTS engines, Generate/History UI, local preferences, request
clients, native server proxies, history persistence/cache, and deployment
contracts. This review does not authorize a protocol rewrite or a deployment.

## Changes implemented with the layout revision

- Extracted `TtsTextInputs.tsx`: one counted multiline input component, with
  Text first and an optional instruction field second. Both fields use one
  header row for the label and right-aligned counter and share equal heights.
  Breeze and instruction-capable Foundry deployments now use the same layout;
  native field names and independent drafts remain intact.
- Centralized instruction binding in `speechInstructionKey`. Native Azure
  Speech and `tts-1`/`tts-1-hd` do not acquire unsupported JSON instructions.
- Fixed preview metadata changing when the editable engine/voice/format changed.
  Preview metadata now captures the generated request or resumed history entry.
- Made advanced-default restoration engine-scoped. Moving instructions into the
  main input area must not leave a hidden advanced reset that erases them.
- Added contextual help for the three read-only Breeze service facts.
  Model/checkpoint selection happens at service startup, S0 is an internal
  speaker tag, and the native endpoint fixes the raw PCM output format.

No backend route, schema, authentication, deployment topology, or wire protocol
changed in this revision. The existing architecture diagrams still apply.

## Refactor follow-up — completed locally

The user approved implementing the review findings. Specs 52, 54 and 57 and
the project architecture diagram were updated with this follow-up.

### P1 — Shared browser PCM playback: resolved

`ttsAudio.ts` replaces the Breeze-only wrapper. Explicit PCM descriptors and
one browser WAV-container path now cover generation and Resume for all three
engines. Encoded formats are unchanged. API/history/cache bytes remain native;
only browser preview downloads use WAV for raw PCM. Empty, oversized and
truncated PCM are rejected before preview publication.

### P2 — Explicit deployment capabilities: resolved

`server/src/ttsCatalog.ts` owns family declarations and capabilities.
Admin exposes a family selector per deployment, persisted as a bounded JSON
map in the existing service-config table. `/api/extra` retains its string model
list and adds exact-ID capabilities used by the App and server validation.

Migration: custom aliases must be assigned their real model family in Admin
to enable instructions and preset voices. Only exact built-in IDs get implicit
defaults; unknown aliases still allow manual voice entry. Unsupported nonempty
instructions are rejected before upstream access, not silently dropped.

### P2 — Request construction and session lifecycle: resolved

`ttsRequest.ts` builds a discriminated union of independent native requests
and restores engine-scoped history preferences. `useTtsSession.ts` owns the
immutable preview, busy/error state, AbortController and URL lifecycle.
New/reset, key changes, unmount and superseding operations invalidate old
results, including asynchronous PCM conversion. URLs have one cleanup owner.
The browser abort does not promise upstream synthesis cancellation.

Known incompatible built-in voices still fall back when model families change;
manually typed custom voice names are no longer erased on each keystroke.
Oversized retained text cannot be submitted after switching input limits.

### P3 — Provider-neutral result type: resolved within scope

All three server engines use `SpeechSynthesisResult` from `ttsTypes.ts`,
including its optional word-boundary extension. Breeze no longer depends on
Azure's result type. The common browser PCM descriptor is centralized.
Provider-native request validation and format catalogs remain separate:
their supported ranges and wire contracts differ, so this change deliberately
does not introduce a universal provider request or cross-layer constants module.

## Refactor verification

- Focused regression coverage includes native request-field isolation,
  conservative alias capabilities, Admin family persistence/prototype-like IDs,
  all three engines' generation/Resume PCM previews, signal forwarding,
  stale success/error/conversion suppression and URL cleanup.
- `pnpm test` — server 795 passed / 9 skipped, Pi agent 375 passed,
  Admin 215 passed, App 452 passed; root lint and script checks passed.
- `pnpm build` — passed, including lint and TypeScript checks.
- All 23 Mermaid blocks in tracked and newly added Markdown were extracted
  and rendered headlessly with Mermaid CLI; generated assets remain outside
  the repository.
- Local Chrome used the built App/Admin, an isolated Hub database and synthetic
  one-second 24 kHz mono PCM fixtures. All three engines' Generate and Resume
  previews reached `readyState=4`, duration 1 second, with WAV preview filenames.
  Breeze playback advanced with no media error. Exactly three synthesis
  requests occurred across all Generate/Resume checks.
- All three native history audio responses remained 48,000-byte PCM, not RIFF.
  A Foundry History Download also produced a 48,000-byte `.pcm` file.
- The custom `narrator` alias declared as `gpt-4o-mini-tts` showed one main
  instruction field; `legacy` declared as `tts-1` and native Azure Speech hid
  it. Admin displayed the stored family selectors. Desktop textareas retained
  equal 119-pixel heights, title-row counters and no horizontal overflow.
- This was a local synthetic E2E check, not a live cloud-synthesis acceptance
  test. No real cloud credentials or external synthesis service were used.
  No deployment, version/tag update, commit or push was performed.
- Logs, local fixtures and proof screenshot are outside the repository:
  `../tmp/breeze-research/refactor-*` and `tts-refactor-verified.jpg`.

## Earlier layout-revision verification

- Red-to-green targeted tests:
  `pnpm --filter @hub/app exec vitest run src/SpeechPage.test.tsx src/speechForm.test.ts`
  — 25 passed after 9 expected pre-implementation failures.
- `pnpm test` — server 792 passed / 9 skipped, Pi agent 375 passed,
  Admin 213 passed, App 423 passed; root lint and script checks passed.
- `pnpm build` — passed, including lint and TypeScript checks.
- Local Chrome against the built App and an isolated local Hub database:
  Breeze Text precedes instruction; collapsed desktop textareas measured
  114.25/114.25 pixels, expanded Foundry textareas 84/84 pixels.
  At 390×844, expanded Breeze textareas measured 84/84 pixels; both counters
  stayed on the title row at the right, with no horizontal overflow.
  `gpt-4o-mini-tts` shows one main instruction area, while `tts-1` and native
  Azure Speech hide it. The viewport override was reset afterward.
- No synthesis requests were made during this layout-only browser check;
  the previously accepted Matrix/Rebecca deployment was not changed.
- Logs and screenshot are outside the repository in
  `../tmp/breeze-research/revision-*.log` and `tts-inputs-revised.jpg`.
