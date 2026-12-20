# Chat Turn Annotations Spec (sources block + inline metrics)

## Problem

The assistant role row carried two hover popouts:

1. a "?" chip listing the web-search source references, and
2. a "?" chip listing the turn metrics (TTFT, decode speed, output tokens).

Both tooltips were clipped at the transcript edge for long lists (spec 41
repositioning pushes only part of the problem away), and a hover tooltip
cannot be hovered into: the source links inside the popout were
effectively unclickable.

## Decisions

### Sources: an inline block above the message, not a popout

- An assistant turn with references renders a small block **inside the
  assistant bubble, between the role row and the message body**: a label
  with the reference count and the list of links.
- The links are always visible and clickable (no hover state):
  `target="_blank" rel="noopener noreferrer"`.
- Link safety is unchanged: only safe public http(s) URLs render as
  anchors; anything else renders as struck-through plain text
  (`.chat-source-unsafe`). The data remains the turn's deduped
  `sources` from the `web_search.completed` frame (spec 22), capped at 50
  entries as before.
- The role-row "?" chip is removed.

### Metrics: inline text in the role row, not a popout

- The role-row "?" chip is replaced by plain inline text in the same row,
  parts joined with ` · `, in plain user-facing wording:

  `First token in 19.32s · Decode 93.5 tok/s`

- Visible parts, in order: first-token latency (`First token in
  <duration>`, when measured) and decode speed (tokens/s preferred, chars/s fallback).
  Output tokens are computed and kept on the metadata but no longer
  displayed. Nothing to hover; the `.chat-meta-line` tooltip styling is
  removed. The text renders smaller than the role label
  (`.chat-meta-inline` pins 10px, against the 12px label inherited from
  the role row).

### Decode speed in agent (Default) mode

- Custom mode already computes decode speed client-side in
  `streamMetrics`: the decode window is first output → stream end.
- Agent mode (`sendAgentChat`) must compute the same from the SSE stream:
  - `ttftMs` = request start → first `output_text.delta` (already done);
  - `decodeTokensPerSecond` = `final_call_output_tokens ÷ final_call_duration_ms × 1000`
    (spec 22). Only when both values of the same-round pair are present in
    the usage frame; otherwise `null` — the whole-turn aggregate
    `output_tokens` is never used here, since it spans planning/search
    rounds outside the window, and on multi-call turns it inflates the
    displayed rate. The bridge-measured `final_call_duration_ms` is the
    wall-clock time of the final model round, including any non-visible
    reasoning, so dividing only that round's tokens by it is comparable to
    the server's per-request generation throughput.
  - `decodeCharsPerSecond` = `accumulated visible chars ÷ client-visible window × 1000`,
    where the client-visible window is `stream end − first delta` (or the
    full stream duration if no text arrives). This is the on-screen text
    appearance rate and, as a display fallback, is always available when
    any text arrived at all;
  - no output at all → both rates stay `null` (and `ttftMs` stays `null`).

## Acceptance

- `ChatTab` renders the sources block before `.chat-content` for assistant
  turns with sources; no role-row button/chip for sources or metrics exists
  anymore.
- Inline metrics show `First token in <duration> · Decode <rate> tok/s`
  (plain wording, no output-token count) for a turn with metadata and render
  nothing when all values are unknown.
- `sendAgentChat` metadata: if the `usage` frame carries the complete
  same-round pair (`final_call_output_tokens` and `final_call_duration_ms`),
  the tok/s decode rate is a positive number; if only one of the two is
  present, the tok/s rate is `null` while `decodeCharsPerSecond` (the
  client-visible window) still reports the appearance rate. The aggregate
  `output_tokens` is never used to derive tok/s, and if there is no text at
  all both rates remain `null`.
- Sidebar: `listHistory()` order is `updatedAt` descending (ties stable);
  no `reorderSessions` API and no drag handle remain (spec 47).
