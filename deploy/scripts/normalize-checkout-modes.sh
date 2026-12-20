#!/usr/bin/env bash
# Restore the file modes git records for the current worktree.
#
# Remote deploy phases run under `umask 077` because they write deploy logs and
# tokens. A side effect is that `git checkout` creates NEW files as 0600 while
# files that already existed keep their old mode, so a checkout made under that
# umask yields a worktree with mixed permissions. Docker COPY and
# `pnpm deploy` preserve those modes, so the Hub image shipped with an
# unreadable `@hub/agent-contract`; the container ran as uid 1000 and
# crash-looped with `Cannot find module '@hub/agent-contract'`
# (preview deploy failure, 2026-11-04).
#
# This script is the single owner of that normalization. It only touches tracked
# regular files and only when their mode differs from what git recorded, so it
# is idempotent and cheap on repeat deploys.
#
# Usage: normalize-checkout-modes.sh [--root DIR] [--quiet]
set -Eeuo pipefail

ROOT=""
QUIET=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --root) ROOT="${2:-}"; shift 2 ;;
    --quiet) QUIET=1; shift ;;
    --help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

cd "${ROOT:-$PWD}"

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
  echo "not a git worktree: $PWD" >&2
  exit 2
}

# `git ls-files -s` prints "<mode> <sha> <stage>\t<path>". Read it as raw bytes
# so non-ASCII paths cannot be mangled by locale-dependent decoding.
git ls-files -s -z | python3 -c '
import os
import sys

entries = sys.stdin.buffer.read().split(b"\0")
changed = 0
for entry in entries:
    if not entry:
        continue
    meta, path = entry.split(b"\t", 1)
    mode = meta.split(b" ")[0]
    # Submodules (160000) and symlinks (120000) are not plain files we may chmod.
    if mode not in (b"100644", b"100755"):
        continue
    want = 0o644 if mode == b"100644" else 0o755
    name = os.fsdecode(path)
    try:
        current = os.stat(name).st_mode & 0o7777
    except OSError:
        continue
    if current != want:
        # os.chmod(follow_symlinks=False) is not implemented on Linux, and these
        # entries are regular files by definition, so a plain chmod is correct.
        os.chmod(name, want)
        changed += 1
print(changed)
' | {
  read -r changed
  if [[ "${QUIET}" -eq 0 ]]; then
    echo "normalized ${changed} tracked file mode(s)"
  fi
}
