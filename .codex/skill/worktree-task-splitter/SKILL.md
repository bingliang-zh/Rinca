---
name: worktree-task-splitter
description: Split a coding task into disjoint agent worktrees, branches, a self-contained handoff plan, and short absolute-path prompts without spawning agents.
---

# Worktree Task Splitter

Use this skill when one coding task should be worked on independently by two
or more external agents/models. The output is a handoff package, not an
implementation or release.

## Workflow

1. Resolve the repository root with `git rev-parse --show-toplevel` and use
   absolute paths everywhere in the plan and prompts.
2. Inspect the current branch, `HEAD`, worktree list, branch list, and working
   tree. Never reset, stash, overwrite, or delete existing user work. Treat a
   dirty tree as input that must be preserved; commit the handoff artifacts
   before branching if necessary.
3. Split the request into N scopes with disjoint primary file ownership.
   Record intentional shared-file boundaries explicitly (prefer a dedicated
   owner or a separate coordination step). Each scope must state its goal,
   owned files, forbidden files, required tests, and handoff criteria.
4. Write one self-contained Markdown plan at the user-requested absolute path.
   Include the immutable review/base commit, the exact branch and worktree for
   every scope, setup commands, coding rules, test commands, forbidden release
   actions, and the required final report. The plan must be sufficient for an
   agent that receives only the plan path and its short prompt.
5. Create each worktree from the same recorded base commit:

   ```bash
   git worktree add -b <branch-name> <absolute-worktree> <base-commit>
   ```

   Use a real branch name such as `fix/<task-slug>-agent1`; do not reuse an
   existing branch or worktree. If a requested path or branch already exists,
   stop and report the collision instead of modifying it.
6. Emit exactly one short copyable prompt per scope. Put the role marker once,
   at the beginning or end, and make the only variable between prompts the
   role number when the user wants digit substitution. Every prompt must point
   to the same absolute plan path and require work only in the assigned
   worktree/branch.
7. Do not spawn subagents, merge/cherry-pick branches, create tags, bump
   versions, deploy, or publish. Leave integration and cleanup as an explicit
   later step for the user/integrator.

## Plan quality checks

- Scope boundaries are concrete enough to avoid two agents editing the same
  behavior or file accidentally.
- The base commit and every path/branch are exact, not inferred from titles.
- Tests are deterministic and scoped; agents must commit their own changes and
  report hashes and results.
- The plan distinguishes implementation work from later integration/release
  work and contains no credentials or deployment mutations.

After writing the plan and creating worktrees, verify with `git worktree list`,
`git branch --list`, and `git diff --check`. If the skill is being installed or
updated, run the bundled `quick_validate.py` against this skill directory.
