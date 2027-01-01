package api

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/raohasham/relay/internal/engine"
)

// Count pending work and unresolved dead letters. Only queued and active
// rows enter the lag queries. Keep workflow names and payloads out of labels.
func (s Server) metrics(w http.ResponseWriter, r *http.Request) {
	if role(r) != Operator && role(r) != Viewer {
		http.Error(w, "Insufficient permissions", http.StatusForbidden)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	var lag float64
	var ready, running, unconfirmed, expired, schedules, workers, dead int64
	err := s.Store.Pool.QueryRow(ctx, `
 SELECT count(*),coalesce(extract(epoch from now()-min(available_at)),0)::float8,
 (SELECT count(*) FROM runs WHERE status='running'),
 (SELECT count(*) FROM runs WHERE status='running' AND NOT claim_confirmed),
 (SELECT count(*) FROM runs WHERE status='running' AND lease_until<=now()),
 (SELECT count(*) FROM schedules WHERE next_at<=now()),
 (SELECT count(*) FROM workers WHERE seen_at>now()-interval '30 seconds'),
 (SELECT count(*) FROM runs WHERE status='dead')
 FROM runs WHERE status IN ('queued','scheduled','sleeping','retrying') AND available_at<=now()`).Scan(&ready, &lag, &running, &unconfirmed, &expired, &schedules, &workers, &dead)
	if err != nil {
		http.Error(w, "Metrics unavailable", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	for _, v := range []struct {
		name  string
		value any
	}{
		{"ready_runs", ready}, {"oldest_ready_seconds", lag}, {"running_runs", running},
		{"unconfirmed_claims", unconfirmed}, {"expired_leases", expired}, {"overdue_schedules", schedules}, {"online_workers", workers},
		{"dead_runs", dead}, {"pool_acquired_connections", s.Store.Pool.Stat().AcquiredConns()},
		{"pool_max_connections", s.Store.Pool.Stat().MaxConns()},
		{"inflight_submissions", len(s.submissions.active)}, {"submission_limit", cap(s.submissions.active)},
	} {
		fmt.Fprintf(w, "# TYPE relay_%s gauge\nrelay_%s %v\n", v.name, v.name, v.value)
	}
	fmt.Fprintf(w, "# TYPE relay_rejected_submissions_total counter\nrelay_rejected_submissions_total %d\n", s.submissions.rejected.Load())
}

type snapshot struct {
	sync.Mutex
	until time.Time
	data  []engine.Bucket
}

// Collapse simultaneous dashboard polls for each supported time range. The
// fixed-size key space bounds memory even for arbitrary client filters.
func statsHandler(db *engine.Store) endpoint {
	var cache [721]snapshot
	return func(r *http.Request) (any, error) {
		hours := number(r.URL.Query().Get("hours"), 24)
		if hours < 1 || hours >= len(cache) {
			return nil, engine.ErrInvalid
		}
		entry := &cache[hours]
		entry.Lock()
		defer entry.Unlock()
		if time.Now().Before(entry.until) {
			return entry.data, nil
		}
		rows, err := db.Stats(r.Context(), hours)
		if err == nil {
			entry.data = rows
			entry.until = time.Now().Add(4 * time.Second)
		}
		return rows, err
	}
}
