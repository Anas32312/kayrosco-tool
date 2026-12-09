#!/bin/sh
# Update a running install: refuse unsafe settings, back up, rebuild, restart.
#   scripts/deploy.sh
set -eu
[ -f .env ] || { echo "no .env: run  node scripts/init-env.mjs  first" >&2; exit 1; }
set -a; . ./.env; set +a
for bad in "JWT_SECRET:dev-only" "POSTGRES_PASSWORD:hub_dev_password" "APP_DB_PASSWORD:hub_app_dev_password" "S3_SECRET_KEY:hub_dev_s3_secret" "SEED_OWNER_PASSWORD:change-me-now-please"; do
  name="${bad%%:*}"; marker="${bad#*:}"
  eval "value=\${$name:-}"
  case "$value" in *"$marker"*) echo "refusing to deploy: $name still has the development value" >&2; exit 1;; esac
done
[ "${PAID_SERVICES_ENABLED:-false}" = "false" ] || echo "NOTE: PAID_SERVICES_ENABLED=true, paid connectors may spend money"
if docker compose ps --status running postgres | grep -q postgres; then
  echo "backing up before the update"
  docker compose --profile backup run --rm --no-deps --entrypoint /scripts/backup.sh backup /backups
fi
docker compose up --build -d
docker compose ps
