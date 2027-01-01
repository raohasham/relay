package api

import (
	"net/http"
	"os"
	"path"
	"regexp"
	"strings"
)

// Only the public Vite build artifacts are routable, even when the operator
// points the dashboard at a directory containing other files. OpenInRoot
// also confines symlinks. Never list directories or serve source maps.
var asset = regexp.MustCompile(`^/assets/[a-zA-Z0-9_-]+\.(js|css|woff2)$`)

func dashboard(dir string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Path
		switch name {
		case "/":
			name = "/index.html"
		case "/index.html", "/relay.svg":
		default:
			if !asset.MatchString(name) {
				http.NotFound(w, r)
				return
			}
		}
		file, err := os.OpenInRoot(dir, strings.TrimPrefix(name, "/"))
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		http.ServeContent(w, r, path.Base(name), info.ModTime(), file)
	}
}
