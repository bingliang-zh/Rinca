# Rebecca Services Backup and Restore

This file is intentionally stored at `/home/bl/Services/Readme.md`, so every
Services backup contains the instructions needed to rebuild the backup job and
stage a restore.

## Current backup contract

- Source: `/home/bl/Services`
- SMB share: `smb://matrix.example.invalid/bot-space`
- Boot mount: `/mnt/riko-space`
- Backup directory: `/mnt/riko-space/rebecca`
- Archive name: `Services_YYYYMMDD_HHMMSS_bak.tar.gz`
- Shared log: `/mnt/riko-space/rebecca/services-backup.log`
- Local fallback log: `/var/log/rebecca-services-backup.log`
- Schedule: every day at `00:00 Asia/Shanghai` (`16:00 UTC` on Rebecca)
- Retention: none; archives are not deleted automatically

The SMB password is deliberately **not** stored under `Services` or in its
backups. The password source is `/home/bl/riko-space.key`; it must be protected
and recovered separately.

## Strata context capacity

In `/home/bl/Services/strata/strata-nvfp4-coexist.json`, use `--batch-max-context 262144` with `parallel: 4` to prevent `BGEN-LONG` when an uncapped request reserves the remaining 256K context. Restart `strata.service` and verify `engine.batch_ctx=262144` and `engine.batch_slots=4` in `/metrics`.

On 2026-11-11, Hub concurrent short and mixed ~93K/~216K requests passed in `strata-exclusive`; slot VRAM rose from ~2.24 to ~3.79 GiB total. In `strata-comfyui`, a ~93K request and three concurrent short requests passed and ComfyUI HTTP was ready; generation workloads and their GPU headroom were not tested.

## Recreate the SMB boot mount

The password file is a single line containing only the password. Recreate the
root-only CIFS credentials file without printing the password:

```bash
sudo chmod 0600 /home/bl/riko-space.key
sudo install -d -o root -g root -m 0700 /etc/samba/credentials
sudo sh -c 'umask 077
credential=/etc/samba/credentials/riko-space
printf "username=riko\npassword=" > "$credential"
tr -d "\r\n" < /home/bl/riko-space.key >> "$credential"
printf "\n" >> "$credential"'
sudo chown root:root /etc/samba/credentials/riko-space
sudo chmod 0600 /etc/samba/credentials/riko-space
sudo install -d -o bl -g bl -m 0750 /mnt/riko-space
```

Add this single line to `/etc/fstab`:

```fstab
//matrix.example.invalid/bot-space /mnt/riko-space cifs credentials=/etc/samba/credentials/riko-space,uid=1000,gid=1000,forceuid,forcegid,dir_mode=0750,file_mode=0640,vers=3.1.1,iocharset=utf8,nosuid,nodev,noexec,_netdev,nofail,x-systemd.device-timeout=15s,x-systemd.mount-timeout=30s 0 0
```

Validate and mount it:

```bash
sudo findmnt --verify --tab-file /etc/fstab
sudo systemctl daemon-reload
sudo mount /mnt/riko-space
findmnt /mnt/riko-space
sudo -u bl mkdir -p /mnt/riko-space/rebecca
```

## Backup script

Install the following as `/usr/local/sbin/backup-rebecca-services`, owned by
`root:root` with mode `0750`:

```bash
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
```

Verify the installed script:

```bash
sudo chown root:root /usr/local/sbin/backup-rebecca-services
sudo chmod 0750 /usr/local/sbin/backup-rebecca-services
sudo bash -n /usr/local/sbin/backup-rebecca-services
```

## Recreate the cron job

Create `/etc/cron.d/rebecca-services-backup`, owned by `root:root` with mode
`0644`, with exactly this content:

```cron
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
MAILTO=""

# Rebecca uses UTC. 16:00 UTC is 00:00 the next day in Asia/Shanghai.
0 16 * * * root /usr/local/sbin/backup-rebecca-services >> /var/log/rebecca-services-backup.log 2>&1
```

Then activate and test it:

```bash
sudo chown root:root /etc/cron.d/rebecca-services-backup
sudo chmod 0644 /etc/cron.d/rebecca-services-backup
sudo systemctl restart cron
sudo systemctl is-active cron
sudo /usr/local/sbin/backup-rebecca-services
tail -20 /mnt/riko-space/rebecca/services-backup.log
```

## Safe restore script

This script deliberately restores into a new staging directory. It does not
overwrite live Services data or stop containers. Save it as
`/usr/local/sbin/stage-rebecca-services-restore`, owned by `root:root` with mode
`0750`.

With no argument it selects the newest archive. An explicit archive basename
may be supplied as the first argument.

```bash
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
```

Install and syntax-check it:

```bash
sudo chown root:root /usr/local/sbin/stage-rebecca-services-restore
sudo chmod 0750 /usr/local/sbin/stage-rebecca-services-restore
sudo bash -n /usr/local/sbin/stage-rebecca-services-restore
```

Run a restore drill against the newest backup:

```bash
sudo /usr/local/sbin/stage-rebecca-services-restore
```

Compare the staged tree before making any production change:

```bash
sudo diff -qr /home/bl/Services /home/bl/Services-restore-stage.XXXXXXXX/Services
```

Replacing `/home/bl/Services` is intentionally not automated. Stop every
service/container with a bind mount under Services, preserve the current tree
under a timestamped name, activate the staged tree, and start/health-check each
service separately.

## Emergency: read this README without restoring

List available backups:

```bash
find /mnt/riko-space/rebecca -maxdepth 1 -type f \
  -name 'Services_*_bak.tar.gz' -printf '%T@ %f\n' | sort -nr
```

Print this README directly from an archive:

```bash
tar -xOzf /mnt/riko-space/rebecca/Services_YYYYMMDD_HHMMSS_bak.tar.gz \
  Services/Readme.md
```
