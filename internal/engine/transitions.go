package engine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

type Worker struct {
	Confirm     bool     `json:"-"` // Negotiated by the claim endpoint, never a registration setting.
	ID          string   `json:"id"`
	Workflows   []string `json:"workflows"`
	Concurrency int      `json:"concurrency"`
}

func (w Worker) valid() bool {
	if !Name.MatchString(w.ID) || len(w.Workflows) < 1 || len(w.Workflows) > 128 {
		return false
	}
	for _, name := range w.Workflows {
		if !Name.MatchString(name) {
			return false
		}
	}
	return true
}
func (s *Store) Register(ctx context.Context, w Worker) error {
	if !w.valid() || w.Concurrency < 1 || w.Concurrency > 256 {
		return ErrInvalid
	}
	_, err := s.Pool.Exec(ctx, `INSERT INTO workers(id,workflows,concurrency) VALUES($1,$2,$3)
 ON CONFLICT(id) DO UPDATE SET seen_at=now(), workflows=excluded.workflows, concurrency=excluded.concurrency`, w.ID, w.Workflows, w.Concurrency)
	return err
}

func (s *Store) Claim(ctx context.Context, w Worker) (*Job, error) {
	if !w.valid() {
		return nil, ErrInvalid
	}
	var job *Job
	err := s.tx(ctx, func(tx pgx.Tx) error {
		var id, lease string
		err := tx.QueryRow(ctx, `WITH candidate AS (
    SELECT id FROM runs WHERE workflow=ANY($1) AND status IN ('queued','scheduled','sleeping','retrying')
    AND available_at<=now() ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
   )
   UPDATE runs r SET worker=$2, lease=gen_random_uuid(),lease_until=clock_timestamp()+$3::bigint*interval '1 ms',
   status='running',claim_confirmed=$4,started_at=coalesce(started_at,now()) FROM candidate c WHERE r.id=c.id RETURNING r.id,r.lease`,
			w.Workflows, w.ID, s.Lease.Milliseconds(), !w.Confirm).Scan(&id, &lease)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, "UPDATE steps SET status='completed',finished_at=now() WHERE run_id=$1 AND status='sleeping'", id); err != nil {
			return err
		}
		if err = event(ctx, tx, id, "claimed", w.ID); err != nil {
			return err
		}
		data, err := detail(ctx, tx, id, false)
		job = &Job{Detail: data, Lease: lease, LeaseMs: s.Lease.Milliseconds(), ConfirmationRequired: w.Confirm}
		return err
	})
	return job, err
}

type Action struct {
	RequestID string          `json:"-"` // Idempotency-Key header, never accepted from the body.
	Lease     string          `json:"lease"`
	Position  int             `json:"position"`
	Name      string          `json:"name"`
	Duration  int64           `json:"durationMs"`
	Output    json.RawMessage `json:"output"`
	Error     string          `json:"error"`
	Permanent bool            `json:"permanent"`
}

type locked struct {
	id, status           string
	attempt, maxAttempts int
	next                 int
	historyBytes         int64
	confirmed            bool
}

