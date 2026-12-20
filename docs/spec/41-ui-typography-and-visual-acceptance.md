# UI Typography and Visual Acceptance Spec

Status: IMPLEMENTED — accepted on 2026-08-09

This document owns the shared typography scale, responsive text rules, favicon
direction, and browser-based acceptance criteria for the user App and Admin
web clients. Other UI specs should reference this document rather than define
their own font sizes.

## Scope

The implementation will cover:

- `web/shared/src/styles.css`
- `web/app/src/index.css`
- `web/admin/src/index.css`
- the App and Admin document icons

This is a visual/readability change. It does not change API contracts, copy,
provider state semantics, or authorization behavior.

## Design goals

1. Make ordinary text readable at the default browser zoom without making the
   dense provider and usage surfaces feel oversized.
2. Use one named type scale across shared, App, and Admin components.
3. Keep technical data visually distinct with the existing monospace face, but
   do not use tiny text as the primary way to create density.
4. Preserve a clean responsive layout at desktop and narrow mobile widths.
5. Make the App and Admin tabs recognizable before the page content loads.

## Proposed typography tokens

The following values are the proposed target scale. They should be defined in
shared CSS and reused by both clients instead of repeating pixel literals.

| Token | Size | Intended use |
| --- | ---: | --- |
| `--font-body` | 14px | body copy, navigation, ordinary controls |
| `--font-control` | 14px | input, select, textarea, menu item |
| `--font-data` | 12px | table cells, model ids, URLs, technical values |
| `--font-label` | 11px | form labels, table headers, compact labels |
| `--font-meta` | 11px | timestamps, helper text, secondary metadata |
| `--font-button` | 12px | buttons, tabs, status actions |
| `--font-section` | 13px | section headings and provider names |
| `--font-title` | 14px | page and top-bar titles |
| `--font-number` | 24px | usage/stat numbers |
| `--font-usage-number` | 20px | inline usage request count and success-rate pairs |
| `--font-usage-rate` | 14px | inline usage separator and success-rate text |
| `--font-glyph` | 10px | decorative glyphs and non-semantic indicators only |

Proposed line heights:

- body and controls: `1.5`
- data and labels: `1.45`
- page/section titles: `1.3`

The global base is therefore 14px. A 9px or 10px value must not be used for
readable content, status meaning, or an action label. Any exception must be a
non-semantic decorative glyph or be explicitly documented next to the rule.

## Component mapping

- Global body, sidebar links, login copy: `--font-body`.
- Form controls and selectable options: `--font-control`.
- Buttons and tabs: `--font-button`; small buttons may reduce spacing, not text
  below 11px.
- Form labels, table headings, provider state labels: `--font-label`.
- Table/model/endpoint values: `--font-data`.
- Timestamps, hints, URLs shown as secondary context: `--font-meta`.
- Page titles: `--font-title`; section headings: `--font-section`.
- Standalone stat values: `--font-number`; inline usage request count and
  success-rate pairs: `--font-usage-number` so the combined metric remains
  compact without shrinking the other cards.
- Status dots, icons, and decorative marks may use `--font-glyph`, but their
  accessible label must remain available to assistive technology.

The App and Admin may use different colors and spacing, but not different
readability thresholds for equivalent components.

## Responsive rules

- At 1440px × 900px, columns may remain dense but text must not wrap inside a
  status badge, button, or primary provider label.
- At 390px × 844px, the page itself must not horizontally overflow.
- Wide tables and JSON/model lists may scroll inside their own bounded wrapper;
  they must not widen the page or push neighboring controls off-screen.
- Flex children containing text must use `min-width: 0`; long values must use
  ellipsis or an intentional wrap rule.
- A tooltip or popover must remain inside the viewport or reposition before it
  is clipped.
- On desktop, Chat fills its available content body, keeps a 480px minimum
  message surface, and groups composer tools and Send in one footer row.
- The App/Admin desktop shell may use one viewport-height layout with an
  internally scrolling content body; mobile must return to document scrolling
  so browser and safe-area behavior remain native.
- Responsive changes should alter layout/spacing before reducing readable text.

## Favicon direction

Both documents use an SVG favicon with a dark blue background and a shared
rounded-square silhouette:

- App: mint hub nodes and connecting paths, representing the proxy hub and
  request routing.
- Admin: amber lock, representing protected configuration and credentials.

The icons must be imported as build assets by each entrypoint. They must not be
loaded from an ignored `public/` directory or fetched at runtime.

## Acceptance standard

The visual acceptance workflow is kept in
[`skills/ui-visual-acceptance/SKILL.md`](../../skills/ui-visual-acceptance/SKILL.md).
At minimum, an implementation is accepted only when:

1. Shared, App, and Admin tests pass.
2. App and Admin TypeScript builds pass.
3. `git diff --check` passes.
4. At 1440px × 900px, the computed sizes of body text, navigation, labels,
   controls, buttons, tabs, table data, and state badges match the mapping
   above; no text is clipped or overlaps an adjacent control.
5. At 390px × 844px, `document.documentElement.scrollWidth` is no greater than
   `document.documentElement.clientWidth`, except for intentionally scrollable
   inner data wrappers.
6. The usage/pricing screens, provider status, LLM settings, Extra settings,
   JSON viewer, and ComfyUI preview are visually checked at both widths.
7. App and Admin expose different SVG favicons and both are present in the
   production web bundles.

## Resolved decisions

- Use 14px global body text. The surfaces remain information-dense through
  spacing and layout rather than sub-11px text.
- Keep technical data at 12px so model ids, URLs, and usage tables remain
  scannable without expanding every data surface.
- Use the hub/lock favicon pair: hub nodes for App and an amber lock for Admin.
