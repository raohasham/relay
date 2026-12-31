// Package engine owns the durable state machine. Every transition and its audit
// event share a transaction. Only PostgreSQL's clock decides lease ownership.
package engine

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrations embed.FS

var (
	ErrInvalid  = errors.New("invalid request")
	ErrConflict = errors.New("state changed or lease lost")
	ErrMissing  = errors.New("not found")
	Name        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`)
)

type Store struct {
	Pool      *pgxpool.Pool
	Lease     time.Duration
	RetryBase time.Duration
}

func New(pool *pgxpool.Pool) *Store {
	return &Store{pool, 30 * time.Second, time.Second}
}

func (s *Store) tx(ctx context.Context, fn func(pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, s.Pool, fn)
}

func (s *Store) Migrate(ctx context.Context) error {
	return s.tx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(184720493)"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS relay_migrations (name text PRIMARY KEY)"); err != nil {
			return err
		}
		files, err := migrations.ReadDir("migrations")
		if err != nil {
			return err
		}
		for _, file := range files {
			var applied bool
			if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM relay_migrations WHERE name=$1)", file.Name()).Scan(&applied); err != nil {
				return err
			}
			if applied {
				continue
			}
			sql, err := migrations.ReadFile("migrations/" + file.Name())
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, string(sql)); err != nil {
				return fmt.Errorf("%s: %w", file.Name(), err)
			}
			if _, err = tx.Exec(ctx, "INSERT INTO relay_migrations VALUES ($1)", file.Name()); err != nil {
				return err
			}
		}
		return nil
	})
}

type Request struct {
	Workflow    string          `json:"workflow"`
	Input       json.RawMessage `json:"input"`
	RunAt       *time.Time      `json:"runAt,omitempty"`
	MaxAttempts int             `json:"maxAttempts"`
	Key         string          `json:"key,omitempty"`
}

func (r *Request) validate() error {
	if r.MaxAttempts == 0 {
		r.MaxAttempts = 5
	}
	if r.Input == nil {
		r.Input = json.RawMessage("null")
	}
	if !Name.MatchString(r.Workflow) || r.MaxAttempts < 1 || r.MaxAttempts > 100 || len(r.Key) > 200 || len(r.Input) > 256<<10 {
		return fmt.Errorf("%w: check workflow name, key (200 bytes), attempts (1–100) and input (256 KiB)", ErrInvalid)
	}
	return nil
}

type Run struct {
	ID          string     `json:"id"`
	Workflow    string     `json:"workflow"`
	Status      string     `json:"status"`
	Attempt     int        `json:"attempt"`
	MaxAttempts int        `json:"maxAttempts" db:"max_attempts"`
	Error       string     `json:"error"`
	Created     time.Time  `json:"createdAt" db:"created_at"`
	Started     *time.Time `json:"startedAt" db:"started_at"`
	Finished    *time.Time `json:"finishedAt" db:"finished_at"`
	Available   time.Time  `json:"availableAt" db:"available_at"`
	Worker      *string    `json:"worker"`
	ScheduleID  *string    `json:"scheduleId" db:"schedule_id"`
}

const columns = "id,workflow,status,attempt,max_attempts,error,created_at,started_at,finished_at,available_at,worker,schedule_id"

type Step struct {
	Position int             `json:"position"`
	Name     string          `json:"name"`
	Kind     string          `json:"kind"`
	Status   string          `json:"status"`
	Duration *int64          `json:"durationMs" db:"duration_ms"`
	Output   json.RawMessage `json:"output"`
	Started  time.Time       `json:"startedAt" db:"started_at"`
	Finished *time.Time      `json:"finishedAt" db:"finished_at"`
}

type Event struct {
	Kind    string    `json:"kind"`
	Message string    `json:"message"`
	Created time.Time `json:"createdAt" db:"created_at"`
}
type Detail struct {
	Run
	Input  json.RawMessage `json:"input"`
	Output json.RawMessage `json:"output"`
	Steps  []Step          `json:"steps"`
	Events []Event         `json:"events,omitempty"`
}
type Job struct {
	Detail
	Lease   string `json:"lease"`
	LeaseMs int64  `json:"leaseMs"`
}

func event(ctx context.Context, tx pgx.Tx, id, kind, msg string) error {
	_, err := tx.Exec(ctx, "INSERT INTO events(run_id,kind,message) VALUES($1,$2,$3)", id, kind, msg)
	return err
}

func (s *Store) Enqueue(ctx context.Context, r Request) (id string, err error) {
	if err = r.validate(); err != nil {
		return
	}
	err = s.tx(ctx, func(tx pgx.Tx) error {
		var e error
		id, e = insert(ctx, tx, r, nil)
		return e
	})
	return
}
func insert(ctx context.Context, tx pgx.Tx, r Request, schedule *string) (string, error) {
	var id string
	raw, err := json.Marshal(r)
	if err != nil {
		return "", ErrInvalid
	}
	hash := sha256.Sum256(raw)
	err = tx.QueryRow(ctx, `INSERT INTO runs(workflow,input,available_at,status,max_attempts,request_key,request_hash,schedule_id)
 VALUES($1,$2,coalesce($3::timestamptz,now()),CASE WHEN $3>now() THEN 'scheduled' ELSE 'queued' END,$4,nullif($5,''),$6,$7)
 ON CONFLICT(request_key) DO NOTHING RETURNING id`, r.Workflow, r.Input, r.RunAt, r.MaxAttempts, r.Key, hash[:], schedule).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		err = tx.QueryRow(ctx, "SELECT id FROM runs WHERE request_key=$1 AND request_hash=$2", r.Key, hash[:]).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", fmt.Errorf("%w: idempotency key reused with different request", ErrConflict)
		}
		return id, err
	}
	if err != nil {
		return "", err
	}
	return id, event(ctx, tx, id, "enqueued", r.Workflow)
}

// Randomize the upper half of each exponentially increasing window. Saturate
// before multiplying so even a 100-attempt policy cannot overflow.
func backoff(base time.Duration, attempt int) time.Duration {
	const limit = 15 * time.Minute
	for i := 1; i < attempt && base < limit; i++ {
		base *= 2
	}
	base = min(base, limit)
	return base/2 + rand.N(base/2)
}
