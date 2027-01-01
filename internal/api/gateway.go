package api

import (
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/raohasham/relay/internal/engine"
)

type Role string

const (
	Operator Role = "operator"
	Viewer   Role = "viewer"
	Worker   Role = "worker"
	Producer Role = "producer"
)

type Credential struct {
	Secret string
	Role   Role
}
type Server struct {
	Store           *engine.Store
	Tenant          string
	Credentials     []Credential
	Dev             bool
	SubmissionLimit int
	submissions     *submissions
}

type roleKey struct{}

func role(r *http.Request) Role { return r.Context().Value(roleKey{}).(Role) }

type binding struct {
	role    Role
	handler http.Handler
}

// Every tenant has its own SQL pool, maintenance loops, mux and dashboard
// cache. Requests cannot select a tenant by URL, header or body field.
func Gateway(servers []Server, webDir string) (http.Handler, error) {
	if len(servers) == 0 {
		return nil, errors.New("no workspaces")
	}
	tokens := map[[32]byte]binding{}
	names := map[string]bool{}
	var dev http.Handler
	for _, s := range servers {
		if names[s.Tenant] || !engine.Name.MatchString(s.Tenant) {
			return nil, errors.New("invalid or repeated workspace")
		}
		if s.SubmissionLimit < 0 || s.SubmissionLimit > 4096 {
			return nil, errors.New("submission limit must be between 1 and 4096")
		}
		names[s.Tenant] = true
		handler := s.routes()
		if s.Dev {
			if len(servers) != 1 || len(s.Credentials) != 0 {
				return nil, errors.New("development mode requires exactly one unauthenticated workspace")
			}
			dev = handler
			continue
		}
		if len(s.Credentials) == 0 {
			return nil, errors.New("workspace has no credentials")
		}
		for _, c := range s.Credentials {
			switch c.Role {
			case Operator, Viewer, Worker, Producer:
			default:
				return nil, errors.New("invalid role")
			}
			if len(c.Secret) < 32 || strings.ContainsAny(c.Secret, " \t\r\n") {
				return nil, errors.New("each token must have at least 32 bytes without whitespace")
			}
			key := sha256.Sum256([]byte(c.Secret))
			if _, dup := tokens[key]; dup {
				return nil, errors.New("tokens cannot be reused across roles or workspaces")
			}
			tokens[key] = binding{c.Role, handler}
		}
	}
	authenticate := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		b := binding{Operator, dev}
		if dev == nil {
			token, bearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
			grant, ok := tokens[sha256.Sum256([]byte(token))]
			if !bearer || !ok || len(r.Header.Values("Authorization")) != 1 {
				respond(w, 401, map[string]string{"error": "API token required"})
				return
			}
			b = grant
		}
		b.handler.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), roleKey{}, b.role)))
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/", authenticate)
	mux.HandleFunc("/metrics", authenticate)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { respond(w, 200, "ok") })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		for _, s := range servers {
			var writable bool
			err := s.Store.Pool.QueryRow(ctx, "SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off'").Scan(&writable)
			if err != nil || !writable {
				respond(w, 503, "unavailable")
				return
			}
		}
		respond(w, 200, "ready")
	})
	if webDir != "" {
		files := dashboard(webDir)
		mux.HandleFunc("GET /{$}", files)
		mux.HandleFunc("GET /index.html", files)
		mux.HandleFunc("GET /relay.svg", files)
		mux.HandleFunc("GET /assets/", files)
	}
	protected := http.NewCrossOriginProtection().Handler(mux)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
		w.Header().Set("Referrer-Policy", "no-referrer")
		protected.ServeHTTP(w, r)
	}), nil
}
