# Workspace History Template

Status: Accepted and implemented. This document owns the shared user-visible history
interaction contract for Chat, Image, and TTS. The terminology and action
requirements here are the approved common baseline.

## Ownership

- This document owns common history vocabulary, entry actions, confirmation
  behavior, title behavior, and the reusable history-panel contract.
- [`47-client-history-cloud.md`](./47-client-history-cloud.md) owns Chat and
  Image persistence, synchronization, cache behavior, and image-specific
  byte/thumbnail handling.
- [`54-tts-workspace-history.md`](./54-tts-workspace-history.md) owns TTS
  engine behavior, TTS metadata/audio storage, and TTS-specific API limits.
- [`40-web-admin-clients.md`](./40-web-admin-clients.md) owns Chat and Image
  client/API behavior outside the shared history interactions.
- `web/shared/DESIGN.md` owns the visual tokens and the implementation
  boundary of `HistoryPanel` and `HistoryItem`.

Feature specs may describe only their differences from this contract. They
must link here instead of redefining common actions or copy.

## Shared terminology

Use these canonical English action labels wherever that action is supported:

| Meaning | English label | Chinese label |
| --- | --- | --- |
| Restore an entry into its feature workspace | Resume | 继续 |
| Change a Chat entry's display title | Rename | 重命名 |
| Export a saved Image or TTS output | Download | 下载 |
| Remove one saved entry | Delete | 删除 |

These labels are localized through the existing App i18n dictionary. Do not
use **Open** or **Reload** as History action labels, or **Download audio** /
**Download all** for Image or TTS downloads. Chat does not provide a Download
action; Image and TTS do not provide a Rename action. The History UI has no
bulk-delete action. Internal route names, callback names, or browser mechanics
do not define user-facing terminology.

History controls use the shared i18n keys `common.resume` and
`common.delete`; Chat also uses `common.rename`, while Image and TTS use
`common.download`. Feature-specific history copy remains limited to
descriptions, confirmations, and errors. Unused feature-specific action-label
keys should be removed once no longer referenced. TTS Generate's preview
download also uses `common.download`.

The common row action order is **Resume**, then the supported optional action
(`Rename` for Chat or `Download` for Image/TTS), then **Delete**. Audio
playback controls are media controls, not an alternate history action
vocabulary; a TTS history row does not add a separate Play action.

## Shared panel and entry behavior

- Chat, Image, and TTS use the same `HistoryPanel` frame and `HistoryItem`
  row. The shared base owns the empty state, list shell, and action-row
  placement. It renders no History title/count toolbar or bulk-delete
  control. A feature supplies only its title/metadata content and any
  media-specific leading preview. All three History pages use the same
  spacing, typography, borders, backgrounds, responsive layout, and action
  styling; feature-specific History skins are not allowed.
- Each history is newest-first. The feature section below defines the
  timestamp used to order its entries. Rename never changes the ordering
  timestamp.
- Every entry has a user-visible display title. Chat stores a separately
  editable title; its default is derived from the first user message, and
  Rename changes only that title. Titles are trimmed and capped at 200
  characters. An empty or unchanged Chat title is not committed, and a
  user-renamed title is retained when the entry is later resumed or updated.
  Image and TTS continue to display their prompt/input text and do not add
  separately stored or editable titles.
- Delete always removes only the selected row and its associated stored
  output and browser caches. It requires an explicit confirmation. Apply the
  owning feature's persistence ordering; on a failed mutation, preserve or
  reconcile the entry according to that feature's sync contract and show an
  error rather than silently losing data.
- Resume restores saved content and applicable settings to the existing
  feature workspace. It never submits a new request or regenerates an image
  or speech result, and it does not create or delete a history entry. Feature
  sections define which saved outputs are also restored.
- Image and TTS Download is explicit user action. It exports the saved output
  in the feature-specific format below. Do not fetch large image or audio data
  merely to render a history list. Download failure leaves history unchanged
  and is reported in the owning history panel.
- Entry reads and mutations remain scoped to the authenticated API key.
  Another key's entry id is indistinguishable from a missing entry. No Admin
  history browser is introduced by this shared contract.
- Resetting a generation workspace is not a history mutation. Image and TTS
  use **New** as the single reset action for their form and current preview;
  it must never call Delete implicitly.

## Browser cache

- Chat, Image, and TTS all maintain a browser-side cache of history metadata
  and locally available feature data. The Hub remains the durable source of
  truth; cache layout, synchronization, and feature-specific limits remain in
  specs 47 and 54.
