#!/bin/sh
# Proves a backup can be restored: decrypts it, restores into a scratch database, checks the
# data is really there, and drops the scratch database. Never touches the live database.
#   BACKUP_PASSPHRASE=... PGHOST=... PGUSER=... PGPASSWORD=... scripts/restore-test.sh backups/hub-XXXX.dump.enc
set -eu
file="${1:?usage: restore-test.sh <backup file>}"
: "${BACKUP_PASSPHRASE:?set BACKUP_PASSPHRASE}"
scratch="hub_restore_test_$$"
cleanup() { psql -d postgres -qc "drop database if exists $scratch" >/dev/null 2>&1 || true; rm -f "/tmp/$scratch.dump"; }
trap cleanup EXIT
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$file" -out "/tmp/$scratch.dump"
psql -d postgres -qc "create database $scratch"
psql -d "$scratch" -qc 'create extension if not exists postgis; create extension if not exists vector; create extension if not exists pg_trgm; create extension if not exists unaccent;' >/dev/null
pg_restore --no-owner --dbname="$scratch" "/tmp/$scratch.dump" 2>/tmp/restore.err || true
tenants=$(psql -d "$scratch" -Atc 'select count(*) from tenants')
places=$(psql -d "$scratch" -Atc 'select count(*) from places')
migrations=$(psql -d "$scratch" -Atc 'select count(*) from drizzle.__drizzle_migrations')
echo "restored: tenants=$tenants places=$places migrations=$migrations"
[ "$tenants" -ge 1 ] && [ "$migrations" -ge 1 ] || { echo "RESTORE CHECK FAILED"; cat /tmp/restore.err; exit 1; }
echo "RESTORE OK"
