#!/usr/bin/env bash
set -euo pipefail

# Machine-checkable part of deploy/VERIFICATION.md. This intentionally checks
# the public HTTPS URL so a healthy loopback container cannot mask a broken
# reverse-proxy route or an accidentally trusted-LAN deployment.

BASE_URL="${BASE_URL:-}"
ALLOW_HTTP=0
CURL_TIMEOUT="${CURL_TIMEOUT:-20}"
EXPECT_VERSION="${EXPECT_VERSION:-}"

usage() {
  cat >&2 <<'USAGE'
Usage: verify-online-deployment.sh --base-url https://host [--allow-http]
       [--expect-version X.Y.Z]

Checks the public health endpoint, anonymous Admin redirect/login form,
anonymous App shell/login bundle, and an unauthenticated protected API route.
--allow-http is intended only for a private local verification.
--expect-version additionally fails when /health reports a different version,
so a stale image serving the right port cannot mask a wrong deployment.
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url)
      BASE_URL="${2:-}"
      shift 2
      ;;
    --allow-http)
      ALLOW_HTTP=1
      shift
      ;;
    --expect-version)
      EXPECT_VERSION="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage
      exit 2
      ;;
  esac
done

if [[ -z "$BASE_URL" ]]; then
  echo "--base-url is required" >&2
  usage
  exit 2
fi

BASE_URL="${BASE_URL%/}"
case "$BASE_URL" in
  https://*) ;;
  http://*)
    if [[ "$ALLOW_HTTP" -ne 1 ]]; then
      echo "refusing non-HTTPS base URL; use --allow-http only for private local verification" >&2
      exit 2
    fi
    ;;
  *)
    echo "--base-url must start with http:// or https://" >&2
    exit 2
    ;;
esac

for command_name in curl grep awk sed; do
  command -v "$command_name" >/dev/null 2>&1 || {
    echo "missing required command: $command_name" >&2
    exit 2
  }
done

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

curl_args=(
  --silent --show-error
  # Make the anonymous check explicit even if the host has a curl config or
  # the command is later extended with a cookie jar.
  --header 'Cookie:'
  --connect-timeout 5
  --max-time "$CURL_TIMEOUT"
  --retry 2
  --retry-delay 1
  --retry-connrefused
  --retry-max-time 60
)

fail() {
  echo "[deploy-verify] FAIL: $*" >&2
  exit 1
}

echo "[deploy-verify] base URL: $BASE_URL"

health="$(curl "${curl_args[@]}" --fail "$BASE_URL/health")" \
  || fail "GET /health failed"
printf '%s' "$health" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' \
  || fail "GET /health did not report ok=true"
REPORTED_VERSION="$(printf '%s' "$health" | grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n1 | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/')"
if [[ -n "$EXPECT_VERSION" && "$REPORTED_VERSION" != "$EXPECT_VERSION" ]]; then
  fail "GET /health version does not match: reported ${REPORTED_VERSION:-(none)}, expected $EXPECT_VERSION"
fi
if [[ -n "$REPORTED_VERSION" ]]; then
  echo "[deploy-verify] health: ok (version $REPORTED_VERSION${EXPECT_VERSION:+, expected $EXPECT_VERSION})"
else
  echo "[deploy-verify] health: ok"
fi

admin_headers="$TMP_DIR/admin.headers"
admin_status="$(
  curl "${curl_args[@]}" -D "$admin_headers" -o /dev/null -w '%{http_code}' "$BASE_URL/admin/" \
)" || fail "GET /admin/ failed"
case "$admin_status" in
  301|302|303|307|308) ;;
  *) fail "anonymous GET /admin/ returned HTTP $admin_status; expected a redirect to /admin/login" ;;
esac
admin_location="$(
  awk '{ if (tolower($1) == "location:") value=$2 } END { sub(/\r$/, "", value); print value }' "$admin_headers"
)"
case "$admin_location" in
  */admin/login|*/admin/login\?*) ;;
  *) fail "anonymous /admin/ redirect location was ${admin_location:-<missing>}" ;;
esac
echo "[deploy-verify] anonymous Admin redirect: $admin_status -> $admin_location"

admin_login="$(
  curl "${curl_args[@]}" --fail "$BASE_URL/admin/login"
)" || fail "GET /admin/login failed"
printf '%s' "$admin_login" | grep -Fq 'action="/admin/login"' \
  || fail "/admin/login did not contain the login form"
printf '%s' "$admin_login" | grep -Fq 'name="username"' \
  || fail "/admin/login did not contain the username field"
printf '%s' "$admin_login" | grep -Fq 'name="password"' \
  || fail "/admin/login did not contain the password field"
echo "[deploy-verify] Admin login form: ok"

app_html="$(
  curl "${curl_args[@]}" --fail "$BASE_URL/app/"
)" || fail "GET /app/ failed"
app_assets="$TMP_DIR/app-assets"
printf '%s' "$app_html" \
  | grep -oE 'src="[^"]+\.js"' \
  | sed -E 's/^src="([^"]+)"$/\1/' > "$app_assets" \
  || true
[[ -s "$app_assets" ]] || fail "/app/ did not reference a JavaScript bundle"

app_bundle="$TMP_DIR/app.bundle.js"
: > "$app_bundle"
while IFS= read -r asset; do
  [[ -n "$asset" ]] || continue
  case "$asset" in
    http://*|https://*) asset_url="$asset" ;;
    /*) asset_url="$BASE_URL$asset" ;;
    *) asset_url="$BASE_URL/$asset" ;;
  esac
  curl "${curl_args[@]}" --fail "$asset_url" >> "$app_bundle" \
    || fail "could not fetch App bundle $asset"
  printf '\n' >> "$app_bundle"
done < "$app_assets"

# The App login window is client-rendered. Without introducing a browser
# dependency into the deployment host, verify that the deployed bundle still
# contains its observable login markers and that protected data remains gated.
grep -Fq '?key=...' "$app_bundle" \
  || fail "App bundle does not contain the login API-key hint marker"
grep -Fq 'cpx_' "$app_bundle" \
  || fail "App bundle does not contain the API key field marker"
echo "[deploy-verify] anonymous App shell/login bundle: ok"

protected_status="$(
  curl "${curl_args[@]}" -o /dev/null -w '%{http_code}' "$BASE_URL/api/v1/models"
)" || fail "anonymous GET /api/v1/models could not be completed"
[[ "$protected_status" == "401" ]] \
  || fail "anonymous GET /api/v1/models returned HTTP $protected_status; expected 401 (TRUSTED_LAN_MODE must be disabled)"
echo "[deploy-verify] protected API remains gated: 401"

echo "[deploy-verify] online deployment verification passed"
