#!/usr/bin/env bash
set -Eeuo pipefail

# Shared public deployment. Preview is the default and keeps production
# read-only. DEPLOY_ENV=prod selects a confirmed release tag, never a branch.
DEPLOY_ENV=${DEPLOY_ENV-preview}
#
# Preview version selection is automatic. Print the plan and recheck the
# final Preview pre-state after candidate preparation before making changes.
#
# Rollback mode: --rollback --preview-commit <sha> [--env-backup <name>]
#   [--restore-data <remote-backup-dir>] [--approve-rollback <sha>]
#
# Test hooks: --ssh-bin (points ssh at a local `bash -s` runner),
# --service-root, and the PROD_HEALTH_URL environment variable.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

SSH_TARGET="sailor"
ALLOW_MISSING_CONTROL=0
SSH_BIN="ssh"
SERVICE_ROOT=""
PREVIEW_DIR_NAME="ai-proxy-hub-preview"
PROD_DIR_NAME="ai-proxy-hub"
PREVIEW_DOMAIN="ai-preview.example.invalid"
PROD_DOMAIN="ai.example.invalid"
BACKUP_SUBDIR="ai-proxy-hub-preview-data-backups"
REPO_DIR=""
BRANCH=""
CANDIDATE_COMMIT=""
CANDIDATE_VERSION=""
BUILD_VERSION=""
ARTIFACT_RUN=""
ARTIFACTS=""
VERSION_BUMP="auto"
VERSION_BASE_TAG=""
VERSION_BUMP_INFERRED=""
VERSION_STABLE_ESTIMATE=""
VERSION_EVIDENCE=""
DATA_REFRESH="keep"
PI_AGENT_TOKEN=""
PI_SEARXNG_BUNDLE="auto"
PI_SEARXNG_URL=""
APPROVE_GATE1=""
UP_TO="deploy"
DRY_RUN=0
SKIP_DOCKER=0
LIGHT=0
LIGHT_HUB_ONLY=0
LIGHT_SCOPE="full"
ROLLBACK=0
ROLLBACK_COMMIT=""
ROLLBACK_ENV_BACKUP=""
ROLLBACK_RESTORE_DATA=""
APPROVE_ROLLBACK=""

PROBE_FILE=""
ROLLB_FILE=""
DEPLOY_FILE=""
UP_FILE=""

usage() {
  cat <<'USAGE'
deploy-preview.sh — shared public deployment (DEPLOY_ENV=preview by default).

Production: DEPLOY_ENV=prod bash deploy/scripts/deploy-preview.sh \
  --candidate-version X.Y.Z --prod-domain HOST [--dry-run]
Uses the merged annotated vX.Y.Z release tag. Keep production data; no light,
refresh, rollback, branch, version injection or Docker-free mode.

Preview:

Modes:
  (default)        deploy a candidate end to end
  --rollback       roll preview back to a previous candidate commit

Selecting what to deploy (exactly one, not in rollback mode):
  --branch main                  use the merged tip; never create a version commit
  --candidate-commit <sha>       deploy an already-pushed candidate commit
                                 on origin/main (skips merge + version commit)

Options:
  --repo-dir <path>        local main worktree (default: this repo)
  --build-version <v>      inject a Preview version in Actions for --candidate-commit
  --artifact-run <id>      require this exact successful build.yml run instead
                           of reusing or dispatching a matching main build
  --candidate-version <v>  exact preview version (default: infer a bump from
                           conventional commits since the newest stable tag)
  --version-bump auto|major|minor|patch
                           override the inferred bump; exact candidate-version wins
  --up-to plan|candidate|deploy   stop after the plan, or after the
                           verified build artifact (default: deploy)
  --dry-run                same as --up-to plan: print the plan, change nothing
  --data-refresh auto|keep refresh allowlisted Preview catalog keys from production
                           (verified snapshot + migrate + selective import), or keep
                           all Preview configuration (default: keep)
  --light                  update only affected
                           Compose services; requires a fast-forward + keep data
  --pi-agent-token <hex>   32-byte random token for the required Pi capability
                           (default: auto-generated; an existing non-empty
                           token is always kept)
  --pi-searxng-bundle auto|1|0  single-container SearXNG bundle override
                           (default: auto = keep current preview state)
  --pi-searxng-url <url>   external SearXNG base URL when bundle=0
  --allow-missing-control  compatibility flag for older candidates; control
                           is optional, invalid configuration is not
  --skip-docker            skip compose up + container health gates
  --ssh-target <target>    ssh target for the deploy host (default: sailor)
  --ssh-bin <path>         ssh binary (default: ssh; test hook)
  --service-root <dir>     service root on the deploy host (default: ~/Services)
  --preview-dir-name <n>   (default: ai-proxy-hub-preview)
  --prod-dir-name <n>      (default: ai-proxy-hub)
  --preview-domain <d>     (default: ai-preview.example.invalid)
  --prod-domain <d>        (default: ai.example.invalid)
  Phase timings are printed and persisted on the deploy host under
  ~/Services/ai-proxy-hub-preview-deploy-logs/ (newest 20, mode 0600).

Optional version assertion (backward-compatible flag):
  --approve-gate1 <exact candidate version>  fail if it differs from the plan

Rollback mode:
  --preview-commit <sha>   commit to check out (required)
  --env-backup <name>      .env backup file to restore (default: newest
                           .env.<utc-ts>.bak in the preview dir)
  --restore-data <dir>     remote backup dir to copy back into server/data
  --approve-rollback <sha> non-TTY approval (must equal --preview-commit)

Environment:
  PROD_HEALTH_URL=...      production health URL (test hook)

Preview never modifies production. Exit codes: 0 ok, 1 operational failure,
2 usage/gate failure.
USAGE
}

die() { echo "[deploy-preview] ERROR: $*" >&2; exit "${2:-2}"; }
log() { printf '[%s] %s\n' "$(date -u +%Y%m%dT%H%M%SZ)" "$*"; }

resolve_commit() { # $1 = ref (full/short sha), $2 = flag label; echoes full sha or dies
  local ref="$1" label="$2" out
  # The 6-char floor is a local policy: git resolves abbreviations down to 4.
  # Whether the ref really names a commit is git's call, made below.
  [[ "$ref" =~ ^.{6,}$ ]] \
    || die "$label must be at least 6 characters (got '$ref')"
  out="$(git -C "$REPO_DIR" rev-parse --verify "${ref}^{commit}" 2>/dev/null)" \
    || die "$label not found locally (after fetch): $ref"
  printf '%s\n' "$out"
}

SCRIPT_START_SECONDS=$SECONDS
finish_script() {
  local status=$?
  trap - EXIT
  log "phase.end name=deployment.total status=$status elapsed_seconds=$((SECONDS - SCRIPT_START_SECONDS))"
  if [[ -n "$ARTIFACTS" ]]; then rm -rf -- "$ARTIFACTS"; fi
  rm -f "${PROBE_FILE:-}" "${ROLLB_FILE:-}" "${DEPLOY_FILE:-}" "${UP_FILE:-}" "${PRUNE_FILE:-}"
  exit "$status"
}
trap finish_script EXIT

timed() {
  local name="$1"
  shift
  local started=$SECONDS
  local status=0
  log "phase.start name=$name"
  if "$@"; then
    status=0
  else
    status=$?
  fi
  log "phase.end name=$name status=$status elapsed_seconds=$((SECONDS - started))"
  return "$status"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --repo-dir) REPO_DIR="${2:-}"; shift 2 ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --candidate-commit) CANDIDATE_COMMIT="${2:-}"; shift 2 ;;
    --candidate-version) CANDIDATE_VERSION="${2:-}"; shift 2 ;;
    --build-version) BUILD_VERSION="${2:?missing build version}"; shift 2 ;;
    --artifact-run) ARTIFACT_RUN="${2:?missing build run ID}"; shift 2 ;;
    --version-bump) VERSION_BUMP="${2:-}"; shift 2 ;;
    --up-to) UP_TO="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --data-refresh) DATA_REFRESH="${2:-}"; shift 2 ;;
    --no-prod-wal-checkpoint) shift ;; # Compatibility: Preview never writes production.
    --no-integrity-check) shift ;; # Compatibility only; snapshots are always validated.
    --pi-agent-token) PI_AGENT_TOKEN="${2:-}"; shift 2 ;;
    --pi-searxng-bundle) PI_SEARXNG_BUNDLE="${2:-}"; shift 2 ;;
    --pi-searxng-url) PI_SEARXNG_URL="${2:-}"; shift 2 ;;
    --allow-missing-control) ALLOW_MISSING_CONTROL=1; shift ;;
    --skip-docker) SKIP_DOCKER=1; shift ;;
    --light) LIGHT=1; shift ;;
    --ssh-target) SSH_TARGET="${2:-}"; shift 2 ;;
    --ssh-bin) SSH_BIN="${2:-}"; shift 2 ;;
    --service-root) SERVICE_ROOT="${2:-}"; shift 2 ;;
    --preview-dir-name) PREVIEW_DIR_NAME="${2:-}"; shift 2 ;;
    --prod-dir-name) PROD_DIR_NAME="${2:-}"; shift 2 ;;
    --preview-domain) PREVIEW_DOMAIN="${2:-}"; shift 2 ;;
    --prod-domain) PROD_DOMAIN="${2:-}"; shift 2 ;;
    --approve-gate1) APPROVE_GATE1="${2:-}"; shift 2 ;;
    --rollback) ROLLBACK=1; shift ;;
    --preview-commit) ROLLBACK_COMMIT="${2:-}"; shift 2 ;;
    --env-backup) ROLLBACK_ENV_BACKUP="${2:-}"; shift 2 ;;
    --restore-data) ROLLBACK_RESTORE_DATA="${2:-}"; shift 2 ;;
    --approve-rollback) APPROVE_ROLLBACK="${2:-}"; shift 2 ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
done

