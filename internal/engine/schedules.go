package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/robfig/cron/v3"
)

type Schedule struct {
	ID          string          `json:"id"`
	Workflow    string          `json:"workflow"`
	Expression  string          `json:"expression"`
	Input       json.RawMessage `json:"input"`
	MaxAttempts int             `json:"maxAttempts" db:"max_attempts"`
	Next        time.Time       `json:"nextAt" db:"next_at"`
}

func next(expr string, now time.Time) (time.Time, error) {
	invalid := fmt.Errorf("%w: expected a valid five-field UTC cron expression", ErrInvalid)
	if len(expr) > 128 || len(strings.Fields(expr)) != 5 || strings.Contains(expr, "=") {
		return time.Time{}, invalid
	}
	schedule, err := cron.NewParser(cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow).Parse(expr)
	if err != nil {
		return time.Time{}, invalid
	}
	when := schedule.Next(now.UTC())
	if when.IsZero() {
		return when, invalid
	}
	return when, nil
}

func (s *Store) Schedule(ctx context.Context, item Schedule) (Schedule, error) {
	r := Request{Workflow: item.Workflow, Input: item.Input, MaxAttempts: item.MaxAttempts}
	if err := r.validate(); err != nil {
		return item, err
	}
	item.Input, item.MaxAttempts = r.Input, r.MaxAttempts
	var now time.Time
	if err := s.Pool.QueryRow(ctx, "SELECT now()").Scan(&now); err != nil {
		return item, err
	}
	var err error
	item.Next, err = next(item.Expression, now)
	if err != nil {
		return item, err
	}
	err = s.Pool.QueryRow(ctx, `INSERT INTO schedules(workflow,expression,input,max_attempts,next_at) VALUES($1,$2,$3,$4,$5) RETURNING id`, item.Workflow, item.Expression, item.Input, item.MaxAttempts, item.Next).Scan(&item.ID)
	return item, err
}
func (s *Store) Schedules(ctx context.Context) ([]Schedule, error) {
	return collect[Schedule](ctx, s.Pool, "SELECT id,workflow,expression,input,max_attempts,next_at FROM schedules ORDER BY next_at LIMIT 500")
}
func (s *Store) DeleteSchedule(ctx context.Context, id string) error {
	tag, err := s.Pool.Exec(ctx, "DELETE FROM schedules WHERE id=$1", id)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrMissing
	}
	return err
}

// Each due row creates one run and moves to its next future tick in the same
// transaction. This coalesces missed ticks after an outage.
func (s *Store) Tick(ctx context.Context) error {
	return s.tx(ctx, func(tx pgx.Tx) error {
		items, err := collect[Schedule](ctx, tx, `SELECT id,workflow,expression,input,max_attempts,next_at FROM schedules
   WHERE next_at<=now() ORDER BY next_at LIMIT 100 FOR UPDATE SKIP LOCKED`)
		if err != nil || len(items) == 0 {
			return err
		}
		var now time.Time
		if err = tx.QueryRow(ctx, "SELECT now()").Scan(&now); err != nil {
			return err
		}
		for _, item := range items {
			when, err := next(item.Expression, now)
			if err != nil {
				return err
			}
			r := Request{Workflow: item.Workflow, Input: item.Input, MaxAttempts: item.MaxAttempts, RunAt: &item.Next}
			if _, err = insert(ctx, tx, r, &item.ID); err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, "UPDATE schedules SET next_at=$1 WHERE id=$2", when, item.ID); err != nil {
				return err
			}
		}
		return nil
	})
}
