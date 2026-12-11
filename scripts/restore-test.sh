#!/bin/sh
# Proves a backup can be restored: decrypts it, restores into a scratch database, checks the
# data is really there, and drops the scratch database. Never touches the live database.
#   BACKUP_PASSPHRASE=... PGHOST=... PGUSER=... PGPASSWORD=... scripts/restore-test.sh backups/hub-XXXX.dump.enc
set -eu
umask 077
file="${1:?usage: restore-test.sh <backup file>}"
: "${BACKUP_PASSPHRASE:?set BACKUP_PASSPHRASE}"
[ -f "$file" ] || { echo "no such file: $file" >&2; exit 1; }
scratch="hub_restore_test_$$_$(date +%s)"
# The decrypted dump is the whole database in clear: keep it in a private directory with an
# unguessable name, and remove it whatever happens.
work="$(mktemp -d "${TMPDIR:-/tmp}/hub-restore.XXXXXX")"
cleanup() { psql -d postgres -qc "drop database if exists $scratch" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT INT TERM
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$file" -out "$work/dump" || { echo "RESTORE CHECK FAILED: wrong passphrase or damaged file" >&2; exit 1; }
pg_restore --list "$work/dump" > "$work/list" || { echo "RESTORE CHECK FAILED: the file is not a complete dump" >&2; exit 1; }
expected=$(grep 'TABLE DATA' "$work/list" | grep -vc 'spatial_ref_sys')
psql -d postgres -qc "create database $scratch"
psql -d "$scratch" -qc 'create extension if not exists postgis; create extension if not exists vector; create extension if not exists pg_trgm; create extension if not exists unaccent;' >/dev/null
# pg_restore reports "already exists" for the extensions made above and exits non-zero for
# that alone, so its exit status is not the test: the checks below are.
pg_restore --no-owner --dbname="$scratch" "$work/dump" 2>"$work/restore.err" || true
# Tables the dump made itself (spatial_ref_sys belongs to the PostGIS extension).
restored=$(psql -d "$scratch" -Atc "select count(*) from pg_tables where schemaname in ('public','drizzle') and tablename <> 'spatial_ref_sys'")
tenants=$(psql -d "$scratch" -Atc 'select count(*) from tenants')
users=$(psql -d "$scratch" -Atc 'select count(*) from users')
places=$(psql -d "$scratch" -Atc 'select count(*) from places')
migrations=$(psql -d "$scratch" -Atc 'select count(*) from drizzle.__drizzle_migrations')
echo "restored: tables=$restored (the dump lists $expected) tenants=$tenants users=$users places=$places migrations=$migrations"
fail() { echo "RESTORE CHECK FAILED: $1" >&2; cat "$work/restore.err" >&2; exit 1; }
[ "$restored" -ge "$expected" ] || fail "tables are missing"
[ "$tenants" -ge 1 ] || fail "no tenants"
[ "$users" -ge 1 ] || fail "no users"
[ "$migrations" -ge 1 ] || fail "no migration history"
# Any error other than "already exists" means part of the data did not come back.
if grep -i 'error' "$work/restore.err" | grep -vq 'already exists\|errors ignored on restore'; then fail "pg_restore reported errors"; fi
echo "RESTORE OK"
