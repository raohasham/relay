#!/usr/bin/env bash
# Run on Linux amd64. Supply a disposable, migration-capable PostgreSQL database.
set -euo pipefail
: "${TEST_DATABASE_URL:?Set TEST_DATABASE_URL to a disposable database}"
cd "$(dirname "$0")/.."
root=$PWD
out=$(cd "${1:?Pass the release directory}" && pwd)
tmp=$(mktemp -d)
cleanup() {
  if [[ -n ${pid:-} ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
(cd "$out" && sha256sum -c SHA256SUMS)
unzip -tq "$out"/*-source.zip
tar -xzf "$out"/*-linux-amd64.tar.gz -C "$tmp"
mkdir "$tmp/consumer"
cd "$tmp/consumer"
echo '{"private":true,"type":"module"}' > package.json
npm install --offline --ignore-scripts --no-audit --no-fund "$out"/*.tgz
sdk=node_modules/@relay/workflow
cmp "$tmp/relay/LICENSE" "$sdk/LICENSE"
version=$(node -p "require('./$sdk/package.json').version")
cp "$root/tests/consumer.mts" .
echo 'export default (amount) => amount * 2' > compute.mjs
"$root/node_modules/.bin/tsc" --strict --module NodeNext --target es2023 --lib es2023,dom consumer.mts
cd "$tmp/relay"
test "$(bin/relay version)" = "relay $version+$(cat REVISION)"
export RELAY_TOKEN="$(openssl rand -hex 32)"
export RELAY_ADDR="127.0.0.1:${RELAY_PACKAGE_TEST_PORT:-3148}"
export RELAY_URL="http://$RELAY_ADDR"
# Ignore application configuration inherited from a developer's shell.
env -i PATH="$PATH" DATABASE_URL="$TEST_DATABASE_URL" bin/relay migrate
env -i PATH="$PATH" DATABASE_URL="$TEST_DATABASE_URL" RELAY_AUTO_MIGRATE=false RELAY_TOKEN="$RELAY_TOKEN" RELAY_ADDR="$RELAY_ADDR" bin/relay &
pid=$!
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$RELAY_URL/readyz"
kill -0 "$pid"
curl -fsS "$RELAY_URL/" | grep -q '<title>Relay'
for file in web/dist/assets/*; do
  curl -fsS "$RELAY_URL/${file#web/dist/}" | cmp "$file" -
done
cd "$tmp/consumer"
node consumer.mjs
