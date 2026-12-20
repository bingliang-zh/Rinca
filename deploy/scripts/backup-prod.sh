#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_ROOT="${SERVICE_ROOT:-$HOME/Services}"
PROD_DIR_NAME="${PROD_DIR_NAME:-ai-proxy-hub-prod}"
BACKUP_DIR="${BACKUP_DIR:-}"
BACKUP_KEEP="${BACKUP_KEEP:-5}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --service-root)
      SERVICE_ROOT="${2:-}"
      shift 2
      ;;
    --prod-dir-name)
      PROD_DIR_NAME="${2:-}"
      shift 2
      ;;
    --backup-dir)
      BACKUP_DIR="${2:-}"
      shift 2
      ;;
    --keep)
      BACKUP_KEEP="${2:-}"
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$BACKUP_DIR" ]]; then
  BACKUP_DIR="$SERVICE_ROOT"
fi

if [[ ! "$BACKUP_KEEP" =~ ^[1-9][0-9]*$ ]]; then
  echo "Backup retention must be a positive integer" >&2
  exit 2
fi
if [[ -L "$BACKUP_DIR" ]]; then
  echo "Refusing symlink backup directory: $BACKUP_DIR" >&2
  exit 1
fi

PROD_DIR="$SERVICE_ROOT/$PROD_DIR_NAME"
if [[ ! -d "$PROD_DIR" ]]; then
  echo "production directory not found: $PROD_DIR" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_PATH="$BACKUP_DIR/ai-proxy-hub-prod-backup-$STAMP.tar.gz"

# A production backup is the rollback lifeline; a partial or corrupt archive is
# worse than no archive, so verify every fresh archive before it is reported
# (gzip stream check + full member listing).
verify_archive() {
  local archive="$1"
  gzip -t "$archive" 2>/dev/null || { echo "archive failed gzip integrity check: $archive" >&2; rm -f -- "$archive"; exit 1; }
  tar -tzf "$archive" >/dev/null 2>&1 || { echo "archive failed tar listing check: $archive" >&2; rm -f -- "$archive"; exit 1; }
  echo "verified archive: $archive" >&2
}

umask 077
PARTIAL="$(mktemp "$BACKUP_DIR/.ai-proxy-hub-prod-backup.XXXXXX")"
trap 'rm -f -- "$PARTIAL"' EXIT
tar -czpf "$PARTIAL" -C "$SERVICE_ROOT" "$PROD_DIR_NAME"
verify_archive "$PARTIAL"
# Publish without overwriting a rollback archive on a timestamp collision.
python3 -c 'import os, sys; os.link(sys.argv[1], sys.argv[2])' "$PARTIAL" "$BACKUP_PATH"
python3 "$SCRIPT_DIR/prune-snapshots.py" prod \
  "$SERVICE_ROOT" "$SERVICE_ROOT/ai-proxy-hub-prod-backups" "$BACKUP_DIR" \
  --keep "$BACKUP_KEEP" --protect "$BACKUP_PATH" >&2
printf '%s\n' "$BACKUP_PATH"
