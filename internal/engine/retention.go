package engine

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

type Retention struct {
	ArchiveAfter time.Duration
	PurgeAfter   time.Duration // time since archival, zero preserves history
}
type RetentionResult struct{ Archived, Purged int64 }
type ArchiveEntry struct {
	ID         string    `json:"id"`
	Workflow   string    `json:"workflow"`
	Status     string    `json:"status"`
	ArchivedAt time.Time `json:"archivedAt" db:"archived_at"`
}

// Archive a bounded set of terminal runs. Row locks keep replicas disjoint.
// A transaction rollback restores both the payload and all child rows.
func (s *Store) Retain(ctx context.Context, policy Retention) (RetentionResult, error) {
	var result RetentionResult
	if policy.ArchiveAfter < time.Second || policy.PurgeAfter < 0 {
		return result, ErrInvalid
	}
	err := s.tx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id FROM runs WHERE status IN ('completed','canceled')
   AND finished_at < now()-$1::bigint*interval '1 ms'
   ORDER BY finished_at,id LIMIT 50 FOR UPDATE SKIP LOCKED`, policy.ArchiveAfter.Milliseconds())
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		for _, id := range ids {
			data, err := detail(ctx, tx, id, false)
			if err != nil {
				return err
			}
			snapshot, err := json.Marshal(data)
			if err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `INSERT INTO run_archives(id,snapshot,history)
    SELECT $1,$2,coalesce(jsonb_agg(jsonb_build_object('kind',kind,'message',message,'createdAt',created_at) ORDER BY id DESC),'[]'::jsonb)
    FROM events WHERE run_id=$1`, id, snapshot)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, "DELETE FROM runs WHERE id=$1", id); err != nil {
				return err
			}
			result.Archived++
		}
		if policy.PurgeAfter > 0 {
			tag, err := tx.Exec(ctx, `DELETE FROM run_archives WHERE id IN
   (SELECT id FROM run_archives WHERE archived_at<now()-$1::bigint*interval '1 ms'
    ORDER BY archived_at,id LIMIT 100 FOR UPDATE SKIP LOCKED)`, policy.PurgeAfter.Milliseconds())
			if err != nil {
				return err
			}
			result.Purged = tag.RowsAffected()
		}
		return nil
	})
	if err != nil {
		return RetentionResult{}, err
	}
	return result, nil
}

func (s *Store) Archives(ctx context.Context, cursor string) ([]ArchiveEntry, error) {
	return collect[ArchiveEntry](ctx, s.Pool, `SELECT id,snapshot->>'workflow' AS workflow,snapshot->>'status' AS status,archived_at
 FROM run_archives WHERE $1::text='' OR (archived_at,id)<(SELECT archived_at,id FROM run_archives WHERE id=nullif($1,'')::uuid)
 ORDER BY archived_at DESC,id DESC LIMIT 50`, cursor)
}

func archived(ctx context.Context, tx pgx.Tx, id string) (Detail, error) {
	var d Detail
	var at time.Time
	var history []Event
	err := tx.QueryRow(ctx, `SELECT snapshot,history,archived_at FROM run_archives WHERE id=$1`, id).Scan(&d, &history, &at)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, ErrMissing
	}
	if err != nil {
		return d, err
	}
	d.Events = history
	d.ArchivedAt = &at
	return d, nil
}
