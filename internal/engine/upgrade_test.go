package engine

import (
	"encoding/json"
	"sync"
	"testing"
)

// Exercise a populated pre-0.2 schema. Upgrading must not silently turn
// existing workers' leases into unconfirmed reservations.
func TestUpgradeFromLifecycleWithLiveAndExpiredLeases(t *testing.T) {
	ctx := t.Context()
	db := emptyDatabase(t)
	_, err := db.Pool.Exec(ctx, "CREATE TABLE relay_migrations(name text PRIMARY KEY)")
	check(t, err)
	for _, name := range []string{"001_init.sql", "002_queue.sql", "003_lifecycle.sql"} {
		data, err := migrations.ReadFile("migrations/" + name)
		check(t, err)
		_, err = db.Pool.Exec(ctx, string(data))
		check(t, err)
		_, err = db.Pool.Exec(ctx, "INSERT INTO relay_migrations VALUES ($1)", name)
		check(t, err)
	}
	_, err = db.Pool.Exec(ctx, "INSERT INTO relay_workspace(name) VALUES('default')")
	check(t, err)
	request := Request{Workflow: "order", MaxAttempts: 1, Key: "live"}
	id, err := db.Enqueue(ctx, request)
	check(t, err)
	expired, err := db.Enqueue(ctx, Request{Workflow: "order", MaxAttempts: 1})
	check(t, err)
	var lease string
	check(t, db.Pool.QueryRow(ctx, `UPDATE runs SET status='running',lease=gen_random_uuid(),
		lease_until=now()+interval '1 minute',worker='legacy' WHERE id=$1 RETURNING lease`, id).Scan(&lease))
	_, err = db.Pool.Exec(ctx, `INSERT INTO steps(run_id,position,name,kind,status) VALUES($1,0,'paid','run','running')`, id)
	check(t, err)
	_, err = db.Pool.Exec(ctx, `UPDATE runs SET status='running',lease=gen_random_uuid(),
		lease_until=now()-interval '1 minute',worker='lost' WHERE id=$1`, expired)
	check(t, err)
	var racers sync.WaitGroup
	for range 4 {
		racers.Go(func() {
			if err := db.Migrate(ctx); err != nil {
				t.Error(err)
			}
		})
	}
	racers.Wait()
	check(t, db.Reap(ctx))
	check(t, db.Apply(ctx, id, "checkpoint", Action{Lease: lease, Name: "paid", Output: json.RawMessage("42")}))
	check(t, db.Apply(ctx, id, "complete", Action{Lease: lease, Position: 1, Output: json.RawMessage("42")}))
	dup, err := db.Enqueue(ctx, request)
	check(t, err)
	if dup != id {
		t.Fatal("submission identity lost across upgrade")
	}
	d, err := db.Get(ctx, id)
	check(t, err)
	if d.Status != "completed" || len(d.Steps) != 1 || string(d.Steps[0].Output) != "42" {
		t.Fatalf("legacy step lost: %+v", d)
	}
	dead, err := db.Get(ctx, expired)
	check(t, err)
	if dead.Status != "dead" {
		t.Fatalf("expired legacy attempt was not counted: %+v", dead)
	}
}
