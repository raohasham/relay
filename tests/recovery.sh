#!/usr/bin/env bash
# Creates a private, randomly named Compose project. Never uses a caller's DB.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
tmp=$(mktemp -d)
project="relay-recovery-$(openssl rand -hex 8)"
export RELAY_DOMAIN=localhost RELAY_HTTP_BIND=127.0.0.1: RELAY_HTTPS_BIND=127.0.0.1:
export RELAY_RUNTIME_ENV="$tmp/.env.runtime" RELAY_MIGRATE_ENV="$tmp/.env.migrate"
export RELAY_IMAGE="relay-production:$project"
export DR_ADMIN_PASSWORD="$(openssl rand -hex 32)"
export DR_OWNER_PASSWORD="$(openssl rand -hex 32)"
export DR_RUNTIME_PASSWORD="$(openssl rand -hex 32)"
export RELAY_TOKEN="$(openssl rand -hex 32)"
export RELAY_WORKER_TOKEN="$(openssl rand -hex 32)"
export RELAY_PRODUCER_TOKEN="$(openssl rand -hex 32)"
export RELAY_VIEWER_TOKEN="$(openssl rand -hex 32)"
compose=(docker compose -p "$project" -f deploy/production/compose.yaml -f tests/recovery.compose.yaml)
stack() { "${compose[@]}" "$@"; }
cleanup() {
  if [[ $? -ne 0 ]]; then stack logs --tail 15 edge api >&2 || true; fi
  stack --profile release down --volumes --remove-orphans >/dev/null || true
  docker image rm "$RELAY_IMAGE" >/dev/null 2>&1 || true
  rm -rf -- "$tmp"
}
trap cleanup EXIT
# A restrictive checkout umask can leave the bind mount unreadable to a
# rootless proxy. Only the public configuration needs broad read access.
export DR_CADDYFILE="$tmp/Caddyfile"
install -m 0644 deploy/production/Caddyfile "$DR_CADDYFILE"
database() { stack exec -T dr-db "$@"; }
grant_runtime() {
  database psql -X -U relay_owner -d "$1" -v runtime_role=relay_runtime < deploy/production/grants.sql
}
runtime_config() {
  {
    printf 'DATABASE_URL=postgres://relay_runtime:%s@dr-db/%s?sslmode=disable\n' "$DR_RUNTIME_PASSWORD" "$1"
    printf 'RELAY_TOKEN=%s\nRELAY_WORKER_TOKEN=%s\nRELAY_PRODUCER_TOKEN=%s\nRELAY_VIEWER_TOKEN=%s\n' \
      "$RELAY_TOKEN" "$RELAY_WORKER_TOKEN" "$RELAY_PRODUCER_TOKEN" "$RELAY_VIEWER_TOKEN"
    printf 'RELAY_ARCHIVE_AFTER=1s\nRELAY_PURGE_AFTER=168h\nRELAY_LEASE=5s\n'
  } > "$RELAY_RUNTIME_ENV"
}
runtime_config original
printf 'DATABASE_URL=postgres://relay_owner:%s@dr-db/original?sslmode=disable\n' "$DR_OWNER_PASSWORD" > "$RELAY_MIGRATE_ENV"
stack build api
stack up -d --wait dr-db
database psql -X -U postgres -v ON_ERROR_STOP=1 <<'SQL'
\getenv owner_password OWNER_PASSWORD
\getenv runtime_password RUNTIME_PASSWORD
CREATE ROLE relay_owner LOGIN PASSWORD :'owner_password';
CREATE ROLE relay_runtime LOGIN PASSWORD :'runtime_password';
CREATE DATABASE original OWNER relay_owner;
CREATE DATABASE restored OWNER relay_owner;
SQL
stack --profile release run -T --rm migrate
rm "$RELAY_MIGRATE_ENV"
grant_runtime original
for sql in 'CREATE TABLE public.forbidden(i int)' 'DELETE FROM relay_migrations' "UPDATE relay_workspace SET name='wrong'" \
  'DELETE FROM submission_keys' 'UPDATE run_archives SET snapshot=snapshot' \
  'UPDATE run_archives SET history=history' 'UPDATE run_archives SET id=id'; do
  if database psql -X -U relay_runtime -d original -v ON_ERROR_STOP=1 -c "$sql" >"$tmp/denied" 2>&1; then
    echo "Runtime had excess privileges: $sql" >&2
    exit 1
  fi
  grep -q 'permission denied' "$tmp/denied"
done
# Exercise expiry under the runtime grants while keeping fresh archives for restore.
database psql -X -U relay_owner -d original -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO run_archives(id,snapshot,history,archived_at)
VALUES (gen_random_uuid(),'{}','[]',now()-interval '8 days');
SQL
stack up -d --wait --no-build api edge
port=$(stack port edge 443)
export RELAY_URL="https://localhost:${port##*:}" NODE_EXTRA_CA_CERTS="$tmp/ca.crt"
for attempt in {1..10}; do
  if stack exec -T edge /bin/cat /data/caddy/pki/authorities/local/root.crt > "$NODE_EXTRA_CA_CERTS" && grep -q "BEGIN CERTIFICATE" "$NODE_EXTRA_CA_CERTS"; then break; fi
  sleep 1
done
grep -q "BEGIN CERTIFICATE" "$NODE_EXTRA_CA_CERTS"
curl --noproxy localhost -fsS --retry 10 --retry-delay 1 --retry-all-errors --cacert "$NODE_EXTRA_CA_CERTS" "$RELAY_URL/readyz"
# Verify public assets from the non-root production image over the real edge.
for asset in / /relay.svg; do
  curl --noproxy localhost -fsS --cacert "$NODE_EXTRA_CA_CERTS" "$RELAY_URL$asset" >/dev/null
done
node tests/recovery.mjs seed "$tmp/run.json"
# The API archived the new run in seed, so its purge pass also committed.
test "$(database psql -X -U relay_owner -d original -At -v ON_ERROR_STOP=1 \
  -c "SELECT count(*) FROM run_archives WHERE archived_at < now()-interval '7 days'")" = 0
database pg_dump -U relay_owner -d original --format=custom --no-privileges > "$tmp/relay.dump"
stack stop api
database pg_restore -U relay_owner -d restored --single-transaction --no-owner --no-privileges < "$tmp/relay.dump"
grant_runtime restored
# Prove the old database cannot satisfy recovery checks.
database psql -X -U postgres -v ON_ERROR_STOP=1 -c 'ALTER DATABASE original ALLOW_CONNECTIONS false'
runtime_config restored
stack up -d --force-recreate --wait --no-build api
node tests/recovery.mjs verify "$tmp/run.json"