# ---------------------------------------------------------------- argument checks
case "$DEPLOY_ENV" in
  preview) ;;
  prod)
    [[ $CANDIDATE_VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 'prod requires --candidate-version X.Y.Z'
    [[ -z $BRANCH && -z $CANDIDATE_COMMIT && -z $BUILD_VERSION && $VERSION_BUMP == auto ]] || die 'prod only accepts a stable release tag'
    [[ $ROLLBACK == 0 && $LIGHT == 0 && $SKIP_DOCKER == 0 && $DATA_REFRESH == keep ]] || die 'prod requires a full deployment with Docker and --data-refresh keep'
    [[ $PROD_DIR_NAME == ai-proxy-hub && $PREVIEW_DIR_NAME == ai-proxy-hub-preview && $PROD_DOMAIN =~ ^[A-Za-z0-9.-]+$ && $PROD_DOMAIN != "$PREVIEW_DOMAIN" ]] || die 'invalid production target'
    [[ -z $PI_AGENT_TOKEN && -z $PI_SEARXNG_URL && $PI_SEARXNG_BUNDLE == auto ]] || die 'prod keeps the installed Pi configuration'
    ;;
  *) die 'DEPLOY_ENV must be preview or prod' ;;
esac
case "$UP_TO" in plan|candidate|deploy) ;; *) die "--up-to must be plan|candidate|deploy" ;; esac
case "$DATA_REFRESH" in auto|keep) ;; *) die "--data-refresh must be auto|keep" ;; esac
case "$VERSION_BUMP" in auto|major|minor|patch) ;; *) die "--version-bump must be auto|major|minor|patch" ;; esac
if [[ $LIGHT -eq 1 && "$DATA_REFRESH" != keep ]]; then die "--light requires --data-refresh keep"; fi
case "$PI_SEARXNG_BUNDLE" in auto|1|0) ;; *) die "--pi-searxng-bundle must be auto|1|0" ;; esac
if [[ $ROLLBACK -eq 1 && -z "$ROLLBACK_COMMIT" ]]; then
  die "--rollback requires --preview-commit <sha>"
fi
if [[ $ROLLBACK -eq 1 && ( -n "$BRANCH" || -n "$CANDIDATE_COMMIT" ) ]]; then
  die "--rollback cannot be combined with --branch/--candidate-commit"
fi
if [[ $ROLLBACK -eq 1 && $LIGHT -eq 1 ]]; then
  die "--light cannot be combined with --rollback"
fi
if [[ $DEPLOY_ENV == preview && $ROLLBACK -eq 0 && -z "$BRANCH" && -z "$CANDIDATE_COMMIT" ]]; then
  die "one of --branch <branch> or --candidate-commit <sha> is required (or --rollback)"
fi
if [[ -n "$BRANCH" && -n "$CANDIDATE_COMMIT" ]]; then
  die "--branch and --candidate-commit are mutually exclusive"
fi
if [[ -n "$ARTIFACT_RUN" ]]; then
  [[ $ARTIFACT_RUN =~ ^[0-9]+$ && $ROLLBACK -eq 0 && $SKIP_DOCKER -eq 0 ]] || die 'invalid --artifact-run'
fi
if [[ -n "$BUILD_VERSION" ]]; then
  [[ -n "$CANDIDATE_COMMIT" && -z "$CANDIDATE_VERSION" && $SKIP_DOCKER -eq 0 ]] ||
    die '--build-version requires --candidate-commit and Docker, without --candidate-version'
  [[ $BUILD_VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+-preview\.[0-9]{8}\.[0-9a-f]+$ ]] ||
    die '--build-version must be a Preview version'
fi
if [[ $DRY_RUN -eq 1 ]]; then
  UP_TO="plan"
fi
REPO_DIR="${REPO_DIR:-$REPO_ROOT}"
[[ -f "$REPO_DIR/.git" || -d "$REPO_DIR/.git" ]] || die "repo dir is not a git checkout: $REPO_DIR"
command -v python3 >/dev/null || die "python3 is required"

# Resolve the service root. Default is <remote-home>/Services on the
# deploy host, because the remote $HOME generally differs from the local
# one (e.g. /home/bl/Services vs /Users/<you>/Services).
if [[ -z "$SERVICE_ROOT" ]]; then
  REMOTE_HOME="$("$SSH_BIN" "$SSH_TARGET" 'printf %s "$HOME"' 2>/dev/null)" || true
  if [[ -z "$REMOTE_HOME" || "$REMOTE_HOME" != /* ]]; then
    die "cannot resolve the remote service root on $SSH_TARGET; pass --service-root <dir>"
  fi
  SERVICE_ROOT="$REMOTE_HOME/Services"
fi

PREVIEW_DIR="$SERVICE_ROOT/$PREVIEW_DIR_NAME"
PROD_DIR="$SERVICE_ROOT/$PROD_DIR_NAME"
BACKUP_ROOT="$SERVICE_ROOT/$BACKUP_SUBDIR"
PREVIEW_URL="https://$PREVIEW_DOMAIN"
DEPLOY_DIR=$PREVIEW_DIR
DEPLOY_URL=$PREVIEW_URL
PEER_DIR=$PROD_DIR
if [[ $DEPLOY_ENV == prod ]]; then
  [[ $SERVICE_ROOT =~ ^/[A-Za-z0-9_./-]+$ && $SERVICE_ROOT != *..* ]] || die 'invalid service root'
  DEPLOY_DIR=$PROD_DIR
  DEPLOY_URL="https://$PROD_DOMAIN"
  PEER_DIR=$PREVIEW_DIR
  BACKUP_ROOT=$SERVICE_ROOT
fi
[[ $DEPLOY_DIR != "$PEER_DIR" && $PREVIEW_DIR_NAME == *preview* && $PREVIEW_DIR_NAME != */* ]] || die 'invalid or overlapping instance directories'

# ---------------------------------------------------------------- helpers
tmp_payload() { mktemp "${TMPDIR:-/tmp}/deploy-preview.XXXXXX"; }

run_remote() { # $1 = payload file, executed on the deploy host via stdin
  "$SSH_BIN" "$SSH_TARGET" bash -s < "$1"
}

probe_remote() { # prints the read-only state snapshot of both instances
  local file
  file="$(tmp_payload)"
  cat > "$file" <<PROBE
set -euo pipefail
INSTANCE='$DEPLOY_DIR'
PEER='$PEER_DIR'
cd "\$INSTANCE"
[[ ! -L \$INSTANCE && ! \$INSTANCE -ef \$PEER ]] || exit 1
if [[ '$DEPLOY_ENV' == prod ]]; then
  for key in CONTAINER_NAME=ai-proxy-hub COMPOSE_PROJECT_NAME=ai-proxy-hub PI_AGENT_CONTAINER_NAME=ai-proxy-hub-pi-agent PUBLIC_DOMAIN='$PROD_DOMAIN'; do
    [[ \$(grep -c "^\${key%%=*}=" .env) == 1 ]] && grep -Fxq "\$key" .env || { echo 'Production identity mismatch' >&2; exit 1; }
  done
  [[ ! -L .env && ! -L server && ! -L server/data && -f server/data/hub.db && ! server/data -ef \$PEER/server/data ]] || exit 1
  grep -q '^DEVICE_COMPAT_HEADSCALE_' .env && echo '@LEGACY_HEADSCALE 1'
fi
echo "== $DEPLOY_ENV checkout =="
echo "@HEAD \$(git rev-parse HEAD)"
if git status --porcelain --untracked-files=no | grep -q .; then echo "@DIRTY 1"; else echo "@DIRTY 0"; fi
echo "== $DEPLOY_ENV instance =="
grep -E '^(IMAGE_TAG|HOST_PORT|PUBLIC_DOMAIN|CONTAINER_NAME|COMPOSE_PROJECT_NAME|PI_AGENT_IMAGE_TAG|PI_AGENT_CONTAINER_NAME)=' .env || true
echo "== hub container =="
HUB_NAME="\$(grep -E '^CONTAINER_NAME=' .env 2>/dev/null | head -1 | cut -d= -f2 || true)"
HUB_IMAGE="\$(docker inspect --format '{{.Config.Image}}' "\$HUB_NAME" 2>/dev/null || true)"
HUB_BUNDLE="\$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "\$HUB_NAME" 2>/dev/null | grep -qx 'SEARXNG_BUNDLE=1' && echo 1 || echo 0)"
echo "@HUB_NAME \${HUB_NAME:-(none)}"
echo "@HUB_IMAGE \${HUB_IMAGE:-(none)}"
echo "@BUNDLE \${HUB_BUNDLE:-0}"
echo "== containers =="
docker ps -a --format '{{.Names}}\t{{.Status}}' 2>/dev/null | grep -E 'ai-proxy-hub|pi-agent' || true
echo "== data sizes =="
du -sh server/data 2>/dev/null || echo 'no instance server/data'
echo "@PEER_NAME \$(grep -E '^CONTAINER_NAME=' "\$PEER/.env" 2>/dev/null | head -1 | cut -d= -f2 || true)"
echo "@DATA_VERSION \$(cat server/data/DATA_VERSION 2>/dev/null || echo unversioned)"
PROBE
  run_remote "$file"
  rm -f "$file"
}

read_app_version() { # $1 = git dir, $2 = commit-ish
  git -C "$1" show "$2:app-metadata.json" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])'
}

estimate_candidate_version() {
  local latest result
  latest="$(git -C "$REPO_DIR" tag --list 'v*' --sort=-v:refname \
    | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -1)"
  [[ -n "$latest" ]] || die "no stable release tag vX.Y.Z found in $REPO_DIR"
  result="$(python3 "$SCRIPT_DIR/infer-preview-version-bump.py" \
    --repo "$REPO_DIR" --base-tag "$latest" --head "origin/$BRANCH" \
    --bump "$VERSION_BUMP")" || die "could not infer a preview version from Git commits"
  IFS=$'\t' read -r VERSION_BUMP_INFERRED VERSION_STABLE_ESTIMATE VERSION_EVIDENCE <<< "$result"
  [[ -n "$VERSION_STABLE_ESTIMATE" ]] || die "version inference returned no estimate"
  VERSION_BASE_TAG="$latest"
  if [[ -z "$CANDIDATE_VERSION" ]]; then
    CANDIDATE_VERSION="$VERSION_STABLE_ESTIMATE-preview.$(date -u +%Y%m%d).$(openssl rand -hex 4)"
  fi
}

