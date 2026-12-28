#!/usr/bin/env bash
# Contract gate for the shared Protobuf wire definitions.
#
# Fails when the committed generated code is stale, when the contract does not
# lint, or when a contract change breaks the wire format the deployed Hub and
# agents already speak. Run through `pnpm test`.
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v buf >/dev/null 2>&1; then
  echo "buf is required to check the hardware contracts (brew install buf)" >&2
  exit 1
fi

buf lint
buf format -d --exit-code

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# CI must provide the pre-change commit. Locally, main is an optional default
# so this can still run in a shallow checkout without that branch.
if [[ "${CI:-}" == true && -z "${PROTO_BREAKING_BASE:-}" ]]; then
  echo 'CI must set PROTO_BREAKING_BASE to the pre-change commit' >&2
  exit 1
fi
base_ref="${PROTO_BREAKING_BASE:-main}"
if base_commit="$(git rev-parse --verify --quiet --end-of-options "${base_ref}^{commit}")" \
  && git cat-file -e "$base_commit:proto/buf.yaml" 2>/dev/null; then
  mkdir "$scratch/baseline"
  # Export the exact commit, even when checked out in a worktree or shallow clone.
  git -C .. archive "$base_commit" proto | tar -x -C "$scratch/baseline"
  echo "Checking Protobuf compatibility against $base_commit"
  buf breaking --against "$scratch/baseline/proto"
elif [[ -n "${PROTO_BREAKING_BASE:-}" ]]; then
  echo "Protobuf breaking-check baseline '$base_ref' or its proto/buf.yaml is unavailable" >&2
  exit 1
else
  echo "Skipping Protobuf breaking check: local '$base_ref' or its proto/buf.yaml is unavailable" >&2
fi

# Regenerate into a scratch directory and compare, so a changed .proto can never
# ship without the generated Go and TypeScript that the Hub and agents build.
buf generate --output "$scratch"
buf generate --template buf.gen.es.yaml --include-imports --include-wkt --output "$scratch"
if ! diff -r -q gen "$scratch/gen"; then
  echo "generated contract code is stale; run: pnpm --filter @hub/proto generate" >&2
  diff -r -q gen "$scratch/gen" >&2 || true
  exit 1
fi

# The Go binaries and packages must still build and vet against the generated contracts.
# Full Go unit tests run separately in Unit: Go.
( cd .. && go build ./... && go vet ./... )
