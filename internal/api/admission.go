package api

import (
	"net/http"
	"sync/atomic"
)

// Bound submission work before buffering request bodies or borrowing database
// connections. Lease renewals, cancellations and other tenants never queue
// behind this gate. The limit applies separately to each API replica.
type submissions struct {
	active   chan struct{}
	rejected atomic.Uint64
}

func (s *submissions) enter(w http.ResponseWriter) bool {
	select {
	case s.active <- struct{}{}:
		return true
	default:
		s.rejected.Add(1)
		w.Header().Set("Retry-After", "1")
		respond(w, http.StatusTooManyRequests, map[string]string{"error": "Submission capacity reached"})
		return false
	}
}
