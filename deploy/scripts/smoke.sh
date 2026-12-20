#!/usr/bin/env bash
set -euo pipefail

BASE_URL=""
API_KEY="${API_KEY:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url)
      BASE_URL="${2:-}"
      shift 2
      ;;
    --api-key)
      API_KEY="${2:-}"
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$BASE_URL" ]]; then
  echo "--base-url is required" >&2
  exit 2
fi

BASE_URL="${BASE_URL%/}"
curl -fsS "$BASE_URL/health" >/dev/null

if [[ -n "$API_KEY" ]]; then
  curl -fsS -H "Authorization: Bearer $API_KEY" "$BASE_URL/api/v1/models" >/dev/null
  curl -fsS -H "Authorization: Bearer $API_KEY" "$BASE_URL/api/extra" >/dev/null
fi

echo "smoke ok: $BASE_URL"
