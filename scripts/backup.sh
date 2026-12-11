#!/bin/sh
# Encrypted dump of the whole database, then delete dumps older than BACKUP_KEEP_DAYS.
#   BACKUP_PASSPHRASE=... PGHOST=... PGUSER=... PGPASSWORD=... PGDATABASE=... scripts/backup.sh [directory]
# From the host, with the compose database:  docker compose run --rm -T backup-once ... (see docs/runbook.md)
# The file is AES-256 encrypted; without the passphrase it is unreadable. Keep the passphrase
# somewhere other than the machine that holds the backups.
set -eu
# Files made here are readable by this user only.
umask 077
dir="${1:-backups}"
: "${BACKUP_PASSPHRASE:?set BACKUP_PASSPHRASE}"
mkdir -p "$dir"
out="$dir/hub-$(date -u +%Y%m%dT%H%M%SZ).dump.enc"
# Work in a private directory with an unguessable name, removed whatever happens.
work="$(mktemp -d "$dir/.backup.XXXXXX")"
trap 'rm -rf "$work"' EXIT INT TERM
# The dump goes to a file first, not straight into a pipe: in a pipe a pg_dump that dies
# half-way would go unnoticed and leave a truncated file that looks like a backup.
pg_dump --format=custom --no-owner --file="$work/dump" || { echo "pg_dump failed, no backup written" >&2; exit 1; }
# Proof that the dump is complete and readable: its table of contents can be listed.
pg_restore --list "$work/dump" > "$work/list" || { echo "the dump is not readable, no backup written" >&2; exit 1; }
grep -q 'TABLE DATA public tenants' "$work/list" || { echo "the dump has no data in it, no backup written" >&2; exit 1; }
openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -in "$work/dump" -out "$work/enc" || { echo "encryption failed, no backup written" >&2; exit 1; }
mv "$work/enc" "$out"
find "$dir" -name 'hub-*.dump.enc' -mtime +"${BACKUP_KEEP_DAYS:-14}" -delete
echo "wrote $out ($(grep -c 'TABLE DATA' "$work/list") tables)"
