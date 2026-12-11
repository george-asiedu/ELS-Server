#!/usr/bin/env bash
#
# Nightly database backup (zuri-backup.timer). Keeps 14 days in
# /var/backups/zuri and, when BACKUP_BUCKET is set, copies each to S3 so losing
# the server never means losing the data.
#
# Encrypted: with BACKUP_AGE_RECIPIENT set (an age public key, "age1…"), the
# dump is encrypted as it is written, so no readable copy ever touches the
# disk. The server only has the public key: it can make backups but not open
# them. The private key stays with the owner (docs/DEPLOYMENT.md, "Backups").
#
# Restore (into a scratch database first, to check it):
#   age -d -i key.txt zuri-<stamp>.dump.age | pg_restore --dbname="<URL>" --clean --if-exists --no-owner
set -euo pipefail
: "${DATABASE_URL:?DATABASE_URL is required}"

DIR="${ZURI_BACKUP_DIR:-/var/backups/zuri}"
STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
umask 077
PART=""
# A failed run leaves nothing behind that could be mistaken for a backup.
trap '[ -n "${PART}" ] && rm -f -- "${PART}"' EXIT

if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
  FILE="${DIR}/zuri-${STAMP}.dump.age"
  PART="${FILE}.part"
  # Written under a temporary name, so a failed run never leaves a broken file
  # that looks like a good backup.
  pg_dump "${DATABASE_URL}" --format=custom --no-owner --no-privileges \
    | age --encrypt --recipient "${BACKUP_AGE_RECIPIENT}" --output "${PART}"
  mv "${PART}" "${FILE}"
else
  echo "WARNING: BACKUP_AGE_RECIPIENT is not set, so this backup is NOT encrypted (docs/DEPLOYMENT.md)." >&2
  FILE="${DIR}/zuri-${STAMP}.dump"
  PART="${FILE}.part"
  pg_dump "${DATABASE_URL}" --format=custom --no-owner --no-privileges --file="${PART}"
  mv "${PART}" "${FILE}"
fi
PART=""
echo "Backup written: ${FILE} ($(du -h "${FILE}" | cut -f1))"

if [ -n "${BACKUP_BUCKET:-}" ]; then
  aws s3 cp "${FILE}" "s3://${BACKUP_BUCKET}/postgres/$(basename "${FILE}")" \
    --sse AES256 --storage-class STANDARD_IA --only-show-errors
  echo "Copied to s3://${BACKUP_BUCKET}/postgres/$(basename "${FILE}")"
fi

find "${DIR}" \( -name 'zuri-*.dump' -o -name 'zuri-*.dump.age' -o -name 'zuri-*.part' \) -mtime +14 -delete
