#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="${BASE_DIR:-/home/ubuntu/888ga-sqlite}"
ENV_FILE="${BASE_DIR}/.env"
BACKUP_DIR="${BASE_DIR}/data/backups"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "Missing ${ENV_FILE}" >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "${ENV_FILE}"
set +a

if [[ -z "${REMOTE_SQLITE_TOKEN:-}" ]]; then
  echo "REMOTE_SQLITE_TOKEN is empty" >&2
  exit 1
fi

mkdir -p "${BACKUP_DIR}"
RESPONSE=$(curl -fsS -X POST "http://127.0.0.1:8787/v1/admin/backup" \
  -H "Authorization: Bearer ${REMOTE_SQLITE_TOKEN}")
BACKUP_PATH=$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.path || "");' "${RESPONSE}" 2>/dev/null || python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("path",""))' "${RESPONSE}")

# Map container /data/... path back to host ${BASE_DIR}/data/...
HOST_FILE="${BASE_DIR}/data/${BACKUP_PATH#/data/}"
if [[ -f "${HOST_FILE}" ]]; then
  gzip -9 -f "${HOST_FILE}"
  find "${BACKUP_DIR}" -type f -name 'main-*.sqlite.gz' -mtime +"${RETENTION_DAYS}" -delete
  echo "Backup created: ${HOST_FILE}.gz"
else
  echo "Backup file not found on host: ${HOST_FILE}" >&2
  exit 1
fi
