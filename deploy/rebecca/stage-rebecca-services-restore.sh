#!/usr/bin/env bash
set -Eeuo pipefail

readonly MOUNT_DIR="/mnt/riko-space"
readonly BACKUP_DIR="${MOUNT_DIR}/rebecca"

if ! mountpoint -q "${MOUNT_DIR}"; then
  mount "${MOUNT_DIR}"
fi
timeout 20 stat "${BACKUP_DIR}" >/dev/null

archive_name="${1:-}"
if [[ -z "${archive_name}" ]]; then
  archive_name="$({
    find "${BACKUP_DIR}" -maxdepth 1 -type f \
      -name 'Services_*_bak.tar.gz' -printf '%T@ %f\n'
  } | sort -nr | awk 'NR == 1 { print $2 }')"
fi

if [[ ! "${archive_name}" =~ ^Services_[0-9]{8}_[0-9]{6}_bak\.tar\.gz$ ]]; then
  printf 'Invalid archive basename: %s\n' "${archive_name}" >&2
  exit 2
fi

readonly ARCHIVE_PATH="${BACKUP_DIR}/${archive_name}"
if [[ ! -f "${ARCHIVE_PATH}" ]]; then
  printf 'Archive not found: %s\n' "${ARCHIVE_PATH}" >&2
  exit 1
fi

gzip --test "${ARCHIVE_PATH}"

if tar --list --gzip --file "${ARCHIVE_PATH}" | \
  grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  printf 'Unsafe path found in archive; refusing to extract.\n' >&2
  exit 1
fi

readonly STAGE_DIR="$(mktemp -d -p /home/bl Services-restore-stage.XXXXXXXX)"
tar \
  --extract \
  --gzip \
  --acls \
  --xattrs \
  --same-owner \
  --file "${ARCHIVE_PATH}" \
  --directory "${STAGE_DIR}"

if [[ ! -d "${STAGE_DIR}/Services" ]]; then
  printf 'Archive did not contain the expected Services directory.\n' >&2
  exit 1
fi

printf 'Restore staged successfully.\n'
printf 'Archive: %s\n' "${ARCHIVE_PATH}"
printf 'Staged Services: %s\n' "${STAGE_DIR}/Services"
printf 'Nothing under /home/bl/Services was changed.\n'
