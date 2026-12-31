package engine

import (
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestArchiveAndPurge(t *testing.T) {
	s := database(t)
	ctx := t.Context()
	req := Request{Workflow: "order", Key: "unique", Input: json.RawMessage(`{"invoice":123}`)}
	id, err := s.Enqueue(ctx, req)
	check(t, err)
	job, err := s.Claim(ctx, worker)
	check(t, err)
	a := Action{Name: "calculate", Lease: job.Lease, Output: json.RawMessage("998")}
	check(t, s.Apply(ctx, id, "begin", a))
	check(t, s.Apply(ctx, id, "checkpoint", a))
	a.Position++
	check(t, s.Apply(ctx, id, "complete", a))
	_, err = s.Pool.Exec(ctx, `INSERT INTO events(run_id,kind,message) SELECT $1,'extra','audit' FROM generate_series(1,250)`, id)
	check(t, err)
	dead, err := s.Enqueue(ctx, Request{Workflow: "order", MaxAttempts: 1})
	check(t, err)
	j, err := s.Claim(ctx, worker)
	check(t, err)
	check(t, s.Apply(ctx, dead, "fail", Action{Lease: j.Lease, Error: "unavailable"}))
	canceled, err := s.Enqueue(ctx, Request{Workflow: "order"})
	check(t, err)
	check(t, s.Apply(ctx, canceled, "cancel", Action{}))
	_, err = s.Pool.Exec(ctx, "UPDATE runs SET finished_at=now()-interval '3 days'")
	check(t, err)
	fresh, err := s.Enqueue(ctx, Request{Workflow: "order"})
	check(t, err)
	check(t, s.Apply(ctx, fresh, "cancel", Action{}))
	active, err := s.Enqueue(ctx, Request{Workflow: "order"})
	check(t, err)

	policy := Retention{ArchiveAfter: 24 * time.Hour}
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			if _, err := s.Retain(ctx, policy); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	archived, err := s.Archives(ctx, "")
	check(t, err)
	if len(archived) != 2 {
		t.Fatalf("archives %+v", archived)
	}
	next, err := s.Archives(ctx, archived[0].ID)
	check(t, err)
	if len(next) != 1 || next[0].ID != archived[1].ID {
		t.Fatal(next)
	}
	detail, err := s.Get(ctx, id)
	check(t, err)
	if detail.ArchivedAt == nil || string(detail.Output) != "998" || len(detail.Events) != 255 || string(detail.Steps[0].Output) != "998" {
		t.Fatal("archive missing data", len(detail.Events))
	}
	for _, current := range []string{fresh, dead, active} {
		live, err := s.Get(ctx, current)
		check(t, err)
		if live.ArchivedAt != nil {
			t.Fatal("ineligible run archived")
		}
	}
	_, err = s.Pool.Exec(ctx, "UPDATE run_archives SET archived_at=now()-interval '2 days'")
	check(t, err)
	result, err := s.Retain(ctx, policy)
	check(t, err)
	if result.Purged != 0 {
		t.Fatal("purge must be opt-in")
	}
	policy.PurgeAfter = time.Hour
	result, err = s.Retain(ctx, policy)
	check(t, err)
	if result.Purged != 2 {
		t.Fatal(result)
	}
	if _, err = s.Get(ctx, id); !errors.Is(err, ErrMissing) {
		t.Fatal(err)
	}
	again, err := s.Enqueue(ctx, req)
	check(t, err)
	if again != id {
		t.Fatal("submission forgotten")
	}
	req.Input = json.RawMessage("45")
	if _, err = s.Enqueue(ctx, req); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestFailedArchiveLeavesRunIntact(t *testing.T) {
	s := database(t)
	ctx := t.Context()
	id, err := s.Enqueue(ctx, Request{Workflow: "order"})
	check(t, err)
	check(t, s.Apply(ctx, id, "cancel", Action{}))
	_, err = s.Pool.Exec(ctx, `UPDATE runs SET finished_at=now()-interval '3 days';
 ALTER TABLE run_archives ADD CONSTRAINT simulate_write_failure CHECK (false)`)
	check(t, err)
	if _, err := s.Retain(ctx, Retention{ArchiveAfter: time.Hour}); err == nil {
		t.Fatal("archive write unexpectedly succeeded")
	}
	d, err := s.Get(ctx, id)
	check(t, err)
	if d.ArchivedAt != nil || len(d.Events) != 2 {
		t.Fatal("archive failure lost original run")
	}
}

func TestListContinuesAfterCursorArchived(t *testing.T) {
	s := database(t)
	ctx := t.Context()
	for range 3 {
		_, err := s.Enqueue(ctx, Request{Workflow: "order"})
		check(t, err)
	}
	// Equal timestamps force the UUID tie-breaker on both sides of archival.
	_, err := s.Pool.Exec(ctx, "UPDATE runs SET created_at=now()-interval '3 days'")
	check(t, err)
	rows, err := s.List(ctx, Filter{})
	check(t, err)
	cursor := rows[1].ID
	check(t, s.Apply(ctx, cursor, "cancel", Action{}))
	_, err = s.Pool.Exec(ctx, "UPDATE runs SET finished_at=now()-interval '2 days' WHERE id=$1", cursor)
	check(t, err)
	result, err := s.Retain(ctx, Retention{ArchiveAfter: time.Hour})
	check(t, err)
	if result.Archived != 1 {
		t.Fatalf("expected one archive, got %+v", result)
	}
	page, err := s.List(ctx, Filter{Workflow: "order", Cursor: cursor, Limit: 1})
	check(t, err)
	if len(page) != 1 || page[0].ID != rows[2].ID {
		t.Fatalf("expected older run %s, got %+v", rows[2].ID, page)
	}
}
