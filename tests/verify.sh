#!/usr/bin/env bash
# Run the full local suite with a fresh PostgreSQL service and API credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
unset "${!RELAY_@}" DATABASE_URL TEST_DATABASE_URL
pid=
db=
tmp=$(mktemp -d)
cleanup() {
  if [[ -n ${pid:-} ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  if [[ -n ${db:-} ]]; then docker stop "$db" >/dev/null || true; fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT

npm ci
if [[ -z ${CHROMIUM_PATH:-} ]]; then npx playwright install chromium; fi

password=$(openssl rand -hex 32)
db=$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_DB=relay_test \
  -e POSTGRES_PASSWORD="$password" postgres:17-alpine)
for attempt in {1..30}; do
  if docker exec "$db" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres
address=$(docker port "$db" 5432/tcp)
export TEST_DATABASE_URL="postgres://postgres:$password@$address/relay_test?sslmode=disable"
make check
bash scripts/release.sh "$tmp/artifacts"
bash tests/release.sh "$tmp/artifacts"

export RELAY_ADDR=127.0.0.1:3100
export RELAY_URL="http://$RELAY_ADDR"
export RELAY_TOKEN="$(openssl rand -hex 32)"
export RELAY_VIEWER_TOKEN="$(openssl rand -hex 32)"
DATABASE_URL="$TEST_DATABASE_URL" RELAY_LEASE=2s bin/relay &
pid=$!
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$RELAY_URL/readyz"
kill -0 "$pid"
npm run e2e
npm run browser

bash tests/recovery.sh
