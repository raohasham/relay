package engine

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type queryer interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

func collect[T any](ctx context.Context, q queryer, sql string, args ...any) ([]T, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByName[T])
}

func detail(ctx context.Context, tx pgx.Tx, id string, events bool) (Detail, error) {
	var d Detail
	rows, err := tx.Query(ctx, "SELECT "+columns+" FROM runs WHERE id=$1", id)
	if err != nil {
		return d, err
	}
	d.Run, err = pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[Run])
	if errors.Is(err, pgx.ErrNoRows) {
		return d, ErrMissing
	}
	if err != nil {
		return d, err
	}
	if err = tx.QueryRow(ctx, "SELECT input,output FROM runs WHERE id=$1", id).Scan(&d.Input, &d.Output); err != nil {
		return d, err
	}
	d.Steps, err = collect[Step](ctx, tx, `SELECT position,name,kind,status,duration_ms,output,started_at,finished_at FROM steps WHERE run_id=$1 ORDER BY position`, id)
	if err != nil {
		return d, err
	}
	if events {
		d.Events, err = collect[Event](ctx, tx, "SELECT kind,message,created_at FROM events WHERE run_id=$1 ORDER BY id DESC LIMIT 200", id)
	}
	return d, err
}

func (s *Store) Get(ctx context.Context, id string) (Detail, error) {
	var result Detail
	err := pgx.BeginTxFunc(ctx, s.Pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var err error
		result, err = detail(ctx, tx, id, true)
		if errors.Is(err, ErrMissing) {
			result, err = archived(ctx, tx, id)
		}
		return err
	})
	return result, err
}

type Filter struct {
	Status, Workflow, Search, Cursor string
	Hours, Limit                     int
}

func (s *Store) List(ctx context.Context, f Filter) ([]Run, error) {
	if f.Limit == 0 {
		f.Limit = 25
	}
	if f.Limit < 1 || f.Limit > 100 || f.Hours < 0 || f.Hours > 720 || len(f.Search) > 128 {
		return nil, ErrInvalid
	}
	sql := "SELECT " + columns + " FROM runs WHERE true"
	var args []any
	// Omit unused predicates so the planner can use the ordered indexes.
	add := func(predicate string, arg any) {
		args = append(args, arg)
		sql += " AND " + fmt.Sprintf(predicate, len(args))
	}
	if f.Status != "" {
		add("status=$%d", f.Status)
	}
	if f.Workflow != "" {
		add("workflow=$%d", f.Workflow)
	}
	if f.Hours != 0 {
		add("created_at>=now()-$%d::int*interval '1 hour'", f.Hours)
	}
	if f.Search != "" {
		add("strpos(lower(workflow||' '||id::text),lower($%d))>0", f.Search)
	}
	if f.Cursor != "" {
		// Retention can move the cursor between page requests. Its original
		// ordering key is still available in the archived snapshot.
		add(`(created_at,id)<(
			SELECT created_at,id FROM runs WHERE id=$%[1]d
			UNION ALL
			SELECT (snapshot->>'createdAt')::timestamptz,id FROM run_archives WHERE id=$%[1]d
		)`, f.Cursor)
	}
	return collect[Run](ctx, s.Pool, sql+fmt.Sprintf(" ORDER BY created_at DESC,id DESC LIMIT %d", f.Limit), args...)
}

type Bucket struct {
	Slot     int     `json:"slot"`
	Status   string  `json:"status"`
	Count    int     `json:"count"`
	Retried  int     `json:"retried"`
	Duration float64 `json:"durationMs"`
}

func (s *Store) Stats(ctx context.Context, hours int) ([]Bucket, error) {
	if hours < 1 || hours > 720 {
		return nil, ErrInvalid
	}
	return collect[Bucket](ctx, s.Pool, `SELECT greatest(0,least(71,71-floor(extract(epoch from(now()-created_at))/($1::int*50))::int)) AS slot,
 status,count(*) AS count,count(*) FILTER(WHERE attempt>1) AS retried,
 coalesce(sum(extract(epoch FROM finished_at-started_at)*1000),0)::float8 AS duration
 FROM runs WHERE created_at>=now()-$1::int*interval '1 hour' GROUP BY 1,2 ORDER BY 1`, hours)
}

type WorkerInfo struct {
	ID          string    `json:"id"`
	Workflows   []string  `json:"workflows"`
	Seen        time.Time `json:"seenAt" db:"seen_at"`
	Concurrency int       `json:"concurrency"`
	Active      int       `json:"active"`
}

func (s *Store) Workers(ctx context.Context) ([]WorkerInfo, error) {
	return collect[WorkerInfo](ctx, s.Pool, `SELECT w.*,coalesce(a.active,0) AS active FROM workers w LEFT JOIN
 (SELECT worker,count(*) AS active FROM runs WHERE status='running' GROUP BY worker) a ON w.id=a.worker
 WHERE seen_at>now()-interval '30 seconds' ORDER BY id`)
}

type Workflow struct {
	Name    string     `json:"name"`
	Workers int        `json:"workers"`
	Total   int        `json:"total"`
	Dead    int        `json:"dead"`
	Last    *time.Time `json:"last" db:"last_run"`
}

func (s *Store) Workflows(ctx context.Context) ([]Workflow, error) {
	return collect[Workflow](ctx, s.Pool, `WITH active AS (
 SELECT name,count(*) AS workers FROM workers,unnest(workflows) AS name WHERE seen_at>now()-interval '30 seconds' GROUP BY name
 ), recent AS (
 SELECT workflow AS name,count(*) AS total,count(*) FILTER(WHERE status='dead') AS dead,max(created_at) AS last_run
 FROM runs WHERE created_at>now()-interval '24 hours' GROUP BY workflow)
 SELECT name,coalesce(workers,0) AS workers,coalesce(total,0) AS total,coalesce(dead,0) AS dead,last_run
 FROM active FULL OUTER JOIN recent USING(name) ORDER BY name`)
}

// Input errors from PostgreSQL (bad UUID, invalid JSONB text, etc.) are safe
// to classify but the database's diagnostic may include sensitive payloads.
func IsInputError(err error) bool {
	var e *pgconn.PgError
	return errors.Is(err, ErrInvalid) || (errors.As(err, &e) && len(e.Code) >= 2 && e.Code[:2] == "22")
}
