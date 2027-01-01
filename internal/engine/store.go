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
	return s.MigrateFor(ctx, "default")
}

func (s *Store) MigrateFor(ctx context.Context, workspace string) error {
	if !Name.MatchString(workspace) {
		return ErrInvalid
	}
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
		if _, err := tx.Exec(ctx, "INSERT INTO relay_workspace(name) VALUES($1) ON CONFLICT DO NOTHING", workspace); err != nil {
			return err
		}
		var actual string
		if err := tx.QueryRow(ctx, "SELECT name FROM relay_workspace").Scan(&actual); err != nil {
			return err
		}
		if actual != workspace {
			return errors.New("database already belongs to another workspace")
		}
		return nil
	})
}

// VerifyWorkspace runs on every new connection, including after failover.
// Allow later additive migrations so older replicas can drain during rollout.
func VerifyWorkspace(ctx context.Context, conn *pgx.Conn, workspace string) error {
	files, err := migrations.ReadDir("migrations")
	if err != nil {
		return err
	}
	required := make([]string, len(files))
	for i, file := range files {
		required[i] = file.Name()
	}
	var actual string
	var missing []string
	err = conn.QueryRow(ctx, `SELECT name, ARRAY(
		SELECT unnest($1::text[]) EXCEPT SELECT name FROM relay_migrations
	) FROM relay_workspace`, required).Scan(&actual, &missing)
	if err != nil {
		return fmt.Errorf("verify schema and workspace (run relay migrate before serving): %w", err)
	}
	if actual != workspace {
		return errors.New("workspace mismatch on database connection")
	}
	if len(missing) > 0 {
		return fmt.Errorf("missing migrations %v (run relay migrate before serving)", missing)
	}
	return nil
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
	ArchivedAt *time.Time `json:"archivedAt,omitempty"`
	Run
	Input  json.RawMessage `json:"input"`
	Output json.RawMessage `json:"output"`
	Steps  []Step          `json:"steps"`
	Events []Event         `json:"events,omitempty"`
}
type Job struct {
	Detail
	Lease                string `json:"lease"`
	LeaseMs              int64  `json:"leaseMs"`
	ConfirmationRequired bool   `json:"confirmationRequired,omitempty"`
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
	var assigned *string
	if r.Key != "" {
		raw, err := json.Marshal(r)
		if err != nil {
			return "", ErrInvalid
		}
		hash := sha256.Sum256(raw)
		key := sha256.Sum256([]byte(r.Key))
		err = tx.QueryRow(ctx, `INSERT INTO submission_keys(key_hash,request_hash) VALUES($1,$2)
   ON CONFLICT DO NOTHING RETURNING run_id`, key[:], hash[:]).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			err = tx.QueryRow(ctx, "SELECT run_id FROM submission_keys WHERE key_hash=$1 AND request_hash=$2", key[:], hash[:]).Scan(&id)
			if errors.Is(err, pgx.ErrNoRows) {
				return "", fmt.Errorf("%w: idempotency key reused with different request", ErrConflict)
			}
			return id, err
		}
		if err != nil {
			return "", err
		}
		assigned = &id
	}
	err := tx.QueryRow(ctx, `INSERT INTO runs(id,workflow,input,available_at,status,max_attempts,schedule_id)
 VALUES(coalesce($1::uuid,gen_random_uuid()),$2,$3,coalesce($4::timestamptz,now()),CASE WHEN $4>now() THEN 'scheduled' ELSE 'queued' END,$5,$6)
 RETURNING id`, assigned, r.Workflow, r.Input, r.RunAt, r.MaxAttempts, schedule).Scan(&id)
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
