#!/usr/bin/env bash
# Build from a committed snapshot. Local credentials, ignored files and
# stale workspace build outputs must never be included.
set -euo pipefail
umask 022
cd "$(dirname "$0")/.."
revision=$(git rev-parse HEAD)
epoch=$(git show -s --format=%ct "$revision")
version=$(git show "$revision:sdk/package.json" | node --input-type=module -e 'import fs from "node:fs"; console.log(JSON.parse(fs.readFileSync(0)).version)')
out=${1:-"dist/relay-$version"}
mkdir -p "$out"
out=$(cd "$out" && pwd)
if [[ -n $(ls -A "$out") ]]; then
  echo "Use an empty output directory" >&2
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
git archive --format=zip --prefix=relay/ -o "$out/relay-$version-source.zip" "$revision"
git archive --prefix=src/ "$revision" | tar -xf - -C "$tmp"
cd "$tmp/src"
cmp LICENSE sdk/LICENSE
npm ci --prefer-offline --no-fund --no-audit
npm run build
npm pack --workspace sdk --ignore-scripts --pack-destination "$out"
go mod download
go mod verify
dest="$tmp/relay"
mkdir -p "$dest/bin" "$dest/web" "$dest/licenses"
export GOOS=linux GOARCH=amd64 CGO_ENABLED=0
go build -buildvcs=false -trimpath -ldflags="-s -w -X main.version=$version+$revision" -o "$dest/bin/relay" ./cmd/relay
cp -r web/dist "$dest/web/"
mkdir -p "$dest/sdk" "$dest/deploy/production"
cp sdk/README.md "$dest/sdk/"
cp deploy/production/grants.sql "$dest/deploy/production/"
cp README.md OPERATIONS.md VERIFICATION.md LICENSE "$dest/"
printf '%s\n' "$revision" > "$dest/REVISION"
cp "$(go env GOROOT)/LICENSE" "$dest/licenses/Go"
go list -deps -f '{{if .Module}}{{if not .Module.Main}}{{.Module.Path}}@{{.Module.Version}} {{.Module.Dir}}{{end}}{{end}}' ./cmd/relay |
  sort -u | while read -r name dir; do
    [[ -n "$name" ]] || continue
    cp "$dir/LICENSE" "$dest/licenses/${name//\//_}"
  done
for dep in react react-dom scheduler lucide-react @fontsource-variable/inter; do
  cp "node_modules/$dep/LICENSE" "$dest/licenses/${dep//\//_}"
done
tar --sort=name --mtime="@$epoch" --owner=0 --group=0 --numeric-owner -C "$tmp" -cf - relay | gzip -n > "$out/relay-$version-linux-amd64.tar.gz"
cd "$out"
sha256sum ./*.tgz ./*.tar.gz ./*.zip > SHA256SUMS
sha256sum -c SHA256SUMS