- Cache data is isolated by API-key scope, not merely by browser origin. Use a
  stable, non-secret per-key cache namespace; never persist the Bearer token
  as a cache key or in a history record. Trusted-LAN requests without a token
  use a separate namespace for the server's sentinel key. Switching API keys
  must never show another key's cached history.
- Render a valid cached metadata snapshot without waiting for the network and
  retain it when the Hub is temporarily unavailable. Reconcile it with the
  Hub using the owning feature's sync rules; a successful authoritative
  snapshot removes cache entries no longer present on the Hub.
- Cache media generated in the current browser and media fetched through each
  feature's History behavior. Do not prefetch full-resolution media merely to
  render History: Image thumbnails remain lazy, and TTS audio is fetched only
  on explicit Resume or Download. On a cache miss or invalid cached media,
  fetch and validate the selected output, then backfill the cache.
- A local cache failure must not corrupt Hub history or turn an otherwise
  successful generation into a failed one. Feature data remains retrievable
  from the Hub on a later cache miss.

## Feature-specific contracts

### Chat

- History remains in the Chat workspace's existing history panel; it does not
  gain a separate URL-backed History tab in this proposal.
- The default title is derived from the first user message. Resume selects
  that conversation as the active Chat and restores its visible transcript,
  model/provider, mode, and applicable reasoning settings. It sends no
  request. Future turns follow Chat's existing stateless transcript and
  checkpoint rules.
- Chat order uses `updatedAt` descending. Settled conversation activity
  updates `updatedAt`; Rename does not.
- Chat provides Resume, Rename, and Delete; it does not provide a Download
  action or a Markdown export. Delete removes only that Chat entry and uses
  the shared confirmation pattern. Persistence and cloud-sync details remain
  in spec 47.

### Image

- Image History remains a URL-backed tab at `/app/image/history`, paired with
  Generate at `/app/image`. Direct navigation, refresh, and browser
  back/forward select the matching tab.
- The history row displays the prompt as its title; it does not add a
  separately stored or editable title. Resume restores the prompt and
  compatible generation parameters to Generate and restores the saved image
  set to its preview. It does not call image generation.
- Image order uses `createdAt` descending. A preview/lightbox is a viewing
  control, not a history action label.
- Download exports the saved original image output. A one-image entry
  downloads one file; a multi-image entry directly downloads each original as
  a separate image file. Do not package images in a ZIP/archive. Use
  deterministic, sanitized filenames derived from the title and image index.
  The single history action remains labeled Download.
- Deleting an entry removes its metadata, original blobs, thumbnail caches,
  and any in-flight response that could otherwise repopulate those caches.
  Image loading, thumbnail, lightbox, and cache rules remain in spec 47.

### TTS

- TTS keeps its URL-backed Generate and History tabs at `/app/tts` and
  `/app/tts/history`. Direct navigation, refresh, and browser
  back/forward select the matching tab.
- The history row displays an excerpt of the input text; it does not add a
  separately stored or editable title. Resume returns to Generate with the
  text and compatible engine/model/voice/format/options restored and the saved
  audio loaded into the result player. It does not call a synthesis endpoint.
  Play is available through that player after Resume.
- TTS order uses `createdAt` descending. History metadata reads never fetch
  audio. Resume and Download fetch only the selected entry's audio on demand;
  do not mount a history-list player with an automatic audio request.
- Download saves the original audio bytes with the validated extension and
  MIME type. The action label is Download, not Download audio.
- Delete removes only the selected entry's metadata and audio. Exact storage
  quotas, MIME validation, key isolation, and endpoint contracts remain in
  spec 54.

## Reusable implementation and verification

- Extend the existing `HistoryPanel`/`HistoryItem` base rather than creating
  feature-specific panel shells. Reuse the localized action vocabulary and
  confirmation dialog across Chat, Image, and TTS. Reuse `RenameField` for
  Chat only; Image and TTS do not gain Rename.
- Keep only feature-specific content and behavior outside the shared base:
  Chat transcript metadata, Image previews and image-set download,
  and TTS engine metadata/audio restoration and audio download.
- Tests must pin the supported shared action labels/order, Chat title-only
  rename behavior, row-scoped Delete confirmation/cancellation, failure
  retention, and feature-specific Resume and Download behavior. They must
  verify that no History surface exposes a bulk-delete action, Chat has no
  Download action, Image/TTS have no Rename action, and history-list rendering
  causes no full-resolution Image or TTS audio fetch. Visual tests verify
  matching History panel, row, spacing, and responsive styles across Chat,
  Image, and TTS. Cache tests cover all three histories, offline snapshot use,
  Hub reconciliation, and isolation between API-key namespaces.
