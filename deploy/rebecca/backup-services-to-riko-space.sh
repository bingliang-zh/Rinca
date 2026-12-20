#!/usr/bin/env bash
set -Eeuo pipefail

readonly SOURCE_DIR="/home/bl/Services"
readonly MOUNT_DIR="/mnt/riko-space"
readonly DEST_DIR="${MOUNT_DIR}/rebecca"
readonly REMOTE_LOG="${DEST_DIR}/services-backup.log"
readonly LOCAL_LOG="/var/log/rebecca-services-backup.log"
readonly LOCK_FILE="/run/lock/rebecca-services-backup.lock"

umask 027
mkdir -p "$(dirname "${LOCAL_LOG}")" "$(dirname "${LOCK_FILE}")"

log() {
  local line
  line="$(date -u '+%Y-%m-%dT%H:%M:%SZ') $*"
  printf '%s\n' "${line}" >> "${LOCAL_LOG}"
  if mountpoint -q "${MOUNT_DIR}" && [[ -d "${DEST_DIR}" ]]; then
    printf '%s\n' "${line}" >> "${REMOTE_LOG}" || true
  fi
}

exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  log "SKIP another backup is already running"
  exit 0
fi

if [[ ! -d "${SOURCE_DIR}" ]]; then
  log "ERROR source directory is missing: ${SOURCE_DIR}"
  exit 1
fi

if ! mountpoint -q "${MOUNT_DIR}"; then
  log "INFO SMB mount is absent; attempting the configured fstab mount"
  if ! mount "${MOUNT_DIR}"; then
    log "ERROR unable to mount ${MOUNT_DIR}"
    exit 1
  fi
fi

if ! timeout 20 stat "${MOUNT_DIR}" >/dev/null; then
  log "ERROR SMB mount is not responding: ${MOUNT_DIR}"
  exit 1
fi

install -d -o bl -g bl -m 0750 "${DEST_DIR}"

readonly STAMP="$(TZ=Asia/Shanghai date '+%Y%m%d_%H%M%S')"
readonly ARCHIVE_NAME="Services_${STAMP}_bak.tar.gz"
readonly ARCHIVE_PATH="${DEST_DIR}/${ARCHIVE_NAME}"
readonly PARTIAL_PATH="${DEST_DIR}/.${ARCHIVE_NAME}.partial"
readonly STARTED_AT="$(date +%s)"

cleanup_partial() {
  local exit_code=$?
  if [[ ${exit_code} -ne 0 ]]; then
    log "ERROR backup failed archive=${ARCHIVE_NAME}"
    if [[ -e "${PARTIAL_PATH}" ]]; then
      unlink "${PARTIAL_PATH}" || true
    fi
  fi
  exit "${exit_code}"
}
trap cleanup_partial EXIT

log "START source=${SOURCE_DIR} archive=${ARCHIVE_NAME}"

# Services stay online during backup. If a file cannot be read consistently,
# tar fails and the partial archive is removed instead of publishing it.
nice -n 10 ionice -c2 -n7 tar \
  --create \
  --gzip \
  --sparse \
  --one-file-system \
  --numeric-owner \
  --acls \
  --xattrs \
  --file "${PARTIAL_PATH}" \
  --directory "$(dirname "${SOURCE_DIR}")" \
  "$(basename "${SOURCE_DIR}")"

gzip --test "${PARTIAL_PATH}"
mv "${PARTIAL_PATH}" "${ARCHIVE_PATH}"
chmod 0640 "${ARCHIVE_PATH}"

readonly SIZE_BYTES="$(stat -c '%s' "${ARCHIVE_PATH}")"
readonly DURATION_SECONDS="$(( $(date +%s) - STARTED_AT ))"
log "SUCCESS archive=${ARCHIVE_NAME} bytes=${SIZE_BYTES} duration_seconds=${DURATION_SECONDS}"

trap - EXIT
