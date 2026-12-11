#!/bin/sh
# Update a running install: refuse unsafe settings, back up, rebuild, restart.
#   scripts/deploy.sh
set -eu
[ -f .env ] || { echo "no .env: run  node scripts/init-env.mjs  first" >&2; exit 1; }
# .env is a list of NAME=value lines, not a shell script: it is read, never run. (Running
# it would break on a value with a space in it, and would execute anything written as $(...).)
env_value() { sed -n "s/^$1=//p" .env | tail -n 1 | sed -e 's/\r$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"; }
for bad in "JWT_SECRET:dev-only" "POSTGRES_PASSWORD:hub_dev_password" "APP_DB_PASSWORD:hub_app_dev_password" "S3_SECRET_KEY:hub_dev_s3_secret" "SEED_OWNER_PASSWORD:change-me-now-please"; do
  name="${bad%%:*}"; marker="${bad#*:}"
  value="$(env_value "$name")"
  case "$value" in *"$marker"*) echo "refusing to deploy: $name still has the development value" >&2; exit 1;; esac
done
for needed in JWT_SECRET POSTGRES_PASSWORD APP_DB_PASSWORD S3_SECRET_KEY BACKUP_PASSPHRASE; do
  [ -n "$(env_value "$needed")" ] || { echo "refusing to deploy: $needed is not set in .env" >&2; exit 1; }
done
paid="$(env_value PAID_SERVICES_ENABLED)"
[ "${paid:-false}" = "false" ] || echo "NOTE: PAID_SERVICES_ENABLED=true, paid connectors may spend money"
if docker compose ps --status running postgres | grep -q postgres; then
  echo "backing up before the update"
  docker compose --profile backup run --rm --no-deps --entrypoint /scripts/backup.sh backup /backups
fi
docker compose up --build -d
docker compose ps
