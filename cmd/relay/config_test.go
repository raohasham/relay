package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/raohasham/relay/internal/api"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func tenantDatabase(t *testing.T) string {
	t.Helper()
	raw := os.Getenv("TEST_DATABASE_URL")
	if raw == "" {
		t.Skip("TEST_DATABASE_URL required")
	}
	uri, err := url.Parse(raw)
	must(t, err)
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, raw)
	must(t, err)
	name := fmt.Sprintf("tenant_test_%d", time.Now().UnixNano())
	_, err = conn.Exec(ctx, "CREATE DATABASE "+name)
	must(t, err)
	t.Cleanup(func() {
		defer conn.Close(ctx)
		_, err := conn.Exec(ctx, "DROP DATABASE "+name)
		must(t, err)
	})
	uri.Path = "/" + name
	return uri.String()
}

func TestTenantBoundary(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tenants.json")
	t.Setenv("RELAY_DEV", "false")
	t.Setenv("RELAY_TENANTS_FILE", path)
	var list []map[string]any
	for _, name := range []string{"alpha", "beta"} {
		t.Setenv(name+"_DB", tenantDatabase(t))
		var tokens []map[string]string
		for _, role := range []string{"operator", "worker", "producer", "viewer"} {
			key := name + "_" + role
			t.Setenv(key, strings.Repeat(key, 4))
			tokens = append(tokens, map[string]string{"role": role, "env": key})
		}
		list = append(list, map[string]any{"name": name, "databaseEnv": name + "_DB", "tokens": tokens})
	}
	data, err := json.Marshal(list)
	must(t, err)
	must(t, os.WriteFile(path, data, 0600))
	configs, err := settings(false)
	must(t, err)
	var servers []api.Server
	for _, c := range configs {
		store, err := connect(t.Context(), c, true)
		must(t, err)
		t.Cleanup(store.Pool.Close)
		c.server.Store = store
		servers = append(servers, c.server)
	}
	wrong := configs[1]
	wrong.dsn = configs[0].dsn
	if db, err := connect(t.Context(), wrong, true); err == nil {
		db.Pool.Close()
		t.Fatal("rebound a tenant database")
	}
	gateway, err := api.Gateway(servers, "")
	must(t, err)
	call := func(key, method, path, body string, expected int) string {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+os.Getenv(key))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Relay-Tenant", "beta")
		w := httptest.NewRecorder()
		gateway.ServeHTTP(w, r)
		if w.Code != expected {
			t.Fatalf("%s %s %s: want %d got %d %s", key, method, path, expected, w.Code, w.Body.String())
		}
		return strings.TrimSpace(w.Body.String())
	}
	const order = `{"workflow":"order","input":"private","key":"same"}`
	var item struct {
		ID string `json:"id"`
	}
	must(t, json.Unmarshal([]byte(call("alpha_producer", "POST", "/v1/runs", order, 200)), &item))
	call("alpha_viewer", "POST", "/v1/runs", order, 403)
	call("alpha_producer", "GET", "/v1/runs", "", 403)
	call("alpha_worker", "GET", "/metrics", "", 403)
	metrics := call("alpha_viewer", "GET", "/metrics", "", 200)
	for _, metric := range []string{"relay_dead_runs 0", "relay_inflight_submissions 0", "relay_submission_limit 128", "relay_rejected_submissions_total 0"} {
		if !strings.Contains(metrics, metric) {
			t.Errorf("missing metric %q", metric)
		}
	}
	call("alpha_viewer", "POST", "/v1/runs/"+item.ID+"/cancel", "{}", 403)
	call("alpha_worker", "POST", "/v1/runs/"+item.ID+"/cancel", "{}", 403)
	call("alpha_viewer", "GET", "/v1/runs/"+item.ID, "", 200)
	call("beta_operator", "GET", "/v1/runs/"+item.ID, "", 404)
	call("beta_operator", "POST", "/v1/runs/"+item.ID+"/cancel", "{}", 404)
	if call("alpha_viewer", "GET", "/v1/stats", "", 200) == "[]" {
		t.Fatal("missing statistics")
	}
	for _, path := range []string{"runs", "stats", "workflows", "schedules", "workers", "archive"} {
		if call("beta_viewer", "GET", "/v1/"+path, "", 200) != "[]" {
			t.Fatal("tenant leakage", path)
		}
	}
	const worker = `{"id":"node","workflows":["order"]}`
	call("beta_worker", "POST", "/v1/claim", worker, 204)
	call("alpha_worker", "POST", "/v1/claim", worker, 200)
	if strings.Contains(call("beta_producer", "POST", "/v1/runs", order, 200), item.ID) {
		t.Fatal("cross-tenant deduplication")
	}
	call("beta_worker", "POST", "/v1/claim", worker, 200)
	servers[1].Credentials[0] = servers[0].Credentials[0]
	if _, err := api.Gateway(servers, ""); err == nil {
		t.Fatal("duplicate tokens allowed")
	}
}

func TestUnsafeConfiguration(t *testing.T) {
	for _, pair := range [][2]string{{"", "24h"}, {"zero", ""}, {"0s", ""}, {"1s", "-1s"}} {
		if _, err := retention(pair[0], pair[1]); err == nil {
			t.Fatal("unsafe retention", pair)
		}
	}
	t.Setenv("RELAY_TENANTS_FILE", "/does-not-matter")
	t.Setenv("RELAY_DEV", "true")
	if _, err := settings(false); err == nil {
		t.Fatal("dev tenant mode allowed")
	}
}

func TestExplicitMigrationMode(t *testing.T) {
	for _, tc := range []struct {
		args            []string
		env             string
		only, auto, bad bool
	}{
		{nil, "", false, true, false},
		{nil, "false", false, false, false},
		{nil, "typo", false, false, true},
		{[]string{"migrate"}, "false", true, true, false},
		{[]string{"migrte"}, "", false, false, true},
		{[]string{"migrate", "unexpected"}, "", false, false, true},
	} {
		only, auto, err := migrationMode(tc.args, tc.env)
		if only != tc.only || auto != tc.auto || (err != nil) != tc.bad {
			t.Fatalf("mode %+v: %v %v %v", tc, only, auto, err)
		}
	}
	t.Setenv("RELAY_TENANTS_FILE", "")
	t.Setenv("RELAY_TOKEN", "")
	t.Setenv("RELAY_DEV", "false")
	t.Setenv("DATABASE_URL", "postgres://localhost/example")
	if _, err := settings(false); err == nil {
		t.Fatal("server missing token")
	}
	_, err := settings(true)
	must(t, err)
}

func TestRuntimeNeverMigratesAndVerifiesSchema(t *testing.T) {
	ctx := t.Context()
	c := config{dsn: tenantDatabase(t), server: api.Server{Tenant: "production"}}
	reject := func(attempt config) {
		t.Helper()
		if pool, err := connect(ctx, attempt, false); err == nil {
			pool.Pool.Close()
			t.Fatal("runtime accepted an unprepared or mismatched database")
		}
	}
	reject(c)
	db, err := connect(ctx, c, true)
	must(t, err)
	defer db.Pool.Close()
	runtime, err := connect(ctx, c, false)
	must(t, err)
	runtime.Pool.Close()
	wrong := c
	wrong.server.Tenant = "other"
	reject(wrong)
	_, err = db.Pool.Exec(ctx, "DELETE FROM relay_migrations WHERE name='004_step_receipt.sql'")
	must(t, err)
	reject(c)
}
