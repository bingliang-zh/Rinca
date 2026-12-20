#!/usr/bin/env bash
set -euo pipefail

SERVICE_ROOT="${SERVICE_ROOT:-$HOME/Services}"
PROD_DIR_NAME="${PROD_DIR_NAME:-ai-proxy-hub-prod}"
BACKUP_PATH=""
SKIP_DOCKER=0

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
    --backup)
      BACKUP_PATH="${2:-}"
      shift 2
      ;;
    --skip-docker)
      SKIP_DOCKER=1
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$BACKUP_PATH" ]]; then
  echo "--backup is required" >&2
  exit 2
fi
if [[ ! -f "$BACKUP_PATH" ]]; then
  echo "backup not found: $BACKUP_PATH" >&2
  exit 1
fi

PROD_DIR="$SERVICE_ROOT/$PROD_DIR_NAME"
if [[ -d "$PROD_DIR" && "$SKIP_DOCKER" -eq 0 ]]; then
  (cd "$PROD_DIR" && docker compose down)
fi

mkdir -p "$SERVICE_ROOT"
if [[ -e "$PROD_DIR" ]]; then
  FAILED="$SERVICE_ROOT/$PROD_DIR_NAME.failed-$(date +%Y%m%d-%H%M%S)"
  mv "$PROD_DIR" "$FAILED"
fi

tar -xzpf "$BACKUP_PATH" -C "$SERVICE_ROOT"

if [[ ! -d "$PROD_DIR" ]]; then
  echo "backup did not restore $PROD_DIR_NAME" >&2
  exit 1
fi

if [[ "$SKIP_DOCKER" -eq 0 ]]; then
  cd "$PROD_DIR"
  docker compose up -d
  docker compose ps
  docker compose logs --tail 100
fi