gate() { # $1 label, $2 exact expected value, $3 pre-approved value, $4 note
  local label="$1" expected="$2" approved="$3" note="${4:-}"
  if [[ -n "$approved" ]]; then
    if [[ "$approved" != "$expected" ]]; then
      die "$label: approval value '$approved' does not match expected '$expected' $note"
    fi
    log "$label: pre-approved ($expected)"
    return 0
  fi
  if [[ -t 0 ]]; then
    local answer=""
    printf '%s — type "%s" to proceed, anything else aborts: ' "$label" "$expected"
    IFS= read -r answer || true
    [[ "$answer" == "$expected" ]] || die "$label: aborted (input '$answer')"
    return 0
  fi
  die "$label failed closed: not a TTY and no matching approval flag. $note"
}

prod_health_url() { printf '%s' "${PROD_HEALTH_URL:-https://$PROD_DOMAIN/health}"; }

# Ignore curl configuration overrides while preserving the public health check.
prod_health() {
  curl -q -fsS --connect-timeout 5 --max-time 15 "$(prod_health_url)" || true
}

prod_ver() {
  printf '%s' "$1" | python3 -c 'import json,sys
print(json.load(sys.stdin)["version"])' 2>/dev/null || true
}

# ---------------------------------------------------------------- common preflight
log "repo: $REPO_DIR"
log "remote: $SSH_TARGET (target: $DEPLOY_DIR | read-only peer: $PEER_DIR)"
timed git.fetch_origin git -C "$REPO_DIR" fetch origin --prune --quiet


PROD_HEALTH_BEFORE="$(prod_health)"
log "prod /health now: ${PROD_HEALTH_BEFORE:-(unreachable)}"
PROD_VERSION="$(prod_ver "$PROD_HEALTH_BEFORE")"

if [[ $DEPLOY_ENV == prod ]]; then
  release_ref="refs/tags/v$CANDIDATE_VERSION"
  CANDIDATE_SHA=$(git -C "$REPO_DIR" ls-remote origin "$release_ref^{}" | awk '{print $1}')
  [[ $CANDIDATE_SHA =~ ^[0-9a-f]{40}$ ]] || die 'prod requires a published annotated release tag'
  git -C "$REPO_DIR" merge-base --is-ancestor "$CANDIDATE_SHA" origin/main || die 'release is not on origin/main'
  [[ $(read_app_version "$REPO_DIR" "$CANDIDATE_SHA") == "$CANDIDATE_VERSION" ]] || die 'release tag and metadata differ'
elif [[ $ROLLBACK -eq 0 ]]; then
  if [[ -n "$CANDIDATE_COMMIT" ]]; then
    CANDIDATE_SHA="$(resolve_commit "$CANDIDATE_COMMIT" --candidate-commit)"
    git -C "$REPO_DIR" merge-base --is-ancestor "$CANDIDATE_SHA" origin/main \
      || die "candidate commit is not on origin/main: $CANDIDATE_COMMIT"
    COMMIT_VERSION="$(read_app_version "$REPO_DIR" "$CANDIDATE_SHA")"
    if [[ -n "$CANDIDATE_VERSION" && "$CANDIDATE_VERSION" != "$COMMIT_VERSION" ]]; then
      die "--candidate-version '$CANDIDATE_VERSION' does not match the commit version '$COMMIT_VERSION'"
    fi
    CANDIDATE_VERSION="${BUILD_VERSION:-$COMMIT_VERSION}"
    log "candidate: $CANDIDATE_SHA ($CANDIDATE_VERSION)"
  else
    [[ $BRANCH == main ]] || die 'Preview builds require merged main; use --candidate-commit for an earlier SHA'
    CANDIDATE_SHA="$(git -C "$REPO_DIR" rev-parse origin/main)"
    estimate_candidate_version
    [[ $CANDIDATE_VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+-preview\.[0-9]{8}\.[0-9a-f]+$ ]] || die 'invalid Preview version'
    log "version estimate: $VERSION_BASE_TAG + $VERSION_BUMP_INFERRED -> $VERSION_STABLE_ESTIMATE ($VERSION_EVIDENCE)"
    log "candidate: $CANDIDATE_VERSION from origin/$BRANCH ($CANDIDATE_SHA)"
  fi
else
  ROLLBACK_COMMIT="$(resolve_commit "$ROLLBACK_COMMIT" --preview-commit)"
  log "rollback target: $ROLLBACK_COMMIT ($(read_app_version "$REPO_DIR" "$ROLLBACK_COMMIT"))"
fi

# ---------------------------------------------------------------- remote probe (read-only)
log "probing remote state (read-only)"
PROBE_OUT="$(probe_remote)"
printf '%s\n' "$PROBE_OUT"
probe_get() { printf '%s\n' "$PROBE_OUT" | sed -n "s/^$1 //p" | head -1; }
PREVIEW_HEAD="$(probe_get '@HEAD')"
PREVIEW_DIRTY="$(probe_get '@DIRTY')"
PREVIEW_HUB_IMAGE="$(probe_get '@HUB_IMAGE')"
PREVIEW_HUB_BUNDLE="$(probe_get '@BUNDLE')"
PEER_CONTAINER_NAME="$(probe_get '@PEER_NAME')"
PLANNED_PREVIEW_HEAD="$PREVIEW_HEAD"
PLANNED_PREVIEW_HUB_IMAGE="$PREVIEW_HUB_IMAGE"
PLANNED_PREVIEW_HUB_BUNDLE="$PREVIEW_HUB_BUNDLE"

if [[ $LIGHT -eq 1 ]]; then
  LIGHT_TARGET_REF="${CANDIDATE_SHA:-origin/$BRANCH}"
  git -C "$REPO_DIR" cat-file -e "$PREVIEW_HEAD^{commit}" 2>/dev/null \
    || die "--light requires the Preview commit to exist in the local repository"
  git -C "$REPO_DIR" merge-base --is-ancestor "$PREVIEW_HEAD" "$LIGHT_TARGET_REF" \
    || die "--light requires the deployed Preview commit to be an ancestor of $LIGHT_TARGET_REF"
  LIGHT_SCOPE="$(git -C "$REPO_DIR" diff --name-only "$PREVIEW_HEAD" "$LIGHT_TARGET_REF" \
    | python3 "$SCRIPT_DIR/preview_change_scope.py")"
  [[ "$LIGHT_SCOPE" == "hub-only" || "$LIGHT_SCOPE" == "full" ]] \
    || die "invalid light deployment scope: $LIGHT_SCOPE"
  if [[ "$LIGHT_SCOPE" == "hub-only" ]]; then LIGHT_HUB_ONLY=1; fi
fi

if [[ "$PREVIEW_DIRTY" == "1" ]]; then
  log "warning: $DEPLOY_ENV checkout has tracked-file modifications"
fi

# SearXNG bundle default: keep what the running preview hub image is.
BUNDLE=0
if [[ "$PREVIEW_HUB_IMAGE" == *searxng* ]]; then BUNDLE=1; fi
if [[ "$PREVIEW_HUB_BUNDLE" == "1" ]]; then BUNDLE=1; fi
if [[ "$PI_SEARXNG_BUNDLE" == "1" ]]; then BUNDLE=1; fi
if [[ "$PI_SEARXNG_BUNDLE" == "0" ]]; then BUNDLE=0; fi

PI_SVC_URL=""
if [[ $BUNDLE -eq 1 ]]; then
  PI_SVC_URL="http://ai-proxy-hub:8080"
else
  PI_SVC_URL="$PI_SEARXNG_URL"
fi
PI_TOKEN="${PI_AGENT_TOKEN:-$(openssl rand -hex 32)}"
if [[ $DEPLOY_ENV == preview && $ROLLBACK -eq 0 && $BUNDLE -eq 0 && -z "$PI_SEARXNG_URL" ]]; then
  die "required Pi capability needs --pi-searxng-url when --pi-searxng-bundle 0"
fi

SEARXNG_DESC="external endpoint${PI_SEARXNG_URL:+ configured}"
if [[ $BUNDLE -eq 1 ]]; then
  SEARXNG_DESC="single-container bundle (compose override, http://ai-proxy-hub:8080)"
fi

# Shared remote snippet: the required Pi sidecar must be present and must
# never be left Restarting.
# Expanded into the compose payloads below; its own $vars stay literal
# because a variable's expanded value is not re-expanded in a heredoc.
PI_CHECK_SNIPPET='
PI_CONTAINER="$(grep -E "^PI_AGENT_CONTAINER_NAME=" .env | head -1 | cut -d= -f2)"
PI_CONTAINER="${PI_CONTAINER:-${HUB_CONTAINER}-pi-agent}"
PI_STATE="$(docker inspect --format "{{.State.Status}}" "$PI_CONTAINER" 2>/dev/null || echo absent)"
if [[ "$PI_STATE" == "restarting" ]]; then
  echo "pi container restarting; rechecking in 10s"
  sleep 10
  PI_STATE="$(docker inspect --format "{{.State.Status}}" "$PI_CONTAINER" 2>/dev/null || echo absent)"
fi
if [[ "$PI_STATE" != running ]]; then
  echo "required pi container $PI_CONTAINER is unavailable (state: $PI_STATE)"; exit 1
fi
echo "pi container: $PI_CONTAINER ($PI_STATE)"
'

# Shared remote snippet: normalize tracked-file modes after a checkout.
# The remote phase runs under `umask 077` (deploy logs and tokens are 0600), so
# `git checkout` materializes NEW files as 0600. Docker COPY and `pnpm deploy`
# then bake those modes into the image, and the Hub (uid 1000, not root) cannot
# read its own modules -- observed as `Cannot find module '@hub/agent-contract'`
# crash-looping the preview container (2026-11-04). The normalizer restores the
# modes git records: 0644 for regular files, 0755 for executable ones.
NORMALIZE_MODES_SNIPPET='
normalize_tracked_modes() {
  echo "== normalize tracked file modes =="
  if [[ -f deploy/scripts/normalize-checkout-modes.sh ]]; then
    bash deploy/scripts/normalize-checkout-modes.sh
    return
  fi
  # Rolling back to a commit from before the normalizer existed: inline fallback
  # so an old target still builds a readable image.
  local mode path changed=0
  while IFS=$'\\t' read -r meta path; do
    mode="${meta%% *}"
    case "$mode" in
      100644) [[ "$(stat -c %a "$path")" == "644" ]] || { chmod 644 "$path"; changed=$((changed + 1)); } ;;
      100755) [[ "$(stat -c %a "$path")" == "755" ]] || { chmod 755 "$path"; changed=$((changed + 1)); } ;;
    esac
  done < <(git ls-files -s)
  echo "normalized $changed tracked file mode(s)"
}
'

