# Chat Markdown Rendering Spec

Status: APPROVED — 2026-08-19

This document owns the user-app Chat message display mode. The Chat API,
message history storage, and streaming wire format remain owned by the existing
client and API specs.

## Scope and decisions

- The Chat and Agent pages share one global, accessible display toggle. It
  applies to user and assistant prose across both surfaces rather than being
  configured per message. Agent tool activity, artifacts and attachments keep
  their existing presentation.
- The display control is a compact MUI `Switch` floating at the bottom-right.
  Its thumb displays `TXT` in Raw mode and `MD` in Markdown mode; the track and
  thumb use the app's CSS theme variables rather than image assets or fixed
  palette colors. The track remains a neutral panel surface while the selected
  circular thumb receives the current accent color. The native switch input
  exposes a localized accessible name and the current mode through its checked
  state.
- The display control is removed from the model/system Chat controls. It is a
  floating control anchored to the bottom-right of the Chat message viewport,
  remains visible while that viewport scrolls, and reserves bottom/right safe
  space so it does not obscure message content or the composer. At narrow
  widths it remains usable without page-level horizontal overflow and respects
  device safe-area insets.
- The default is raw text, preserving the current behavior. Raw mode renders
  the string as text, preserves line breaks, and never interprets HTML or
  Markdown syntax.
- When enabled, Markdown mode renders user and assistant text with
  `react-markdown`, `remark-gfm`, and `rehype-sanitize`. Raw HTML is skipped and
  unsafe URLs/elements must not become executable DOM. Images attached to a
  message remain ordinary attachment previews and are not changed by the
  toggle.
- The toggle state is kept in the Chat context so it is shared across Chat and
  Agent, including subviews/remounts during the app session, and is persisted
  in localStorage for the browser. Missing or invalid storage values resolve
  to the raw default.
- Switching display mode changes presentation only. It must not mutate the
  stored turn content, Chat history, request bodies, streaming callbacks, or
  attachments.
- User-facing labels and accessible names are localized through `dict.json` in
  both English and Chinese.

## App appearance

This section owns the user-app appearance choice because the Chat message
surface must share the same light/dark variables as the rest of the app. The
admin app and shared component behavior are not changed by this preference.

- The user app exposes an accessible Light/Dark toggle beside the existing
  accent-color cycle in the top bar. Its visible label, accessible name, and
  title are localized.
- The appearance preference is persisted under one app-local localStorage key
  with `light` and `dark` values. A valid explicit value always wins. When no
  explicit value exists, the initial choice follows
  `prefers-color-scheme`; if that browser hint is unavailable, the existing
  dark appearance remains the fallback. System changes after initialization do
  not override an explicit or initialized app choice.
- Applying the choice updates the document theme marker/color scheme and the
  app-local CSS variables consumed by the complete user app, including Chat
  user and assistant message content backgrounds. Message surfaces must use
  those variables and must not hard-code a white background.
- The existing accent preset cycle and its persistence remain unchanged; the
  appearance toggle is an adjacent, independent top-bar control.

## Security and rendering constraints

- Do not use `dangerouslySetInnerHTML` or a hand-written Markdown-to-HTML
  converter.
- Keep `react-markdown`'s safe React rendering, explicitly enable GFM through
  `remark-gfm`, and run the rendered tree through `rehype-sanitize` with raw
  HTML disabled.
- The implementation must preserve the default raw path so untrusted model
  output is inert when the toggle is off as well as when it is on.

## Acceptance tests (mock-only)

- The default Chat context state is raw mode, and a stored `true` value enables
  Markdown mode without contacting a real API.
- The switch exposes Raw/Markdown states, keyboard/focus behavior, and a
  localized accessible name; toggling it updates all message renderers
  together and persists the selected mode.
- The floating control has the Chat viewport bottom-right placement contract,
  including responsive safe spacing and no composer overlap.
- The Agent transcript exposes the same floating control and renders user and
  assistant prose according to the shared preference.
- Raw mode preserves Markdown markers as text.
- Markdown mode renders headings, emphasis, fenced code, and GFM tables from
  a fixture turn.
- Markdown mode does not render a fixture `<script>` tag or a `javascript:` URL.
- Switching modes leaves the fixture turn content and attachment data unchanged.
- Appearance tests cover system fallback, persistence, explicit override, and
  document/CSS-variable application. Chat style checks prove user and
  assistant content backgrounds use theme variables rather than fixed white.
- Appearance and display controls expose the expected translated English and
  Chinese labels.
- Component verification uses mocked config/chat data and mocked network
  boundaries only; no provider, API key, or upstream request is required.

## Visual acceptance

The changed Chat surface is checked at 1440×900 and 390×844. The toggle remains
visible and accessible without causing page-level horizontal overflow, and both
raw and Markdown modes receive screenshots from the same mock conversation.
