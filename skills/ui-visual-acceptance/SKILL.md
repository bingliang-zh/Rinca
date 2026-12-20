# UI Visual Acceptance

Use this repo-local acceptance skill after any change to App/Admin typography,
layout, responsive behavior, popovers, JSON viewers, provider settings, or
usage/pricing surfaces.

The owner specification is
[`docs/spec/41-ui-typography-and-visual-acceptance.md`](../../docs/spec/41-ui-typography-and-visual-acceptance.md).
Read it first. Do not duplicate or silently change its tokens in this file.

## Workflow

1. Confirm the owner spec is approved and the implementation is limited to its
   scope. Record any approved exception beside the relevant selector.
2. Run focused tests for changed packages, then build both web clients:

   ```bash
   pnpm --filter @hub/app test
   pnpm --filter @hub/admin test
   pnpm --filter @hub/app exec tsc -b
   pnpm --filter @hub/admin exec tsc -b
   git diff --check
   ```

   If the repository does not expose a command above, use the nearest package
   script and record the substitution; do not hide a failing check. This repo
   does not currently define a formatter check, so `git diff --check` is the
   formatting gate for this workflow.
3. Start or reuse the local server and open each affected route in the browser
   with an authenticated App/Admin session when required.
4. Check these viewports: 1440×900 and 390×844. Use the browser inspector to
   collect computed font sizes for body, nav, label, input, button, tab, table
   data, and provider state badge.
5. Check for text clipping, overlap, unexpected page-level horizontal scroll,
   popovers clipped by the viewport, and flex children that fail to shrink.
6. Check these surfaces when present: App chat, image, video, usage, pricing;
   Admin dashboard, LLM settings, Extra settings, provider settings, JSON
   viewer, and H3 preview.
7. Verify that the App tab has the hub favicon and the Admin tab has the lock
   favicon in both dev and production builds.
8. Record pass/fail evidence in the change review. A failure is blocking unless
   the owner spec is updated and the exception is explicitly approved.

## Required evidence

- command output for tests/build/type checks;
- one desktop and one narrow viewport screenshot for each materially changed
  surface;
- computed-size/overflow observations for the narrow viewport;
- the exact route and viewport for every reported visual issue.

## Stop conditions

Stop and report instead of guessing when a visual issue is caused by an
unresolved design choice, a missing authenticated state, or a browser/runtime
problem that prevents a trustworthy check.
