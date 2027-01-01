package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func check(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// Tests never truncate a shared database. Each invocation owns its schema.
func emptyDatabase(t testing.TB) *Store {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL for PostgreSQL integration tests")
	}
	ctx := context.Background()
	base, err := pgxpool.New(ctx, dsn)
	check(t, err)
	schema := fmt.Sprintf("relay_test_%d", time.Now().UnixNano())
	_, err = base.Exec(ctx, "CREATE SCHEMA "+schema)
	check(t, err)
	t.Cleanup(func() {
		defer base.Close()
		_, err := base.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE")
		check(t, err)
	})
	cfg := base.Config()
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	cfg.MaxConns = 16
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	check(t, err)
	t.Cleanup(pool.Close)
	return New(pool)
}

func database(t testing.TB) *Store {
	t.Helper()
	db := emptyDatabase(t)
	ctx := t.Context()
	check(t, db.Migrate(ctx))
	check(t, db.Migrate(ctx))
	return db
}

var worker = Worker{ID: "a", Workflows: []string{"order"}, Concurrency: 4}

func TestClaimRace(t *testing.T) {
	s := database(t)
	ctx := t.Context()
	req := Request{Workflow: "order", Key: "once"}
	id, err := s.Enqueue(ctx, req)
	check(t, err)
	var wins atomic.Int32
	var group sync.WaitGroup
	for i := range 64 {
		group.Go(func() {
			dup, err := s.Enqueue(ctx, req)
			if err != nil || dup != id {
				t.Errorf("dedup: %s %v", dup, err)
			}
			job, err := s.Claim(ctx, Worker{ID: fmt.Sprint(i), Workflows: worker.Workflows})
			if err != nil {
				t.Error(err)
			}
			if job != nil {
				wins.Add(1)
			}
		})
	}
	group.Wait()
	if wins.Load() != 1 {
		t.Fatal(wins.Load())
	}
	req.Input = json.RawMessage("2")
	if _, err := s.Enqueue(ctx, req); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestRecoveryAndFencing(t *testing.T) {
	s := database(t)
	ctx := t.Context()
	id, err := s.Enqueue(ctx, Request{Workflow: "order", MaxAttempts: 2})
	check(t, err)
	job, err := s.Claim(ctx, worker)
	check(t, err)
	a := Action{Name: "invoice", Lease: job.Lease, Output: json.RawMessage("42")}
	check(t, s.Apply(ctx, id, "heartbeat", a))
	check(t, s.Apply(ctx, id, "begin", a))
	check(t, s.Apply(ctx, id, "checkpoint", a))
	if err = s.Apply(ctx, id, "checkpoint", a); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	a.Name = "send"
	a.Position = 1
	check(t, s.Apply(ctx, id, "begin", a))
	_, err = s.Pool.Exec(ctx, "UPDATE runs SET lease_until=now()-interval '1s'")
	check(t, err)
	if err = s.Apply(ctx, id, "heartbeat", a); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	check(t, s.Reap(ctx))
	d, err := s.Get(ctx, id)
	check(t, err)
	if d.Status != "retrying" || d.Attempt != 2 || d.Steps[1].Status != "failed" || d.Events[0].Kind != "retrying" {
		t.Fatalf("%+v", d)
	}
	_, err = s.Pool.Exec(ctx, "UPDATE runs SET available_at=now()")
	check(t, err)
	other, err := s.Claim(ctx, worker)
	check(t, err)
	if string(other.Steps[0].Output) != "42" {
		t.Fatal("checkpoint lost")
	}
	if err = s.Apply(ctx, id, "begin", a); !errors.Is(err, ErrConflict) {
		t.Fatal("stale owner", err)
	}
	a.Lease = other.Lease
	check(t, s.Apply(ctx, id, "begin", a))
	a.Error = "offline"
	check(t, s.Apply(ctx, id, "fail", a))
	list, err := s.List(ctx, Filter{Status: "dead"})
	check(t, err)
	if len(list) != 1 || list[0].Error != "offline" {
		t.Fatal(list)
	}
	check(t, s.Apply(ctx, id, "redrive", Action{}))
	other, err = s.Claim(ctx, worker)
	check(t, err)
	if other.Attempt != 1 || other.Steps[0].Status != "completed" {
		t.Fatal(other)
	}
	check(t, s.Apply(ctx, id, "cancel", Action{}))
	if err = s.Apply(ctx, id, "heartbeat", Action{Lease: other.Lease}); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestSleepAndSchedule(t *testing.T) {
	s := database(t)
	ctx := t.Context()
	future := time.Now().Add(time.Hour)
	id, err := s.Enqueue(ctx, Request{Workflow: "order", RunAt: &future, MaxAttempts: 1})
	check(t, err)
	job, err := s.Claim(ctx, worker)
	check(t, err)
	if job != nil {
		t.Fatal("early claim")
	}
	_, err = s.Pool.Exec(ctx, "UPDATE runs SET available_at=now()")
	check(t, err)
	job, err = s.Claim(ctx, worker)
	check(t, err)
	check(t, s.Apply(ctx, id, "sleep", Action{Lease: job.Lease, Name: "sleep", Duration: 60000}))
	job, err = s.Claim(ctx, worker)
	check(t, err)
	if job != nil {
		t.Fatal("early wake")
	}
	_, err = s.Pool.Exec(ctx, "UPDATE runs SET available_at=now()")
	check(t, err)
	job, err = New(s.Pool).Claim(ctx, worker)
	check(t, err)
	if job.Attempt != 1 || job.Steps[0].Status != "completed" {
		t.Fatal(job)
	}
	check(t, s.Apply(ctx, id, "complete", Action{Lease: job.Lease, Position: 1}))
	schedule, err := s.Schedule(ctx, Schedule{Workflow: "order", Expression: "*/5 * * * *"})
	check(t, err)
	_, err = s.Pool.Exec(ctx, "UPDATE schedules SET next_at=now()-interval '1 day'")
	check(t, err)
	var group sync.WaitGroup
	for range 10 {
		group.Go(func() {
			if err := s.Tick(ctx); err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	list, err := s.List(ctx, Filter{Workflow: "order", Search: "ORD", Hours: 1})
	check(t, err)
	if len(list) != 2 || *list[0].ScheduleID != schedule.ID {
		t.Fatal(list)
	}
	page, err := s.List(ctx, Filter{Cursor: list[0].ID})
	check(t, err)
	if len(page) != 1 || page[0].ID != id {
		t.Fatal(page)
	}
	check(t, s.DeleteSchedule(ctx, schedule.ID))
}

func TestBackoff(t *testing.T) {
	for i := 1; i <= 100; i++ {
		d := backoff(time.Second, i)
		ceiling := min(15*time.Minute, time.Second<<min(i-1, 12))
		if d < ceiling/2 || d >= ceiling {
			t.Fatalf("%v out of range for %d", d, i)
		}
	}
}
func TestCronValidation(t *testing.T) {
	for _, expr := range []string{"@daily", "0 0 31 2 *", "-1 * * * *", "* * * * * *", "TZ=US/Eastern * * * * *"} {
		if _, err := next(expr, time.Now()); !errors.Is(err, ErrInvalid) {
			t.Error(expr)
		}
	}
}
func BenchmarkLifecycle(b *testing.B) {
	s := database(b)
	ctx := b.Context()
	b.ResetTimer()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			_, err := s.Enqueue(ctx, Request{Workflow: "order"})
			if err != nil {
				b.Error(err)
				return
			}
			// A different client may take this goroutine's job while a
			// replacement is still outside the current transaction's snapshot.
			// Poll like an actual worker and verify the entire queue after draining.
			var job *Job
			for range 100 {
				job, err = s.Claim(ctx, worker)
				if err != nil {
					b.Error(err)
					return
				}
				if job != nil {
					break
				}
				time.Sleep(time.Millisecond)
			}
			if job == nil {
				b.Error("queue did not drain")
				return
			}
			if err := s.Apply(ctx, job.ID, "complete", Action{Lease: job.Lease}); err != nil {
				b.Error(err)
				return
			}
		}
	})
	b.StopTimer()
	var total, done int
	check(b, s.Pool.QueryRow(ctx, "SELECT count(*),count(*) FILTER(WHERE status='completed') FROM runs").Scan(&total, &done))
	if total != b.N || done != b.N {
		b.Fatalf("expected %d runs, queued %d, completed %d", b.N, total, done)
	}
	b.ReportMetric(float64(done)/b.Elapsed().Seconds(), "runs/s")
}

func TestStepReceiptRequiresSameOperationAndLiveLease(t *testing.T) {
	s, ctx := database(t), t.Context()
	id, err := s.Enqueue(ctx, Request{Workflow: "order"})
	check(t, err)
	job, err := s.Claim(ctx, worker)
	check(t, err)
	a := Action{Name: "charge", Lease: job.Lease, RequestID: "start-id"}
	conflict := func(action string, body Action) {
		t.Helper()
		if err := s.Apply(ctx, id, action, body); !errors.Is(err, ErrConflict) {
			t.Fatalf("expected %s conflict, got %v", action, err)
		}
	}
	check(t, s.Apply(ctx, id, "begin", a))
	check(t, s.Apply(ctx, id, "heartbeat", Action{Lease: job.Lease}))
	check(t, s.Apply(ctx, id, "begin", a))
	changed := a
	changed.Name = "email"
	conflict("begin", changed)
	changed = a
	changed.RequestID = "other-id"
	conflict("begin", changed)
	b := Action{Name: "charge", Lease: job.Lease, RequestID: "write-id", Output: json.RawMessage("42")}
	var group sync.WaitGroup
	for range 8 {
		group.Go(func() {
			if err := s.Apply(ctx, id, "checkpoint", b); err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	conflict("begin", a)
	changed = b
	changed.Output = json.RawMessage("43")
	conflict("checkpoint", changed)
	changed = b
	changed.Lease = "stale"
	conflict("checkpoint", changed)
	changed = b
	changed.RequestID = ""
	conflict("checkpoint", changed)
	d, err := s.Get(ctx, id)
	check(t, err)
	if len(d.Events) != 4 || len(d.Steps) != 1 || string(d.Steps[0].Output) != "42" {
		t.Fatalf("unexpected history %+v", d)
	}
	_, err = s.Pool.Exec(ctx, "UPDATE runs SET lease_until=now()-interval '1s'")
	check(t, err)
	conflict("checkpoint", b)
}

func TestUnconfirmedDeliveryAndFencing(t *testing.T) {
	s := database(t)
	ctx := t.Context()
	id, err := s.Enqueue(ctx, Request{Workflow: "order", MaxAttempts: 1})
	check(t, err)
	w := worker
	w.Confirm = true
	claim := func() *Job {
		t.Helper()
		job, err := s.Claim(ctx, w)
		check(t, err)
		if job == nil || job.ID != id || job.Attempt != 1 || !job.ConfirmationRequired {
			t.Fatalf("unexpected reservation %+v", job)
		}
		return job
	}
	expire := func() {
		t.Helper()
		_, err = s.Pool.Exec(ctx, "UPDATE runs SET lease_until=now()-interval '1 second' WHERE id=$1", id)
		check(t, err)
		check(t, s.Reap(ctx))
		check(t, s.Reap(ctx))
	}
	first := claim()
	a := Action{Lease: first.Lease, Name: "charge", Duration: 1, Error: "undelivered"}
	for _, op := range []string{"begin", "checkpoint", "sleep", "fail", "complete"} {
		if err := s.Apply(ctx, id, op, a); !errors.Is(err, ErrConflict) {
			t.Fatalf("%s on pending reservation: %v", op, err)
		}
	}
	expire()
	second := claim()
	if err := s.Apply(ctx, id, "heartbeat", a); !errors.Is(err, ErrConflict) {
		t.Fatalf("old confirmation accepted: %v", err)
	}
	a.Lease = second.Lease
	check(t, s.Apply(ctx, id, "heartbeat", a))
	check(t, s.Apply(ctx, id, "heartbeat", a))
	check(t, s.Apply(ctx, id, "begin", a))
	expire()
	d, err := s.Get(ctx, id)
	check(t, err)
	if d.Status != "dead" || d.Attempt != 1 || len(d.Steps) != 1 || d.Steps[0].Status != "failed" {
		t.Fatalf("confirmed worker death should spend the attempt: %+v", d)
	}
}

func TestCancelUnconfirmedDelivery(t *testing.T) {
	s := database(t)
	ctx := t.Context()
	id, err := s.Enqueue(ctx, Request{Workflow: "order"})
	check(t, err)
	w := worker
	w.Confirm = true
	job, err := s.Claim(ctx, w)
	check(t, err)
	check(t, s.Apply(ctx, id, "cancel", Action{}))
	if err := s.Apply(ctx, id, "heartbeat", Action{Lease: job.Lease}); !errors.Is(err, ErrConflict) {
		t.Fatalf("canceled reservation revived: %v", err)
	}
	check(t, s.Reap(ctx))
	other, err := s.Claim(ctx, w)
	check(t, err)
	if other != nil {
		t.Fatal("canceled job redelivered")
	}
}