func (s *Store) Apply(ctx context.Context, id, action string, a Action) error {
	if len(a.RequestID) > 200 {
		return ErrInvalid
	}
	if len(a.Output) > 256<<10 || len(a.Error) > 4096 {
		return fmt.Errorf("%w: output or error too large", ErrInvalid)
	}
	return s.tx(ctx, func(tx pgx.Tx) error {
		r := locked{id: id}
		var owns bool
		// Lock first, then check expiry against the current clock, even after waiting.
		err := tx.QueryRow(ctx, `SELECT status,attempt,max_attempts,next_step,history_bytes,claim_confirmed FROM runs WHERE id=$1 FOR UPDATE`, id).Scan(&r.status, &r.attempt, &r.maxAttempts, &r.next, &r.historyBytes, &r.confirmed)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrMissing
		}
		if err != nil {
			return err
		}
		switch action {
		case "cancel":
			if r.status == "completed" || r.status == "dead" || r.status == "canceled" {
				return ErrConflict
			}
			if _, err = tx.Exec(ctx, "UPDATE steps SET status='canceled',finished_at=now() WHERE run_id=$1 AND status IN ('running','sleeping')", id); err != nil {
				return err
			}
			return finish(ctx, tx, id, "canceled", nil)
		case "redrive":
			if r.status != "dead" {
				return ErrConflict
			}
			_, err = tx.Exec(ctx, "UPDATE runs SET status='queued',attempt=1,finished_at=NULL,available_at=now(),error='', worker=NULL WHERE id=$1", id)
			if err != nil {
				return err
			}
			return event(ctx, tx, id, "redriven", "Retry budget reset")
		}
		err = tx.QueryRow(ctx, `SELECT coalesce(lease::text=$2 AND lease_until>clock_timestamp(),false) FROM runs WHERE id=$1`, id, a.Lease).Scan(&owns)
		if err != nil {
			return err
		}
		if !owns || (!r.confirmed && action != "heartbeat") {
			return ErrConflict
		}
		switch action {
		case "heartbeat":
			_, err = tx.Exec(ctx, "UPDATE runs SET claim_confirmed=true,lease_until=clock_timestamp()+$2::bigint*interval '1 ms' WHERE id=$1", id, s.Lease.Milliseconds())
			return err
		case "fail":
			if a.Error == "" {
				return ErrInvalid
			}
			return s.fail(ctx, tx, r, a.Error, a.Permanent)
		case "begin", "checkpoint", "sleep", "complete":
			return advance(ctx, tx, r, action, a)
		default:
			return ErrInvalid
		}
	})
}

