package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/raohasham/relay/internal/engine"
)

type endpoint func(*http.Request) (any, error)

func decode[T any](r *http.Request, fn func(context.Context, T) (any, error)) (any, error) {
	var v *T
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	err := dec.Decode(&v)
	if err == nil && v != nil {
		if err = dec.Decode(&struct{}{}); err == io.EOF {
			return fn(r.Context(), *v)
		}
	}
	if tooLarge, ok := errors.AsType[*http.MaxBytesError](err); ok {
		return nil, tooLarge
	}
	return nil, engine.ErrInvalid
}
func respond(w http.ResponseWriter, code int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	if code != 204 {
		_ = json.NewEncoder(w).Encode(data)
	}
}
func (s Server) route(permission Role, fn endpoint) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if role(r) != Operator && role(r) != permission {
			respond(w, 403, map[string]string{"error": "Insufficient permissions"})
			return
		}
		if r.Method == "POST" {
			media, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			charset := params["charset"]
			if err != nil || media != "application/json" || len(r.Header.Values("Content-Type")) != 1 || (charset != "" && !strings.EqualFold(charset, "utf-8")) {
				respond(w, 415, map[string]string{"error": "Expected application/json"})
				return
			}
		}
		if permission == Producer {
			if !s.submissions.enter(w) {
				return
			}
			defer func() { <-s.submissions.active }()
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
		_, oversized := errors.AsType[*http.MaxBytesError](err)
		switch {
		case oversized:
			code, msg = 413, "Request body exceeds 512 KiB"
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

func (s Server) routes() http.Handler {
	if s.SubmissionLimit == 0 {
		s.SubmissionLimit = 128
	}
	s.submissions = &submissions{active: make(chan struct{}, s.SubmissionLimit)}
	mux := http.NewServeMux()
	db := s.Store
	mux.HandleFunc("GET /v1/info", s.route(Viewer, func(r *http.Request) (any, error) {
		return map[string]any{"dev": s.Dev, "tenant": s.Tenant, "role": role(r)}, nil
	}))
	mux.HandleFunc("GET /v1/runs", s.route(Viewer, func(r *http.Request) (any, error) {
		q := r.URL.Query()
		return db.List(r.Context(), engine.Filter{Status: q.Get("status"), Search: q.Get("q"), Workflow: q.Get("workflow"), Cursor: q.Get("cursor"), Hours: number(q.Get("hours"), 0), Limit: number(q.Get("limit"), 25)})
	}))
	mux.HandleFunc("GET /metrics", s.metrics)
	mux.HandleFunc("GET /v1/archive", s.route(Viewer, func(r *http.Request) (any, error) { return db.Archives(r.Context(), r.URL.Query().Get("cursor")) }))
	mux.HandleFunc("GET /v1/stats", s.route(Viewer, statsHandler(db)))
	mux.HandleFunc("GET /v1/workflows", s.route(Viewer, func(r *http.Request) (any, error) { return db.Workflows(r.Context()) }))
	mux.HandleFunc("GET /v1/workers", s.route(Viewer, func(r *http.Request) (any, error) { return db.Workers(r.Context()) }))
	mux.HandleFunc("POST /v1/workers", s.route(Worker, func(r *http.Request) (any, error) {
		return decode(r, func(ctx context.Context, w engine.Worker) (any, error) { return nil, db.Register(ctx, w) })
	}))
	mux.HandleFunc("POST /v1/runs", s.route(Producer, func(r *http.Request) (any, error) {
		return decode(r, func(ctx context.Context, v engine.Request) (any, error) {
			id, err := db.Enqueue(ctx, v)
			return map[string]string{"id": id}, err
		})
	}))
	mux.HandleFunc("GET /v1/runs/{id}", s.route(Viewer, func(r *http.Request) (any, error) {
		return db.Get(r.Context(), r.PathValue("id"))
	}))
	mux.HandleFunc("POST /v1/leases", s.route(Worker, func(r *http.Request) (any, error) {
		return decode(r, func(ctx context.Context, refs []engine.LeaseRef) (any, error) { return db.ValidLeases(ctx, refs) })
	}))
	mux.HandleFunc("POST /v1/claim", s.route(Worker, func(r *http.Request) (any, error) {
		return decode(r, func(ctx context.Context, w engine.Worker) (any, error) {
			mode := r.Header.Get("Relay-Claim-Mode")
			if len(r.Header.Values("Relay-Claim-Mode")) > 1 || (mode != "" && mode != "confirm") {
				return nil, engine.ErrInvalid
			}
			w.Confirm = mode == "confirm"
			job, err := db.Claim(ctx, w)
			if job == nil {
				return nil, err
			}
			return job, err
		})
	}))
	for _, action := range []string{"cancel", "redrive", "heartbeat", "begin", "checkpoint", "sleep", "fail", "complete"} {
		permission := Worker
		if action == "cancel" || action == "redrive" {
			permission = Operator
		}
		mux.HandleFunc("POST /v1/runs/{id}/"+action, s.route(permission, func(r *http.Request) (any, error) {
			return decode(r, func(ctx context.Context, a engine.Action) (any, error) {
				if action == "begin" || action == "checkpoint" {
					if len(r.Header.Values("Idempotency-Key")) > 1 {
						return nil, engine.ErrInvalid
					}
					a.RequestID = r.Header.Get("Idempotency-Key")
				}
				return nil, db.Apply(ctx, r.PathValue("id"), action, a)
			})
		}))
	}
	mux.HandleFunc("GET /v1/schedules", s.route(Viewer, func(r *http.Request) (any, error) { return db.Schedules(r.Context()) }))
	mux.HandleFunc("POST /v1/schedules", s.route(Operator, func(r *http.Request) (any, error) {
		return decode(r, func(ctx context.Context, v engine.Schedule) (any, error) { return db.Schedule(ctx, v) })
	}))
	mux.HandleFunc("DELETE /v1/schedules/{id}", s.route(Operator, func(r *http.Request) (any, error) {
		return nil, db.DeleteSchedule(r.Context(), r.PathValue("id"))
	}))
	mux.HandleFunc("GET /v1/", http.NotFound)
	return mux
}