# ---------------------------------------------------------------- rollback mode
if [[ $ROLLBACK -eq 1 ]]; then
  ROLLBACK_VERSION="$(read_app_version "$REPO_DIR" "$ROLLBACK_COMMIT")"
  if [[ $SKIP_DOCKER -eq 0 ]]; then
    # A single merged SHA can have several stamped builds. Pin the backup
    # before approval, and fail before checkout if either image was pruned.
    [[ -z $ROLLBACK_ENV_BACKUP || $ROLLBACK_ENV_BACKUP =~ ^[a-zA-Z0-9_./-]+$ ]] || die 'invalid env backup path'
    ROLLB_FILE=$(tmp_payload)
    cat > "$ROLLB_FILE" <<CHECK
set -euo pipefail
cd '$PREVIEW_DIR'
backup='$ROLLBACK_ENV_BACKUP'
if [[ -z \$backup ]]; then backup=\$(ls -1 .env.*.bak | sort | tail -1); fi
[[ -f \$backup ]] || exit 1
value() { awk -F= -v k="\$1" '\$1==k {print \$2;exit}' "\$backup"; }
revision=\$(value PREVIEW_REVISION)
tag=\$(value IMAGE_TAG)
pi=\$(value PI_AGENT_IMAGE_TAG)
[[ -z \$revision || \$revision == '$ROLLBACK_COMMIT' ]] || { echo 'rollback SHA and backup disagree' >&2; exit 1; }
[[ \$tag =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+(-preview\\.[0-9]{8}\\.[a-f0-9]+)?$ ]] || exit 1
bundle='$BUNDLE'
case \$(value PREVIEW_TARGET) in runtime) bundle=0 ;; searxng-runtime) bundle=1 ;; esac
hub=ai-proxy-hub
if [[ \$bundle == 1 ]]; then hub=ai-proxy-hub-searxng; fi
docker image inspect "\$hub:\$tag" "ai-proxy-hub-pi-agent:\${pi:-latest}" >/dev/null
printf '%s %s %s\\n' "\$backup" "\${tag#v}" "\$bundle"
CHECK
    rollback_info=$(run_remote "$ROLLB_FILE") || die 'rollback backup or retained images unavailable'
    rm -f "$ROLLB_FILE"
    read -r ROLLBACK_ENV_BACKUP ROLLBACK_VERSION BUNDLE <<< "$rollback_info"
    [[ $ROLLBACK_ENV_BACKUP =~ ^[a-zA-Z0-9_./-]+$ && $BUNDLE =~ ^[01]$ ]] || die 'invalid rollback metadata'
  fi
  echo ""
  echo "==================== ROLLBACK — pre-state ====================="
  printf '%s\n' "$PROBE_OUT"
  echo "  restore checkout     : ${PREVIEW_HEAD:-(unknown)} -> $ROLLBACK_COMMIT"
  echo "  restore .env         : ${ROLLBACK_ENV_BACKUP:-newest .env.*.bak in $PREVIEW_DIR}"
  if [[ -n "$ROLLBACK_RESTORE_DATA" ]]; then
    echo "  restore data         : $ROLLBACK_RESTORE_DATA -> server/data (+ migrate)"
  fi
  if [[ $SKIP_DOCKER -eq 0 ]]; then
    echo "  retained images      : $ROLLBACK_VERSION (bundle=$BUNDLE); no pull or build"
  fi
  echo "================================================================"
  echo ""
  gate "ROLLBACK gate (go confirm)" "$ROLLBACK_COMMIT" "$APPROVE_ROLLBACK" \
    "[re-run with --approve-rollback $ROLLBACK_COMMIT after user approval]"

  ROLLBACK_TS="$(date -u +%Y%m%dT%H%M%SZ)"
  ROLLBACK_BUNDLE_FLAG=0
  if [[ $BUNDLE -eq 1 ]]; then ROLLBACK_BUNDLE_FLAG=1; fi
  ROLLB_FILE="$(tmp_payload)"
  cat > "$ROLLB_FILE" <<ROLLB
set -euo pipefail
PREVIEW_DIR='$PREVIEW_DIR'
SHA='$ROLLBACK_COMMIT'
ENV_BACKUP='$ROLLBACK_ENV_BACKUP'
RESTORE_DATA='$ROLLBACK_RESTORE_DATA'
TS='$ROLLBACK_TS'
BUNDLE_FLAG='$ROLLBACK_BUNDLE_FLAG'
SKIP_DOCKER='$SKIP_DOCKER'
EXPECTED_VERSION='$ROLLBACK_VERSION'
cd "\$PREVIEW_DIR"
echo "== checkout \$SHA =="
git fetch origin --prune --tags
git status --porcelain --untracked-files=no | grep . && { echo 'preview checkout dirty (tracked files); refusing rollback'; exit 1; } || true
git checkout "\$SHA"
${NORMALIZE_MODES_SNIPPET}
normalize_tracked_modes
git log --oneline -1
echo "== .env restore =="
cp .env ".env.rollback-\$TS"
if [[ -n "\$ENV_BACKUP" ]]; then
  [[ -f "\$ENV_BACKUP" ]] || { echo "env backup not found: \$ENV_BACKUP"; exit 1; }
  cp "\$ENV_BACKUP" .env
  echo "restored .env from \$ENV_BACKUP"
else
  LATEST="\$(ls -1 .env.*.bak 2>/dev/null | sort | tail -1 || true)"
  [[ -n "\$LATEST" ]] || { echo 'no .env.*.bak found to restore'; exit 1; }
  cp "\$LATEST" .env
  echo "restored .env from \$LATEST"
fi
grep -E '^(IMAGE_TAG|PI_)' .env \
  | sed -E 's/(TOKEN=).{8}.*/\1***/; s/^(PI_SEARXNG_BASE_URL=).*/\1<redacted>/' || true
if [[ -n "\$RESTORE_DATA" ]]; then
  echo "== restore data from \$RESTORE_DATA =="
  [[ -d "\$RESTORE_DATA" ]] || { echo "data backup dir not found: \$RESTORE_DATA"; exit 1; }
  if [[ -d server/data ]]; then mv server/data ".data.rollback-\$TS"; fi
  mkdir -p server/data
  cp -a "\$RESTORE_DATA/." server/data/
  bash deploy/scripts/migrate-data.sh --data-dir "\$PREVIEW_DIR/server/data"
fi
if [[ "\$SKIP_DOCKER" == "1" ]]; then
  echo 'skip-docker: not starting containers'
  exit 0
fi
echo "== start retained images =="
CF='-f docker-compose.yml'
if [[ "\$BUNDLE_FLAG" == "1" ]]; then CF+=' -f docker-compose.searxng-bundle.yml'; fi
# shellcheck disable=SC2086
docker compose \$CF up -d --no-build --pull never
HUB_CONTAINER="\$(grep -E '^CONTAINER_NAME=' .env | head -1 | cut -d= -f2)"
for ((i = 0; i < 36; i++)); do
  ST="\$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "\$HUB_CONTAINER" 2>/dev/null || echo missing)"
  if [[ "\$ST" == "healthy" ]]; then break; fi
  sleep 5
done
if [[ "\$ST" != "healthy" ]]; then echo "hub container not healthy after 180s (state: \$ST)"; exit 1; fi
$PI_CHECK_SNIPPET
PORT="\$(grep -E '^HOST_PORT=' .env | head -1 | cut -d= -f2)"
echo "== local /health =="
HEALTH="\$(curl -fsS -m 15 "http://127.0.0.1:\$PORT/health")"
echo "\$HEALTH"
echo "\$HEALTH" | grep -Fq "\"version\":\"\$EXPECTED_VERSION\"" || { echo "/health version mismatch: \$HEALTH"; exit 1; }
ROLLB
  run_remote "$ROLLB_FILE"

  if [[ $SKIP_DOCKER -eq 0 ]]; then
    log "verifying online ($PREVIEW_URL)"
    bash "$REPO_DIR/deploy/scripts/verify-online-deployment.sh" --base-url "$PREVIEW_URL" --expect-version "$ROLLBACK_VERSION"
    PROD_HEALTH_AFTER="$(prod_health)"
    log "prod /health now: ${PROD_HEALTH_AFTER:-(unreachable)}"
  fi
  log "ROLLBACK complete: preview at $ROLLBACK_COMMIT (${ROLLBACK_VERSION})"
  exit 0
fi

# ---------------------------------------------------------------- print plan
PLAN=""
add() { PLAN+="$*"$'\n'; }
if [[ $DEPLOY_ENV == prod ]]; then
  add '===================== FLOW B — production release ====================='
  target_data=$(git -C "$REPO_DIR" show "$CANDIDATE_SHA:deploy/migrations/data/VERSION") || die 'release has no migration target'
  [[ $target_data =~ ^[0-9]{8}\.[0-9]+$ ]] || die 'invalid release migration version'
  add "  migration            : $(probe_get '@DATA_VERSION') -> $target_data"
  if [[ $(probe_get '@LEGACY_HEADSCALE') == 1 ]]; then add '  BLOCKED              : legacy Headscale needs one-time migration first'; fi
else
  add "===================== FLOW A — ai-preview deployment plan ====================="
fi
add "  deploy host          : $SSH_TARGET (service root: $SERVICE_ROOT)"
add "  $DEPLOY_ENV instance     : $DEPLOY_DIR (public: $DEPLOY_URL)"
if [[ -n "$VERSION_STABLE_ESTIMATE" ]]; then
  add "  version estimate     : $VERSION_BASE_TAG + $VERSION_BUMP_INFERRED -> $VERSION_STABLE_ESTIMATE ($VERSION_EVIDENCE)"
fi
add "  candidate version    : $CANDIDATE_VERSION"
if [[ $LIGHT -eq 1 ]]; then
  add "  flow                 : Flow A Light"
  add "  change scope         : $LIGHT_SCOPE$( [[ $LIGHT_HUB_ONLY -eq 1 ]] && printf ' (Hub only; Pi/workspaces remain running)' )"
  if [[ $LIGHT_HUB_ONLY -eq 1 ]]; then
    add "  container actions    : replace ai-proxy-hub only; keep the current Pi image"
  else
    add "  container actions    : full Compose start and Agent workspace checks"
  fi
