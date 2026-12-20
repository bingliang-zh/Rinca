#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 6 && "$1" == --data-dir && "$3" == --from && "$4" == 20260702.1 && "$5" == --to && "$6" == 20260702.2 ]] || {
  echo 'Expected --data-dir DIR --from 20260702.1 --to 20260702.2' >&2
  exit 2
}
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
python3 "$ROOT/deploy/scripts/preview-data.py" migrate-fleet "$2/hub.db"
