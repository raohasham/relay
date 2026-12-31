package api

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/raohasham/relay/internal/engine"
)

type Server struct {
	Store                      *engine.Store
	Token, WorkerToken, WebDir string
	Dev                        bool
}

type endpoint func(*http.Request) (any, error)

func decode[T any](r *http.Request, fn func(context.Context, T) (any, error)) (any, error) {
	var v T
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&v); err != nil {
		return nil, engine.ErrInvalid
	}
	if dec.Decode(&struct{}{}) != io.EOF {
		return nil, engine.ErrInvalid
	}
	return fn(r.Context(), v)
}
func authorized(r *http.Request, key string) bool {
	return key != "" && subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+key)) == 1
}

func respond(w http.ResponseWriter, code int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	if code != 204 {
		_ = json.NewEncoder(w).Encode(data)
	}
}
func (s Server) route(worker bool, fn endpoint) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !s.Dev && !authorized(r, s.Token) && !(worker && authorized(r, s.WorkerToken)) {
			respond(w, 401, map[string]string{"error": "API token required"})
			return
		}
		if r.Method == "POST" && !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
			respond(w, 415, map[string]string{"error": "Expected application/json"})
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 512<<10)
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		data, err := fn(r.WithContext(ctx))
		if err == nil {
			if data == nil {
				respond(w, 204, nil)
			} else {
				respond(w, 200, data)
			}
			return
		}
		code, msg := 500, "Internal server error"
		switch {
		case errors.Is(err, engine.ErrInvalid):
			code, msg = 400, err.Error()
		case engine.IsInputError(err):
			code, msg = 400, "Invalid value"
		case errors.Is(err, engine.ErrMissing):
			code, msg = 404, err.Error()
		case errors.Is(err, engine.ErrConflict):
			code, msg = 409, err.Error()
		case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
			code, msg = 503, "Request interrupted"
		default:
			slog.Error("request failed", "route", r.Pattern, "error", err)
		}
		respond(w, code, map[string]string{"error": msg})
	}
}
func number(s string, fallback int) int {
	if s == "" {
		return fallback
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return -1
	}
	return n
}

func (s Server) Handler() http.Handler {
	mux := http.NewServeMux()
	db := s.Store
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { respond(w, 200, "ok") })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), time.Second)
		defer cancel()
		if db.Pool.Ping(ctx) != nil {
			respond(w, 503, "unavailable")
			return
		}
		respond(w, 200, "ready")
	})
	mux.HandleFunc("GET /v1/info", s.route(false, func(r *http.Request) (any, error) { return map[string]bool{"dev": s.Dev}, nil }))
	mux.HandleFunc("GET /v1/runs", s.route(false, func(r *http.Request) (any, error) {
		q := r.URL.Query()
		return db.List(r.Context(), engine.Filter{Status: q.Get("status"), Search: q.Get("q"), Workflow: q.Get("workflow"), Cursor: q.Get("cursor"), Hours: number(q.Get("hours"), 0), Limit: number(q.Get("limit"), 25)})
	}))
	mux.HandleFunc("GET /metrics", s.metrics)
	mux.HandleFunc("GET /v1/stats", s.route(false, statsHandler(db)))
	mux.HandleFunc("GET /v1/workflows", s.route(false, func(r *http.Request) (any, error) { return db.Workflows(r.Context()) }))
	mux.HandleFunc("GET /v1/workers", s.route(false, func(r *http.Request) (any, error) { return db.Workers(r.Context()) }))
	mux.HandleFunc("POST /v1/workers", s.route(true, func(r *http.Request) (any, error) {
		return decode(r, func(ctx context.Context, w engine.Worker) (any, error) { return nil, db.Register(ctx, w) })
	}))
	mux.HandleFunc("POST /v1/runs", s.route(false, func(r *http.Request) (any, error) {
		return decode(r, func(ctx context.Context, v engine.Request) (any, error) {
			id, err := db.Enqueue(ctx, v)
			return map[string]string{"id": id}, err
		})
	}))
	mux.HandleFunc("GET /v1/runs/{id}", s.route(false, func(r *http.Request) (any, error) {
		return db.Get(r.Context(), r.PathValue("id"))
	}))
	mux.HandleFunc("POST /v1/claim", s.route(true, func(r *http.Request) (any, error) {
		return decode(r, func(ctx context.Context, w engine.Worker) (any, error) {
			job, err := db.Claim(ctx, w)
			if job == nil {
				return nil, err
			}
			return job, err
		})
	}))
	for _, action := range []string{"cancel", "redrive", "heartbeat", "begin", "checkpoint", "sleep", "fail", "complete"} {
		mux.HandleFunc("POST /v1/runs/{id}/"+action, s.route(action != "cancel" && action != "redrive", func(r *http.Request) (any, error) {
			return decode(r, func(ctx context.Context, a engine.Action) (any, error) {
				return nil, db.Apply(ctx, r.PathValue("id"), action, a)
			})
		}))
	}
	mux.HandleFunc("GET /v1/schedules", s.route(false, func(r *http.Request) (any, error) { return db.Schedules(r.Context()) }))
	mux.HandleFunc("POST /v1/schedules", s.route(false, func(r *http.Request) (any, error) {
		return decode(r, func(ctx context.Context, v engine.Schedule) (any, error) { return db.Schedule(ctx, v) })
	}))
	mux.HandleFunc("DELETE /v1/schedules/{id}", s.route(false, func(r *http.Request) (any, error) {
		return nil, db.DeleteSchedule(r.Context(), r.PathValue("id"))
	}))
	mux.HandleFunc("GET /v1/", http.NotFound)
	if s.WebDir != "" {
		mux.Handle("GET /", http.FileServer(http.Dir(s.WebDir)))
	}
	protected := http.NewCrossOriginProtection().Handler(mux)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
		w.Header().Set("Referrer-Policy", "no-referrer")
		protected.ServeHTTP(w, r)
	})
}
