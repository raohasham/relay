#!/usr/bin/env sh
# Collect the license texts for components in the distributed server and UI.
set -eu
dest=${2:?Expected a destination directory}
mkdir -p "$dest"
case "${1:-}" in
  server)
    cp "$(go env GOROOT)/LICENSE" "$dest/Go"
    modules=$(go list -deps -f '{{if .Module}}{{if not .Module.Main}}{{.Module.Path}}@{{.Module.Version}} {{.Module.Dir}}{{end}}{{end}}' ./cmd/relay)
    printf '%s\n' "$modules" | sort -u | while read -r name dir; do
      [ -n "$name" ] || continue
      cp "$dir/LICENSE" "$dest/$(printf '%s' "$name" | tr / _)"
    done
    ;;
  ui)
    for dep in react react-dom scheduler lucide-react @fontsource-variable/inter; do
      cp "node_modules/$dep/LICENSE" "$dest/$(printf '%s' "$dep" | tr / _)"
    done
    ;;
  *) echo "Expected server or ui" >&2; exit 1 ;;
esac
