#!/bin/sh
# Encrypted dump of the whole database, then delete dumps older than BACKUP_KEEP_DAYS.
#   BACKUP_PASSPHRASE=... PGHOST=... PGUSER=... PGPASSWORD=... PGDATABASE=... scripts/backup.sh [directory]
# From the host, with the compose database:  docker compose run --rm -T backup-once ... (see docs/runbook.md)
# The file is AES-256 encrypted; without the passphrase it is unreadable. Keep the passphrase
# somewhere other than the machine that holds the backups.
set -eu
dir="${1:-backups}"
: "${BACKUP_PASSPHRASE:?set BACKUP_PASSPHRASE}"
mkdir -p "$dir"
out="$dir/hub-$(date -u +%Y%m%dT%H%M%SZ).dump.enc"
tmp="$out.partial"
pg_dump --format=custom --no-owner | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -out "$tmp"
# An empty or truncated file must never look like a backup.
[ "$(wc -c < "$tmp")" -gt 1024 ] || { rm -f "$tmp"; echo "backup too small, discarded" >&2; exit 1; }
mv "$tmp" "$out"
find "$dir" -name 'hub-*.dump.enc' -mtime +"${BACKUP_KEEP_DAYS:-14}" -delete
echo "wrote $out"
