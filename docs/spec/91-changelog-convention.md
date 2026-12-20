# Changelog Convention

Status: IMPLEMENTED 2026-09-20 — the single ruleset for every `app-metadata.json`
changelog entry. The Release Workflow (AGENTS.md "Release Workflow" step 2)
points here.

## Shape

`app-metadata.json` keeps `changelog` as an array, newest first. Each entry:

```json
{
  "version": "0.8.13",
  "date": "2026-09-20",
  "title": "…release theme, short…",
  "changes": ["…", "…"]
}
```

- `version` is the stable `X.Y.Z` only — never a preview/`-preview.*` string.
- `date` is the release day, `YYYY-MM-DD` (release-commit day, not merge day).
- `title` names the release theme in ≤ 80 chars: a compact noun phrase that
  covers the headline changes (e.g. "ComfyUI page rework, model-store refresh,
  and usage scatter cap"). Fat releases may use "A and B" form.

## entries

- Cover all user-visible changes since the previous stable tag (API, pages,
  behavior, storage/migration, deployment tooling users care about). Multiple
  thematic commits usually fold into one entry per user-visible outcome.
- 1–6 entries per release. One sub-item per user-visible outcome, not per commit.
- Each entry is one or two sentences, target ≤ 200 chars (hard max 340 chars,
  the historical ceiling). Start with a past-tense verb: Added / Fixed /
  Removed / Made / Moved / Improved / Capped / Kept.
- Each entry describes the outcome in product terms; a short "so that" reason
  may follow after a colon when the why is not obvious.
- Internal detail (commit hashes, incident ids, stack-trace quotes) stays out
  except a user-facing error string that explains a scenario change (the
  historical precedent is the `01a053` error quote in v0.8.12).
- Breaking API removals are entries of their own: name the removed surface and
  what replaces it.
- Push/unpush + scale-neutral bug fixes follow the same rules at the same
  length band; do not pad, do not quote commit messages verbatim.

## Review gate

Before the `chore: release vX.Y.Z` commit, a reviewer (or the releasing agent)
re-checks: entry count, verb-first, character budget, preview-string absence,
newest-first order. Failures fix in the release commit, never after the tag.