fi
add "  candidate commit     : $CANDIDATE_SHA"
add "  git operations       : no commit or push (merged main history only)"
add "  build source         : GitHub Actions build.yml (${ARTIFACT_RUN:-reuse or dispatch}); GHCR by digest; no host builds"
add "  tests                : rely on PR merge; no pre-deployment test run or CI status check"
add "  $DEPLOY_ENV checkout     : ${PREVIEW_HEAD:-(unprobed)} -> $CANDIDATE_SHA"
add "  .env                 : IMAGE_TAG=v$CANDIDATE_VERSION (backup: .env.<utc-ts>.bak)"
if [[ $DEPLOY_ENV == prod ]]; then
  add '  pi-agent             : keep production settings; pin both release images'
elif [[ -n "$PI_AGENT_TOKEN" ]]; then
  add "  pi-agent             : required capability (token: provided, base http://pi-agent:4317)"
else
  add "  pi-agent             : required capability (token: auto-generated unless already set, base http://pi-agent:4317)"
fi
add "  searxng              : $SEARXNG_DESC"
if [[ $DEPLOY_ENV == prod ]]; then
  add "  backup               : verified frozen production archive under $BACKUP_ROOT"
elif [[ $DATA_REFRESH == auto ]]; then
  add "  data refresh         : backup -> $BACKUP_ROOT/pre-refresh-<ts>; import allowlisted production catalog keys only; preserve Preview database, identity, Fleet and local files; migrate-data.sh"
else
  add "  data refresh         : keep current preview server/data (full deploy backs up and migrates if needed)"
fi
TARGET=runtime
HUB_IMAGE=ai-proxy-hub
if [[ $BUNDLE -eq 1 ]]; then TARGET=searxng-runtime; HUB_IMAGE=ai-proxy-hub-searxng; fi
add "  image                : $HUB_IMAGE:v$CANDIDATE_VERSION (linux/amd64)"
add "  data snapshots       : retain at most 5 after verification"
add "  deploy logs          : $SERVICE_ROOT/ai-proxy-hub-$DEPLOY_ENV-deploy-logs (0600 files, keep newest 20)"
add "  verification         : hub healthy + pi running; verify-online-deployment.sh $DEPLOY_URL"
if [[ $DEPLOY_ENV == prod ]]; then
  add "  rollback point       : previous production directory and images ($PROD_VERSION)"
else
  add "  rollback point       : deploy-preview.sh --rollback --preview-commit ${PREVIEW_HEAD:-(unknown)}"
fi
add "=============================================================================="
echo ""
printf '%s' "$PLAN"
echo ""
if [[ $UP_TO == "plan" ]]; then
  log "plan only (--up-to plan / --dry-run); nothing was changed"
  exit 0
fi
if [[ $DEPLOY_ENV == prod && $UP_TO == deploy ]]; then
  [[ -n $PROD_VERSION && -z ${PROD_HEALTH_URL:-} && $PREVIEW_DIRTY == 0 ]] || die 'prod requires clean checkout and live production health'
  [[ $PROD_VERSION != "$CANDIDATE_VERSION" ]] || die 'production already reports the requested version'
  [[ $(probe_get '@LEGACY_HEADSCALE') != 1 ]] || die 'legacy Headscale requires an explicit migration before an application rollout'
fi
if [[ -n "$APPROVE_GATE1" && "$APPROVE_GATE1" != "$CANDIDATE_VERSION" ]]; then
  die "--approve-gate1 value '$APPROVE_GATE1' does not match Preview version '$CANDIDATE_VERSION'"
fi

# Prepare immutable inputs before the final drift check. Dry runs and the
# Docker-free fixture mode must not publish images or call GitHub Actions.
if [[ $SKIP_DOCKER -eq 0 ]]; then
  remote=$(git -C "$REPO_DIR" remote get-url origin)
  case "$remote" in
    git@github.com:*) repo=${remote#git@github.com:} ;;
    https://github.com/*) repo=${remote#https://github.com/} ;;
    *) die 'expected a GitHub origin for Preview artifacts' ;;
  esac
  ARTIFACTS=$(mktemp -d "${TMPDIR:-/tmp}/preview-bundle.XXXXXXXX")
  timed artifacts.fetch python3 "$SCRIPT_DIR/preview_artifacts.py" fetch "$ARTIFACTS" \
    "$CANDIDATE_SHA" "$CANDIDATE_VERSION" "$TARGET" "${repo%.git}" "$ARTIFACT_RUN"
  read -r HUB_REF PI_REF < "$ARTIFACTS/images"
  if [[ $UP_TO != candidate ]]; then
    timed artifacts.pull "$SSH_BIN" "$SSH_TARGET" bash -s -- "$CANDIDATE_SHA" "$CANDIDATE_VERSION" \
      "$TARGET" "$HUB_REF" "$PI_REF" "$LIGHT_HUB_ONLY" < "$SCRIPT_DIR/stage-preview-images.sh"
  fi
fi
CANDIDATE_TAG="v$CANDIDATE_VERSION"
log "candidate ready: $CANDIDATE_SHA ($CANDIDATE_VERSION)"

if [[ $UP_TO == "candidate" ]]; then
  log "stopped before changing Preview (--up-to candidate)"
  exit 0
fi

# ---------------------------------------------------------------- automatic final pre-state check
log "probing final pre-state (read-only)"
FINAL_PROBE_OUT="$(probe_remote)"
echo "==================== Final pre-state check ============================"
printf '%s\n' "$FINAL_PROBE_OUT"
FINAL_PREVIEW_HEAD="$(printf '%s\n' "$FINAL_PROBE_OUT" | sed -n 's/^@HEAD //p' | head -1)"
FINAL_PREVIEW_DIRTY="$(printf '%s\n' "$FINAL_PROBE_OUT" | sed -n 's/^@DIRTY //p' | head -1)"
FINAL_PREVIEW_HUB_IMAGE="$(printf '%s\n' "$FINAL_PROBE_OUT" | sed -n 's/^@HUB_IMAGE //p' | head -1)"
FINAL_PREVIEW_HUB_BUNDLE="$(printf '%s\n' "$FINAL_PROBE_OUT" | sed -n 's/^@BUNDLE //p' | head -1)"
if [[ "$FINAL_PREVIEW_HEAD" != "$PLANNED_PREVIEW_HEAD" ]]; then
  die "$DEPLOY_ENV checkout changed after planning: expected $PLANNED_PREVIEW_HEAD, found $FINAL_PREVIEW_HEAD"
fi
if [[ "$FINAL_PREVIEW_HUB_IMAGE" != "$PLANNED_PREVIEW_HUB_IMAGE" ]]; then
  die "preview hub image changed after planning: expected $PLANNED_PREVIEW_HUB_IMAGE, found $FINAL_PREVIEW_HUB_IMAGE"
fi
if [[ "$FINAL_PREVIEW_HUB_BUNDLE" != "$PLANNED_PREVIEW_HUB_BUNDLE" ]]; then
  die "preview SearXNG bundle mode changed after planning: expected $PLANNED_PREVIEW_HUB_BUNDLE, found $FINAL_PREVIEW_HUB_BUNDLE"
fi
if [[ $DEPLOY_ENV == prod && ( $(probe_get '@DATA_VERSION') != "$(awk '/^@DATA_VERSION /{print $2}' <<<"$FINAL_PROBE_OUT")" || $FINAL_PREVIEW_HUB_IMAGE == '(none)' ) ]]; then
  die 'production state changed or Hub is missing'
fi
if [[ "$FINAL_PREVIEW_DIRTY" == "1" ]]; then
  die "$DEPLOY_ENV checkout is dirty immediately before deploy"
fi
echo "  will: git checkout $CANDIDATE_SHA; .env IMAGE_TAG=$CANDIDATE_TAG"
if [[ $DATA_REFRESH == auto ]]; then
  echo "  will: refresh only allowlisted catalog settings; preserve Preview identity, Fleet and local files"
fi
echo "  will: start staged images only (docker compose up -d --no-build --pull never)"
echo "  deploy logs          : $SERVICE_ROOT/ai-proxy-hub-$DEPLOY_ENV-deploy-logs (0600 files, keep newest 20)"
echo "======================================================================="

# ---------------------------------------------------------------- remote deploy
DEPLOY_TS="$(date -u +%Y%m%dT%H%M%SZ)"
DEPLOY_ID="$DEPLOY_TS-$$"
WORK_DIR=$DEPLOY_DIR
TOOLS=deploy/scripts
if [[ $DEPLOY_ENV == prod ]]; then
  RELEASE_WORK="$SERVICE_ROOT/.prod-release-$DEPLOY_ID"
  WORK_DIR="$RELEASE_WORK/candidate"
  TOOLS="$RELEASE_WORK/tools"