func advance(ctx context.Context, tx pgx.Tx, r locked, action string, a Action) error {
	id, count := r.id, r.next
	// Replays still require the live lease checked under the run lock in Apply.
	// Bind the receipt to the operation, lease, request key and full payload.
	var receipt, saved []byte
	if a.RequestID != "" && (action == "begin" || action == "checkpoint") {
		raw, err := json.Marshal([]any{action, a.RequestID, a})
		if err != nil {
			return ErrInvalid
		}
		hash := sha256.Sum256(raw)
		receipt = hash[:]
	}
	repeatCheckpoint := action == "checkpoint" && receipt != nil && a.Position == count-1
	if a.Position != count && !repeatCheckpoint {
		return fmt.Errorf("%w: checkpoint out of order", ErrConflict)
	}
	var name, kind, status string
	err := tx.QueryRow(ctx, "SELECT name,kind,status,receipt FROM steps WHERE run_id=$1 AND position=$2", id, a.Position).Scan(&name, &kind, &status, &saved)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if receipt != nil && bytes.Equal(receipt, saved) &&
		((action == "begin" && status == "running") || (repeatCheckpoint && status == "completed")) {
		return nil
	}
	if repeatCheckpoint {
		return ErrConflict
	}
	if action == "complete" {
		if status != "" {
			return ErrConflict
		}
		return finish(ctx, tx, id, "completed", a.Output)
	}
	if count >= 512 || !Name.MatchString(a.Name) {
		return ErrInvalid
	}
	if action == "checkpoint" {
		if status != "running" || name != a.Name || kind != "run" {
			return ErrConflict
		}
		if r.historyBytes+int64(len(a.Output)) > 4<<20 {
			return fmt.Errorf("%w: workflow history exceeds 4 MiB", ErrInvalid)
		}
		_, err = tx.Exec(ctx, `UPDATE steps SET status='completed',output=$3,receipt=$4,finished_at=clock_timestamp() WHERE run_id=$1 AND position=$2`, id, count, a.Output, receipt)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, "UPDATE runs SET next_step=next_step+1, history_bytes=history_bytes+$2 WHERE id=$1", id, len(a.Output)); err != nil {
			return err
		}
		return event(ctx, tx, id, "checkpoint", a.Name)
	}
	if action == "sleep" {
		if status != "" || a.Duration < 1 || a.Duration > int64(365*24*time.Hour/time.Millisecond) {
			return ErrInvalid
		}
		_, err = tx.Exec(ctx, `INSERT INTO steps(run_id,position,name,kind,status,duration_ms) VALUES($1,$2,$3,'sleep','sleeping',$4)`, id, count, a.Name, a.Duration)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE runs SET next_step=next_step+1,status='sleeping',available_at=clock_timestamp()+$2::bigint*interval '1 ms',lease=NULL,lease_until=NULL WHERE id=$1`, id, a.Duration)
		if err != nil {
			return err
		}
		return event(ctx, tx, id, "sleeping", (time.Duration(a.Duration) * time.Millisecond).String())
	}
	if status != "" && (status != "failed" || name != a.Name || kind != "run") {
		return ErrConflict
	}
	_, err = tx.Exec(ctx, `INSERT INTO steps(run_id,position,name,kind,status,receipt) VALUES($1,$2,$3,'run','running',$4)
 ON CONFLICT(run_id,position) DO UPDATE SET status='running',receipt=excluded.receipt,started_at=clock_timestamp(),finished_at=NULL`, id, count, a.Name, receipt)
	if err != nil {
		return err
	}
	return event(ctx, tx, id, "started", a.Name)
}

func finish(ctx context.Context, tx pgx.Tx, id, status string, output json.RawMessage) error {
	_, err := tx.Exec(ctx, `UPDATE runs SET status=$2,output=$3,finished_at=clock_timestamp(),error='',lease=NULL,lease_until=NULL WHERE id=$1`, id, status, output)
	if err != nil {
		return err
	}
	return event(ctx, tx, id, status, "")
}

func (s *Store) fail(ctx context.Context, tx pgx.Tx, r locked, msg string, permanent bool) error {
	_, err := tx.Exec(ctx, "UPDATE steps SET status='failed',finished_at=clock_timestamp() WHERE run_id=$1 AND status='running'", r.id)
	if err != nil {
		return err
	}
	status := "dead"
	if !permanent && r.attempt < r.maxAttempts {
		status = "retrying"
	}
	_, err = tx.Exec(ctx, `UPDATE runs SET status=$2,error=$3,lease=NULL,lease_until=NULL,
 finished_at=CASE WHEN $2='dead' THEN clock_timestamp() END,
 attempt=attempt+CASE WHEN $2='dead' THEN 0 ELSE 1 END,
 available_at=clock_timestamp()+$4::bigint*interval '1 ms' WHERE id=$1`, r.id, status, msg, backoff(s.RetryBase, r.attempt).Milliseconds())
	if err != nil {
		return err
	}
	return event(ctx, tx, r.id, status, fmt.Sprintf("Attempt %d: %s", r.attempt, msg))
}

func (s *Store) Reap(ctx context.Context) error {
	return s.tx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id,attempt,max_attempts,claim_confirmed FROM runs WHERE status='running' AND lease_until<=now()
   ORDER BY lease_until LIMIT 100 FOR UPDATE SKIP LOCKED`)
		if err != nil {
			return err
		}
		batch, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (locked, error) {
			var r locked
			err := row.Scan(&r.id, &r.attempt, &r.maxAttempts, &r.confirmed)
			return r, err
		})
		if err != nil {
			return err
		}
		for _, r := range batch {
			// A reserved lease cannot run user code until its first heartbeat.
			// Return an undelivered reservation without spending an attempt.
			if !r.confirmed {
				_, err = tx.Exec(ctx, `UPDATE runs SET status='queued',worker=NULL,lease=NULL,lease_until=NULL,
                  claim_confirmed=true,available_at=clock_timestamp() WHERE id=$1`, r.id)
				if err != nil {
					return err
				}
				if err = event(ctx, tx, r.id, "unconfirmed", "Claim expired before worker confirmation"); err != nil {
					return err
				}
				continue
			}
			if err = s.fail(ctx, tx, r, "Worker lease expired", false); err != nil {
				return err
			}
		}
		return nil
	})
}

// ValidLeases batches cancellation detection without issuing a write per
// active job. A lease not present in the result must stop executing.
type LeaseRef struct {
	ID    string `json:"id"`
	Lease string `json:"lease"`
}

func (s *Store) ValidLeases(ctx context.Context, refs []LeaseRef) ([]string, error) {
	if len(refs) == 0 || len(refs) > 256 {
		return nil, ErrInvalid
	}
	ids, leases := make([]string, len(refs)), make([]string, len(refs))
	for i, ref := range refs {
		ids[i] = ref.ID
		leases[i] = ref.Lease
	}
	rows, err := s.Pool.Query(ctx, `SELECT r.id FROM unnest($1::text[],$2::text[]) AS q(id,lease)
 JOIN runs AS r ON r.id=q.id::uuid AND r.lease::text=q.lease
 WHERE r.status='running' AND r.lease_until>clock_timestamp()`, ids, leases)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
