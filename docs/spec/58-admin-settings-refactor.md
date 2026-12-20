# Admin settings, lightweight Ping, and refresh lifecycle

Status: approved through the Admin refactor discussion.

This document owns the new Admin settings/refresh contract. Spec 40 retains
navigation and visual layout ownership; spec 46 retains the shared usage template.

## Settings

- Provider identities come only from `providerTypes.ts`. Exhaustive mappings
  select connection, subscription, or endpoint-manager templates and provider
  functions. No default provider or blank settings fallback is allowed.
- Azure LLM and Extra Azure / Foundry have independent endpoints and credentials.
  Existing installations copy the old shared connection into Azure LLM once,
  including an explicitly empty connection. Later updates never propagate
  between the two. Secrets are never returned in Admin read responses.
- Azure LLM settings also own `azureLlmModels`, an ordered array of exact model
  IDs, edited as comma-separated IDs in its connection dialog. Persist it in
  `service_config`, return it as `azureLlm.models`, and invalidate Azure catalog
  caching when it changes. Omitted patches preserve it; an explicit empty array
  clears it. Existing settings without this array default to an empty list.
  Model records and their capabilities are resolved from upstream as specified
  in `12-target-provider-routing.md`; this field does not edit capability facts.
  Accept at most 1000 nonempty IDs of at most 512 characters each; reject invalid
  values rather than silently truncating the configured list.
- Retain the single Extra Apply action. Start with an empty
  `DeepPartial<Settings>` changed-settings object, submit only changed fields,
  and update only the submitted portion of the saved baseline. Saving failures
  retain drafts. Fields changed again during a save must not be discarded.
- Recursively diff and merge plain data objects; arrays replace atomically.
  Omission preserves a field. Null is accepted only by explicitly nullable
  fields. Reverting a value removes its patch and empty ancestors. Reject
  unknown fields and unsafe object paths. Secret preserve/replace/clear
  semantics remain explicit; display masks are never credential values.
- Confirm before discarding dirty page or settings-dialog drafts. Cancelling
  stays in place. Navigation includes browser back/forward; refresh/close uses
  the browser's native beforeunload confirmation. LLM/Extra tab changes preserve
  drafts without confirmation. Successful saves reset only acknowledged changes.

## Ping

- Replace the Admin Detect/Verify controls with one lightweight Ping action.
  Ping checks real connectivity and credentials, refreshes applicable model
  catalogs/capabilities, and never sends a text, image, speech, or workflow
  generation request. A successful catalog check does not certify inference.
- Use a shared typed result interface with canonical provider identity,
  target, outcome, checked time, duration, and bounded, secret-free detail.
  Self-host targets report individually. Draft checks do not save settings.
- Azure LLM Ping must actually contact its configured endpoint; configuration
  presence alone is not success. Extra providers retain their native lightweight
  health/authentication checks. Deep inference testing belongs to preflight.
- Historical Detect APIs may remain for existing callers. Provider Verify HTTP endpoints are removed; preflight is the explicit deep inference workflow. Self-host endpoint routes live under `/admin/api/providers/self-host/endpoints`.

## Refresh and UI primitives

- Latest query wins, including changed page/filter and component disposal.
  Same-query refreshes are single-flight with at most one trailing refresh.
  Hidden pages stop periodic work; becoming visible triggers revalidation.
- Read failures retain successful data. A common LED based on the existing
  Provider indicator shows success, stale-warning, no-data failure, or unknown.
  Hover and keyboard focus expose one or two short detail sentences. Do not
  reintroduce lamps in API-key permission cards.
- Modal focus entry, trapping, restoration, and topmost-only Escape belong in
  the shared Modal. Verify both SPAs. Layout and Dashboard consume one runtime
  health context, with unknown/loading/failure distinct from confirmed modes.
- Usage has an independent consumer of shared UsageView, no provider timestamp,
  provider discovery, or subscription effects. API-key creation is single-flight.
- Preserve the approved provider order, typography, 608px key modal, and
  responsive behavior. Only remove demonstrably ineffective/redundant CSS;
  broader CSS architecture work is deferred.
- Expensive browser layout/interaction regressions are opt-in, disabled for
  ordinary tests. The full UI command explicitly enables them; startup and
  assertion failures then fail the command, never silently skip.

## Verification

Cover deep patches/reverts/arrays, unsafe fields, save failures and edits during
save, independent Azure migration, non-generating provider Ping, dirty navigation,
stacked dialog focus, duplicate creation, delayed/out-of-order reads, coalesced
refresh, stale LEDs, provider/template exhaustiveness, and cold Usage navigation.
Run both web builds and relevant server/SPA tests. Full opt-in browser checks
cover small/large widths, long names/status badges, key-modal actions, tab draft
retention, and modal keyboard behavior using isolated fixtures without paid jobs.