fi
ENGINE_INSTALLER_STAGE=".engine-installers.$DEPLOY_ID"
ENGINE_LINK=0
ENGINE_BEFORE=''
if [[ $SKIP_DOCKER -eq 0 ]]; then
  # Existing instances must be healthy before mutation. A first install has
  # no running image to check; it still goes through the postdeploy gates.
  if [[ $FINAL_PREVIEW_HUB_IMAGE != '(none)' ]]; then
    existing_hub="$(awk '/^@HUB_NAME /{print $2}' <<<"$FINAL_PROBE_OUT")"
    [[ $existing_hub =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ && $existing_hub == "$(probe_get '@HUB_NAME')" &&
       $existing_hub != "$PEER_CONTAINER_NAME" && $PEER_CONTAINER_NAME == "$(awk '/^@PEER_NAME /{print $2}' <<<"$FINAL_PROBE_OUT")" ]] || die 'invalid or changed Hub identity'
    for check in verify-hub-health verify-hardware-control; do
      "$SSH_BIN" "$SSH_TARGET" docker exec -i "$existing_hub" node --disable-warning=ExperimentalWarning - predeploy \
        < "$SCRIPT_DIR/$check.cjs" || die "Preview preflight failed: $check"
    done
  fi
  ENGINE_FILE="$(tmp_payload)"
  {
    printf 'cd %q || exit 1\n' "$DEPLOY_DIR"
    printf 'export DEPLOY_ENV=%q\nset -- preflight %q\n' "$DEPLOY_ENV" "$DEPLOY_URL"
    if [[ $DEPLOY_ENV == prod ]]; then
      cat "$SCRIPT_DIR/preview-engine-tailnet.sh"
    else
      git -C "$REPO_DIR" show "$CANDIDATE_SHA:deploy/scripts/preview-engine-tailnet.sh" 2>/dev/null || printf 'echo "@ENGINE_LINK 0"\n'
    fi
  } > "$ENGINE_FILE"
  ENGINE_PROBE="$(run_remote "$ENGINE_FILE")" || die 'Preview engine-daemon preflight failed before deployment'
  rm -f "$ENGINE_FILE"
  printf '%s\n' "$ENGINE_PROBE"
  ENGINE_LINK="$(printf '%s\n' "$ENGINE_PROBE" | awk '/^@ENGINE_LINK /{print $2}')"
  [[ $ENGINE_LINK == 0 || $ENGINE_LINK == 1 ]] || die 'invalid Preview engine-daemon preflight result'
  ENGINE_BEFORE=$(awk '/^@INGRESS /{print $2}' <<< "$ENGINE_PROBE")
  [[ -z $ENGINE_BEFORE || $ENGINE_BEFORE =~ ^[0-9a-f]{64}$ ]] || die 'invalid Preview ingress fingerprint'
  if [[ $DEPLOY_ENV == prod ]]; then
    # Keep release files immutable and use the reviewed tools for both checks.
    [[ ${repo%.git} =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die 'invalid GitHub release source'
    COPYFILE_DISABLE=1 tar -C "$SCRIPT_DIR" -cf - backup-prod.sh prune-snapshots.py preview-engine-tailnet.sh verify-{hardware-control,hub-health}.cjs verify-online-deployment.sh | \
      "$SSH_BIN" "$SSH_TARGET" "set -eu; umask 077; mkdir '$RELEASE_WORK'; mkdir '$TOOLS'; tar -xf - -C '$TOOLS';
        git clone -q --single-branch --depth 1 --branch '$CANDIDATE_TAG' 'git@github.com:${repo%.git}.git' '$WORK_DIR';
        test \"\$(git -C '$WORK_DIR' rev-parse HEAD)\" = '$CANDIDATE_SHA'"
  fi
  if [[ $ENGINE_LINK == 1 ]]; then
    (cd "$ARTIFACTS" && COPYFILE_DISABLE=1 tar -cf - SHA256SUMS RAW_SHA256SUMS revision manifest.json \
      hub-engine-daemon-{linux,darwin}-{amd64,arm64}.gz hub-engine-daemon-windows-{amd64,arm64}.exe.gz) \
      | "$SSH_BIN" "$SSH_TARGET" "set -eo pipefail; umask 077; cd '$WORK_DIR'; mkdir '$ENGINE_INSTALLER_STAGE';
        cd '$ENGINE_INSTALLER_STAGE'; tar -xf -; sha256sum --strict -c SHA256SUMS;
        for f in *.gz; do gzip -dc -- \"\$f\" > \"\${f%.gz}\"; done; sha256sum --strict -c RAW_SHA256SUMS"
  fi
fi
DEPLOY_FILE="$(tmp_payload)"
cat > "$DEPLOY_FILE" <<DEPLO
set -euo pipefail
export DEPLOY_ENV='$DEPLOY_ENV'
INSTANCE='$WORK_DIR'
PROD_DIR='$PROD_DIR'
SHA='$CANDIDATE_SHA'
IMAGE_TAG='$CANDIDATE_TAG'
LIGHT_HUB_ONLY='$LIGHT_HUB_ONLY'
TS='$DEPLOY_TS'
DEPLOY_ID='$DEPLOY_ID'
SERVICE_ROOT='$SERVICE_ROOT'
DATA_REFRESH='$DATA_REFRESH'
LIGHT='$LIGHT'
PI_TOKEN='$PI_TOKEN'
PI_SVC_URL='$PI_SVC_URL'
SKIP_DOCKER='$SKIP_DOCKER'
BACKUP_ROOT='$BACKUP_ROOT'
ENGINE_LINK='$ENGINE_LINK'
ENGINE_INSTALLER_STAGE='$ENGINE_INSTALLER_STAGE'
INSTANCE_URL='$DEPLOY_URL'
LOG_DIR="\$SERVICE_ROOT/ai-proxy-hub-$DEPLOY_ENV-deploy-logs"
umask 077
mkdir -p "\$LOG_DIR"
chmod 700 "\$LOG_DIR"
DEPLOY_LOG="\$LOG_DIR/$DEPLOY_ENV-deploy-\$DEPLOY_ID.log"
( set -o noclobber; : > "\$DEPLOY_LOG" ) 2>/dev/null || { echo "deploy log already exists: \$DEPLOY_LOG"; exit 1; }
chmod 600 "\$DEPLOY_LOG"
exec > >(tee -a "\$DEPLOY_LOG") 2>&1
echo "deploy log: \$DEPLOY_LOG"
old_logs="\$(ls -1t "\$LOG_DIR"/$DEPLOY_ENV-deploy-*.log 2>/dev/null | tail -n +21 || true)"
while IFS= read -r old_log; do
  [[ -n "\$old_log" ]] && rm -f -- "\$old_log"
done <<< "\$old_logs"
REMOTE_START_SECONDS=\$SECONDS
printf '@timing start phase=remote.total at=%s\n' "\$(date -u +%Y%m%dT%H%M%SZ)"
timed_phase() {
  local name="\$1"
  shift
  local started=\$SECONDS
  local status=0
  printf '@timing start phase=%s at=%s\n' "\$name" "\$(date -u +%Y%m%dT%H%M%SZ)"
  if "\$@"; then status=0; else status=\$?; fi
  printf '@timing end phase=%s status=%s elapsed_seconds=%s at=%s\n' \
    "\$name" "\$status" "\$((SECONDS - started))" "\$(date -u +%Y%m%dT%H%M%SZ)"
  return "\$status"
}
report_remote_total() {
  local status=\$?
  trap - EXIT
  printf '@timing end phase=remote.total status=%s elapsed_seconds=%s at=%s\n' \
    "\$status" "\$((SECONDS - REMOTE_START_SECONDS))" "\$(date -u +%Y%m%dT%H%M%SZ)"
  exit "\$status"
}
trap report_remote_total EXIT
cd "\$INSTANCE"

echo "== checkout \$SHA =="
if [[ \$DEPLOY_ENV == preview ]]; then
# A deliberately replaced stable tag (for example the approved v0.9.0
# retag) may already exist in this checkout. Remove only the image's matching
# local tag so the following fetch can install the server-approved tag object.
git tag -d "\$IMAGE_TAG" >/dev/null 2>&1 || true
# The deploy host fetches GitHub itself; a transient auth or proxy failure must
# not abort a valid deployment of a commit that is already present locally.
if git cat-file -e "\$SHA^{commit}" 2>/dev/null; then
  echo "commit \$SHA already present; skipping remote fetch"
else
  timed_phase git.fetch git fetch origin --prune --tags
fi
git status --porcelain --untracked-files=no | grep . && { echo 'preview checkout dirty (tracked files); refusing deploy'; exit 1; } || true
timed_phase git.checkout git checkout "\$SHA"
else
  [[ \$(git rev-parse HEAD) == "\$SHA" ]] || exit 1
fi
${NORMALIZE_MODES_SNIPPET}
timed_phase git.normalize_modes normalize_tracked_modes
git log --oneline -1

if [[ "\$DATA_REFRESH" == keep && -f server/data/hub.db ]]; then
  current_version="\$(cat server/data/DATA_VERSION 2>/dev/null || echo unversioned)"
  target_version="\$(cat deploy/migrations/data/VERSION)"
  if [[ "\$current_version" != "\$target_version" && "\$LIGHT" == 1 ]]; then
    echo 'Preview needs a data migration; use a full Preview deployment.' >&2
    exit 1
  fi
fi

if [[ "\$DATA_REFRESH" == auto ]]; then
  [[ -f server/data/hub.db && -f server/data/credentials.json ]] || {
    echo 'Initialize Preview with its own database and credentials before refreshing.' >&2; exit 1;
  }
  timed_phase preview.data.preflight python3 deploy/scripts/preview-data.py check server/data/hub.db "\$PROD_DIR/server/data/hub.db"
fi

echo "== .env backup + edit =="
cp .env ".env.\$TS.bak"
set_env_key() {
  local k="\$1" v="\$2"
  if grep -q "^\$k=" .env; then
    sed "s|^\$k=.*|\$k=\$v|" .env > .env.edit && mv .env.edit .env
  else
    printf '%s=%s\n' "\$k" "\$v" >> .env
  fi
}
remove_env_key() {
  local k="\$1"
  if grep -q "^\$k=" .env; then
    grep -v "^\$k=" .env > .env.edit && mv .env.edit .env
  fi
}
set_env_key IMAGE_TAG "\$IMAGE_TAG"
if [[ \$SKIP_DOCKER == 0 ]]; then
  if [[ \$DEPLOY_ENV == preview ]]; then
    set_env_key PREVIEW_REVISION "\$SHA"
    set_env_key PREVIEW_TARGET '$TARGET'
  fi
  if [[ \$LIGHT_HUB_ONLY == 0 ]]; then set_env_key PI_AGENT_IMAGE_TAG "\$IMAGE_TAG"; fi
fi
if [[ \$DEPLOY_ENV == preview ]]; then
# Preserve instance identity and secrets, but drop retired Hub/bridge settings
# from the existing Preview environment. The original file is backed up above.
for retired_key in \
  PORT TRUST_PROXY GUEST_MODE CHAT_MODELS \
  SELF_HOST_BASE_URL SELF_HOST_API_KEY AZURE_OPENAI_ENDPOINT AZURE_OPENAI_API_KEY \
  DEEPSEEK_BASE_URL DEEPSEEK_API_KEY OPENAI_BASE_URL OPENAI_API_KEY \
  GITHUB_COPILOT_ENABLED OPENAI_CODEX_AUTH_FILE OPENAI_CODEX_BASE_URL CODEX_CLIENT_VERSION \
  FOUNDRY_IMAGE_ENDPOINT FOUNDRY_IMAGE_KEY FOUNDRY_IMAGE_DEPLOYMENT IMAGE_MODELS TTS_MODELS \
  AZURE_SPEECH_REGION AZURE_SPEECH_KEY COMFYUI_BASE_URL \
  COMFYUI_OPS_BASE_URL COMFYUI_OPS_TOKEN H3_COMFYUI_BASE_URL COMFYUI_JOB_TIMEOUT_MS \
  PROVIDER_MODELS_CACHE_MS UPSTREAM_TIMEOUT_MS UPSTREAM_FIRST_BYTE_TIMEOUT_MS \
  UPSTREAM_MAX_RESPONSE_BYTES HISTORY_IMAGE_MAX_TOTAL_BYTES HISTORY_IMAGE_MAX_BLOBS \
  HARDWARE_MONITOR_CONFIG_FILE HARDWARE_MONITOR_RUNTIME_DIR HARDWARE_MONITOR_ALLOW_PUBLIC_ENDPOINTS \
  PREFLIGHT_HUB_BASE_URL PREFLIGHT_PUBLIC_BASE_URL \
  PI_AGENT_ENABLED PI_AGENT_DEFAULT_MODE_ENABLED PI_AGENT_BASE_URL PI_AGENT_HUB_BASE_URL \
  PI_AGENT_HOST PI_AGENT_PORT PI_AGENT_REQUEST_TIMEOUT_MS PI_AGENT_MAX_CONCURRENT_TURNS \
  PI_AGENT_MAX_QUEUE PI_AGENT_HARD_DEADLINE_GRACE_MS PI_AGENT_SEARCH_MAX_RETRIES; do
  remove_env_key "\$retired_key"
done
set_env_key PI_AGENT_CONTAINER_NAME "\$(grep -E '^CONTAINER_NAME=' .env | head -1 | cut -d= -f2)-pi-agent"
if grep -q '^PI_AGENT_INTERNAL_TOKEN=.' .env; then
  echo 'pi token: keeping existing token'
else
  set_env_key PI_AGENT_INTERNAL_TOKEN "\$PI_TOKEN"
fi
set_env_key PI_SEARXNG_BASE_URL "\$PI_SVC_URL"
echo 'pi capability: configured'
fi
grep -E '^(IMAGE_TAG|PI_AGENT_IMAGE_TAG|PI_AGENT_CONTAINER_NAME)=' .env || true

backup_preview_data() {
  mkdir -p "\$BACKUP_ROOT" || return \$?
  python3 deploy/scripts/preview-data.py snapshot server/data "\$BACKUP_ROOT/pre-refresh-\$TS"
}
if [[ -f server/data/hub.db ]]; then
  current_version="\$(cat server/data/DATA_VERSION 2>/dev/null || echo unversioned)"
  target_version="\$(cat deploy/migrations/data/VERSION)"
  HUB_STOPPED=0
  if [[ \$DEPLOY_ENV == preview && "\$current_version" != "\$target_version" && "\$SKIP_DOCKER" == 0 ]]; then
    HUB_CONTAINER="\$(grep -E '^CONTAINER_NAME=' .env | head -1 | cut -d= -f2)"
    [[ -n "\$HUB_CONTAINER" && "\$HUB_CONTAINER" != "\$(grep -E '^CONTAINER_NAME=' "\$PROD_DIR/.env" | head -1 | cut -d= -f2)" ]] || exit 1
    timed_phase preview.data.stop_hub docker stop "\$HUB_CONTAINER"
    HUB_STOPPED=1
  fi
  if [[ \$DEPLOY_ENV == preview && ( "\$current_version" != "\$target_version" || "\$DATA_REFRESH" == auto ) ]]; then
    if ! timed_phase preview.data.backup_existing backup_preview_data; then
      if [[ "\$HUB_STOPPED" == 1 ]]; then docker start "\$HUB_CONTAINER"; fi
      exit 1
    fi
  fi
  timed_phase preview.data.migrate bash deploy/scripts/migrate-data.sh --data-dir "\$INSTANCE/server/data"
  if [[ "\$DATA_REFRESH" == auto ]]; then
    timed_phase preview.data.refresh_allowlist python3 deploy/scripts/preview-data.py refresh server/data/hub.db "\$PROD_DIR/server/data/hub.db"
  fi
fi
if [[ "\$ENGINE_LINK" == 1 ]]; then
  timed_phase preview.engine.prepare bash '$TOOLS/preview-engine-tailnet.sh' prepare "\$INSTANCE_URL" "\$ENGINE_INSTALLER_STAGE" "\$SHA" '$ENGINE_BEFORE'
fi
DEPLO
if [[ $DEPLOY_ENV == preview ]]; then timed remote.data_refresh run_remote "$DEPLOY_FILE"; fi

# A production switch wraps the same data and Compose payloads in one remote
# transaction. Keep the previous checkout intact until online acceptance.
production_switch() {
  set -euo pipefail
  umask 077
  # This function owns a dedicated remote shell. Bash 5 can unwind function
  # locals before the EXIT trap runs, so keep rollback paths in shell scope.
  live="$root/ai-proxy-hub"
  previous="$root/ai-proxy-hub.failed-$stamp"
  tools="$work/tools"
  local candidate="$work/candidate" service image backup
  exec 9>"$root/.prod-deploy.lock"
  flock -n 9 || { echo 'Another production switch is active' >&2; exit 1; }
  cd "$live"
  [[ ! -e $previous && ! -L $live && ! -L .env && ! -L server/data && -f server/data/hub.db ]]
  [[ $(git rev-parse HEAD) == "$before" && -z $(git status --porcelain --untracked-files=no) ]]
  [[ $(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/server/data"}}{{.Source}}{{end}}{{end}}' ai-proxy-hub) == "$live/server/data" ]] || { echo 'Unexpected production data mount' >&2; exit 1; }
  grep -Fxq "PUBLIC_DOMAIN=${url#https://}" .env
  [[ $(grep -c '^IMAGE_TAG=' .env) == 1 && ! -L .runtime && ! -L headscale ]] || exit 1
  [[ $(git -C "$candidate" rev-parse HEAD) == "$sha" && $(cat server/data/DATA_VERSION) == "$from" ]]
  [[ $(docker inspect --format '{{.Config.Image}}' ai-proxy-hub) == "$old_image" ]]
  [[ $(df -Pk . | awk 'NR==2{print $4}') -gt $(( $(du -sk . | awk '{print $1}') * 3 + 4194304 )) ]] || { echo 'Insufficient production backup space' >&2; exit 1; }
  for service in ai-proxy-hub ai-proxy-hub-pi-agent; do
    image=$(docker inspect -f '{{.Config.Image}}' "$service")
    [[ $(docker image inspect -f '{{.Id}}' "$image") == "$(docker inspect -f '{{.Image}}' "$service")" ]] || { echo "Missing rollback image for $service" >&2; exit 1; }
  done
  for check in verify-hub-health verify-hardware-control; do
    docker exec -i ai-proxy-hub node - predeploy < "$tools/$check.cjs"
  done
  cp -p .env "$candidate/"
  if [[ -d .runtime ]]; then cp -a .runtime "$candidate/"; fi
  if [[ -f compose.sailor-data.yml ]]; then cp -p compose.sailor-data.yml "$candidate/"; fi
  (cd "$candidate" && docker compose config --quiet)
  rollback() {
    local rc=$?
    trap - EXIT
    if [[ -d $previous ]]; then
      if [[ -d $live ]]; then
        (cd "$live" && docker compose stop ai-proxy-hub pi-agent) || echo 'Failed to stop candidate' >&2
        mv "$live" "$work/rejected"
        if [[ -d $work/rejected/headscale ]]; then mv "$work/rejected/headscale" "$previous/"; fi
      fi
      mv "$previous" "$live"
    fi
    cd "$live"
    docker compose up -d --no-build --pull never --no-deps --force-recreate ai-proxy-hub pi-agent
    for i in {1..60}; do
      [[ $(docker inspect --format '{{.State.Health.Status}}' ai-proxy-hub) == healthy ]] && break
      sleep 2
    done
    bash "$tools/verify-online-deployment.sh" --base-url "$url" --expect-version "$old_version" || echo 'Check restored production immediately' >&2
    exit "$rc"
  }
  trap rollback EXIT
  docker compose stop ai-proxy-hub pi-agent
  # Avoid archiving a live Headscale WAL. The control plane remains running.
  local source="$root"
  if [[ -d headscale ]]; then
    source="$work/frozen"
    python3 - "$source/ai-proxy-hub" <<'SNAP'
from pathlib import Path
import shutil, sqlite3, sys
out = Path(sys.argv[1])
def exclude(path, names):
    if Path(path) == Path('headscale/data'): return [n for n in names if n.startswith('db.sqlite')]
    if Path(path) == Path('headscale/run'): return names
    return []
shutil.copytree('.', out, symlinks=True, ignore=exclude)
with sqlite3.connect('file:headscale/data/db.sqlite?mode=ro', uri=True) as src, sqlite3.connect(out/'headscale/data/db.sqlite') as dst:
    src.backup(dst)
    if dst.execute('pragma integrity_check').fetchone() != ('ok',): raise SystemExit('Invalid Headscale snapshot')
SNAP
  fi
  backup=$(bash "$tools/backup-prod.sh" --service-root "$source" --prod-dir-name ai-proxy-hub --backup-dir "$root")
  [[ -s $backup ]] && echo "Verified rollback archive: $backup" || exit 1
  [[ ! -e $candidate/server/data && ! -L $candidate/server/data && ! -L $candidate/server ]] || exit 1
  cp -a server/data "$candidate/server/"
  bash "$work/data.sh"
  (cd "$candidate" && docker compose config --images) > "$work/images"
  grep -Fxq "$hub_image" "$work/images"
  grep -Fxq "$pi_image" "$work/images"
  cd "$root"
  mv "$live" "$previous"
  mv "$candidate" "$live"
  if [[ -d $previous/headscale ]]; then mv "$previous/headscale" "$live/"; fi
  bash "$work/up.sh"
  bash "$tools/verify-online-deployment.sh" --base-url "$url" --expect-version "$version"
  trap - EXIT
  echo "Previous production: $previous"
  rm -rf -- "$work/frozen" || echo 'Review temporary frozen backup retention' >&2
}

# ---------------------------------------------------------------- recreate containers
if [[ $SKIP_DOCKER -eq 0 ]]; then
  DEPLOY_BUNDLE_FLAG=0
  if [[ $BUNDLE -eq 1 ]]; then DEPLOY_BUNDLE_FLAG=1; fi
  UP_FILE="$(tmp_payload)"
  cat > "$UP_FILE" <<UPLO
set -euo pipefail
cd '$DEPLOY_DIR'
export DEPLOY_ENV='$DEPLOY_ENV'
DEPLOY_ID='$DEPLOY_ID'
SERVICE_ROOT='$SERVICE_ROOT'
BUNDLE='$DEPLOY_BUNDLE_FLAG'
EXPECTED_VERSION='$CANDIDATE_VERSION'
LIGHT_HUB_ONLY='$LIGHT_HUB_ONLY'
ALLOW_MISSING_CONTROL='$ALLOW_MISSING_CONTROL'
ENGINE_LINK='$ENGINE_LINK'
INSTANCE_URL='$DEPLOY_URL'
LOG_DIR="\$SERVICE_ROOT/ai-proxy-hub-$DEPLOY_ENV-deploy-logs"
DEPLOY_LOG="\$LOG_DIR/$DEPLOY_ENV-deploy-\$DEPLOY_ID.log"
[[ -f "\$DEPLOY_LOG" ]] || { echo "deploy log not found: \$DEPLOY_LOG"; exit 1; }
exec > >(tee -a "\$DEPLOY_LOG") 2>&1
timed_phase() {
  local name="\$1"
  shift
  local started=\$SECONDS
  local status=0
  printf '@timing start phase=%s at=%s\n' "\$name" "\$(date -u +%Y%m%dT%H%M%SZ)"
  if "\$@"; then status=0; else status=\$?; fi
  printf '@timing end phase=%s status=%s elapsed_seconds=%s at=%s\n' \
    "\$name" "\$status" "\$((SECONDS - started))" "\$(date -u +%Y%m%dT%H%M%SZ)"
  return "\$status"
}
REMOTE_START_SECONDS=\$SECONDS
printf '@timing start phase=remote.compose_start at=%s\n' "\$(date -u +%Y%m%dT%H%M%SZ)"
report_remote_compose_total() {
  local status=\$?
  trap - EXIT
  printf '@timing end phase=remote.compose_start status=%s elapsed_seconds=%s at=%s\n' \
    "\$status" "\$((SECONDS - REMOTE_START_SECONDS))" "\$(date -u +%Y%m%dT%H%M%SZ)"
  exit "\$status"
}
trap report_remote_compose_total EXIT
CF=(-f docker-compose.yml)
if [[ "\$BUNDLE" == "1" ]]; then CF+=(-f docker-compose.searxng-bundle.yml); fi
if [[ \$DEPLOY_ENV == prod ]]; then CF=(--project-name ai-proxy-hub); fi # honor production's COMPOSE_FILE and overlays
echo "== compose up -d =="
if [[ "\$LIGHT_HUB_ONLY" == "1" ]]; then
  timed_phase preview.compose.up.hub-only docker compose "\${CF[@]}" up -d --no-build --pull never --no-deps ai-proxy-hub
else
  # Headscale was verified independently. Rolling the application must not
  # recreate it or any other dependency in the environment.
  timed_phase preview.compose.up docker compose "\${CF[@]}" up -d --no-build --pull never --no-deps ai-proxy-hub pi-agent
fi
echo "== compose ps =="
docker compose "\${CF[@]}" ps
HUB_CONTAINER="\$(grep -E '^CONTAINER_NAME=' .env | head -1 | cut -d= -f2)"
wait_for_hub_health() {
  for ((i = 0; i < 60; i++)); do
    ST="\$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "\$HUB_CONTAINER" 2>/dev/null || echo missing)"
    if [[ "\$ST" == "healthy" ]]; then return 0; fi
    sleep 5
  done
  echo "hub container not healthy after 300s (state: \$ST)"
  return 1
}
timed_phase preview.health.wait wait_for_hub_health
check_pi_container() {
$PI_CHECK_SNIPPET
}
timed_phase preview.pi.check check_pi_container
PORT="\$(grep -E '^HOST_PORT=' .env | head -1 | cut -d= -f2)"
check_local_health() {
  echo "== local /health =="
  HEALTH="\$(curl -fsS -m 15 "http://127.0.0.1:\$PORT/health")"
  echo "\$HEALTH"
  echo "\$HEALTH" | grep -q "\"version\":\"\$EXPECTED_VERSION\"" || { echo "/health version mismatch: \$HEALTH"; return 1; }
}
timed_phase preview.health.local check_local_health
check_hardware_control() {
  # Validate the local configuration, not whether every device is connected.
  # Older candidate checkouts have only the original ingress checks.
  if [[ -f '$TOOLS/verify-hub-health.cjs' || \$DEPLOY_ENV == prod ]]; then
    docker exec -i "\$HUB_CONTAINER" node --disable-warning=ExperimentalWarning - postdeploy \
      < '$TOOLS/verify-hub-health.cjs' || return 1
  fi
  # A candidate that predates this check has no verifier to pipe; skipping is
  # correct there, because the release being deployed cannot have changed the
  # runtime contract.
  if [[ \$DEPLOY_ENV == preview && ! -f '$TOOLS/verify-hardware-control.cjs' ]]; then
    echo "hardware control: skipped, this checkout has no verifier"
    return 0
  fi
  ALLOW_ARGS=(postdeploy)
  if [[ "\$ALLOW_MISSING_CONTROL" == "1" ]]; then ALLOW_ARGS+=(--allow-missing-control); fi
  docker exec -i "\$HUB_CONTAINER" node --disable-warning=ExperimentalWarning - "\${ALLOW_ARGS[@]}" \
    < '$TOOLS/verify-hardware-control.cjs'
}
timed_phase preview.hardware.control check_hardware_control
if [[ "\$ENGINE_LINK" == 1 ]]; then
  timed_phase preview.engine.verify bash '$TOOLS/preview-engine-tailnet.sh' verify "\$INSTANCE_URL" '$ENGINE_BEFORE'
fi
UPLO
  if [[ $DEPLOY_ENV == prod ]]; then
    PROBE_FILE=$(tmp_payload)
    {
      printf 'set -euo pipefail\numask 077\nroot=%q\nwork=%q\nstamp=%q\nsha=%q\nversion=%q\nurl=%q\n' "$SERVICE_ROOT" "$RELEASE_WORK" "$DEPLOY_TS" "$CANDIDATE_SHA" "$CANDIDATE_VERSION" "$DEPLOY_URL"
      printf 'before=%q\nfrom=%q\nold_version=%q\nold_image=%q\nhub_image=%q\npi_image=%q\n' "$PREVIEW_HEAD" "$(probe_get '@DATA_VERSION')" "$PROD_VERSION" "$PREVIEW_HUB_IMAGE" "$HUB_IMAGE:$CANDIDATE_TAG" "ai-proxy-hub-pi-agent:$CANDIDATE_TAG"
      printf '%s\n' 'cat > "$work/data.sh" <<"DATA_PAYLOAD"'
      cat "$DEPLOY_FILE"
      printf '%s\n' DATA_PAYLOAD 'cat > "$work/up.sh" <<"UP_PAYLOAD"'
      cat "$UP_FILE"
      printf 'UP_PAYLOAD\n'
      declare -f production_switch
      printf 'production_switch\n'
    } > "$PROBE_FILE"
    timed production.switch run_remote "$PROBE_FILE"
    log "Production verified: $CANDIDATE_TAG ($CANDIDATE_SHA)"
    exit 0
  fi
  timed remote.compose_start run_remote "$UP_FILE"
  log "verifying online ($PREVIEW_URL)"
  timed verification.online bash "$REPO_DIR/deploy/scripts/verify-online-deployment.sh" --base-url "$PREVIEW_URL" --expect-version "$CANDIDATE_VERSION"
  PROD_HEALTH_AFTER="$(prod_health)"
  AFTER_VERSION="$(prod_ver "$PROD_HEALTH_AFTER")"
  log "prod /health now: ${PROD_HEALTH_AFTER:-(unreachable)}"
  if [[ -z "$AFTER_VERSION" ]]; then
    die "production /health became unreachable during the deploy"
  fi
  if [[ -n "$PROD_VERSION" && "$AFTER_VERSION" != "$PROD_VERSION" ]]; then
    die "production version changed during deploy: $PROD_VERSION -> $AFTER_VERSION"
  fi
fi

# Rotate only after validation, using the deploying checkout's policy even if
# the immutable candidate predates retention support.
PRUNE_FILE="$(tmp_payload)"
{
  printf "exec python3 - preview %q --protect %q <<'SNAPSHOT_RETENTION'\n" \
    "$BACKUP_ROOT" "$BACKUP_ROOT/pre-refresh-$DEPLOY_TS"
  cat "$SCRIPT_DIR/prune-snapshots.py"
  printf 'SNAPSHOT_RETENTION\n'
} > "$PRUNE_FILE"
if ! timed remote.snapshot_retention run_remote "$PRUNE_FILE"; then
  die "Preview deployment checks passed, but snapshot retention failed; see the host error above" 1
fi

# ---------------------------------------------------------------- report
PRE_HEAD="$(probe_get '@HEAD')"
log "====================== FLOW A COMPLETE ======================"
log "  candidate commit  : $CANDIDATE_SHA"
log "  candidate version : $CANDIDATE_VERSION"
if [[ $BUNDLE -eq 1 ]]; then
  log "  image             : ai-proxy-hub-searxng:$CANDIDATE_TAG"
else
  log "  image             : ai-proxy-hub:$CANDIDATE_TAG"
fi
if [[ $DATA_REFRESH == auto ]]; then
  log "  data backup       : $BACKUP_ROOT/pre-refresh-$DEPLOY_TS"
fi
if [[ $SKIP_DOCKER -eq 0 ]]; then
  log "  prod version      : $AFTER_VERSION (unchanged)"
fi
log "  rollback          : $0 --rollback --preview-commit ${PRE_HEAD:-(unknown)}"
log "============================================================="
