package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/raohasham/relay/internal/api"
	"github.com/raohasham/relay/internal/engine"
)

type workspace struct {
	Name        string `json:"name"`
	DatabaseEnv string `json:"databaseEnv"`
	Tokens      []struct {
		Role api.Role `json:"role"`
		Env  string   `json:"env"`
	} `json:"tokens"`
	ArchiveAfter string `json:"archiveAfter"`
	PurgeAfter   string `json:"purgeAfter"`
}
type config struct {
	server    api.Server
	dsn       string
	retention engine.Retention
}

func retention(archive, purge string) (engine.Retention, error) {
	var p engine.Retention
	if archive == "" && purge == "" {
		return p, nil
	}
	d, err := time.ParseDuration(archive)
	if err != nil || d < time.Second {
		return p, errors.New("archiveAfter must be at least 1s")
	}
	p.ArchiveAfter = d
	if purge != "" {
		d, err = time.ParseDuration(purge)
		if err != nil || d < time.Second {
			return p, errors.New("purgeAfter must be at least 1s")
		}
		p.PurgeAfter = d
	}
	return p, nil
}

func migrationMode(args []string, setting string) (migrateOnly, autoMigrate bool, err error) {
	if len(args) == 1 && args[0] == "migrate" {
		return true, true, nil
	}
	if len(args) != 0 {
		return false, false, errors.New("usage: relay [migrate|version]")
	}
	switch setting {
	case "", "true":
		return false, true, nil
	case "false":
		return false, false, nil
	default:
		return false, false, errors.New("RELAY_AUTO_MIGRATE must be true or false")
	}
}

func settings(migrateOnly bool) ([]config, error) {
	path := os.Getenv("RELAY_TENANTS_FILE")
	dev := os.Getenv("RELAY_DEV") == "true"
	if path == "" {
		c := config{server: api.Server{Tenant: "default", Dev: dev}, dsn: os.Getenv("DATABASE_URL")}
		if c.dsn == "" {
			return nil, errors.New("DATABASE_URL required")
		}
		if !migrateOnly && !dev && os.Getenv("RELAY_TOKEN") == "" {
			return nil, errors.New("RELAY_TOKEN required")
		}
		for _, role := range []struct {
			name string
			role api.Role
		}{
			{"RELAY_TOKEN", api.Operator}, {"RELAY_WORKER_TOKEN", api.Worker},
			{"RELAY_VIEWER_TOKEN", api.Viewer}, {"RELAY_PRODUCER_TOKEN", api.Producer},
		} {
			if secret := os.Getenv(role.name); secret != "" {
				c.server.Credentials = append(c.server.Credentials, api.Credential{Secret: secret, Role: role.role})
			}
		}
		policy, err := retention(os.Getenv("RELAY_ARCHIVE_AFTER"), os.Getenv("RELAY_PURGE_AFTER"))
		c.retention = policy
		return []config{c}, err
	}
	if dev {
		return nil, errors.New("multi-tenant mode cannot run in development mode")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	dec := json.NewDecoder(file)
	dec.DisallowUnknownFields()
	var records []workspace
	if dec.Decode(&records) != nil || dec.Decode(&struct{}{}) != io.EOF || len(records) == 0 {
		return nil, errors.New("invalid tenant configuration")
	}
	var out []config
	seen := make(map[string]bool)
	for _, item := range records {
		if !engine.Name.MatchString(item.Name) || seen[item.Name] {
			return nil, errors.New("invalid or repeated workspace")
		}
		seen[item.Name] = true
		c := config{server: api.Server{Tenant: item.Name}, dsn: os.Getenv(item.DatabaseEnv)}
		if c.dsn == "" {
			return nil, fmt.Errorf("missing database URL for %q", item.Name)
		}
		for _, t := range item.Tokens {
			c.server.Credentials = append(c.server.Credentials, api.Credential{Secret: os.Getenv(t.Env), Role: t.Role})
		}
		c.retention, err = retention(item.ArchiveAfter, item.PurgeAfter)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, nil
}

// Require a writable primary and bind every new runtime connection to the
// expected tenant, including when pgx selects a different host after failover.
func connect(ctx context.Context, c config, autoMigrate bool) (*engine.Store, error) {
	cfg, err := pgxpool.ParseConfig(c.dsn)
	if err != nil {
		return nil, errors.New("invalid database configuration")
	}
	cfg.ConnConfig.ValidateConnect = pgconn.ValidateConnectTargetSessionAttrsReadWrite
	if cfg.ConnConfig.ConnectTimeout == 0 {
		cfg.ConnConfig.ConnectTimeout = 3 * time.Second
	}
	if autoMigrate {
		bootstrap, err := pgxpool.NewWithConfig(ctx, cfg.Copy())
		if err != nil {
			return nil, err
		}
		defer bootstrap.Close()
		if err = engine.New(bootstrap).MigrateFor(ctx, c.server.Tenant); err != nil {
			return nil, err
		}
	}
	cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		return engine.VerifyWorkspace(ctx, conn, c.server.Tenant)
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	if err = pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return engine.New(pool), nil
}

func background(ctx context.Context, c config) {
	store := c.server.Store
	run := func(task string, interval time.Duration, fn func(context.Context) error) {
		go maintain(ctx, c.server.Tenant+"/"+task, interval, fn)
	}
	run("recovery", time.Second, store.Reap)
	run("scheduler", time.Second, store.Tick)
	run("worker cleanup", time.Hour, func(ctx context.Context) error {
		_, err := store.Pool.Exec(ctx, "DELETE FROM workers WHERE seen_at<now()-interval '24 hours'")
		return err
	})
	if c.retention.ArchiveAfter > 0 {
		run("retention", time.Second, func(ctx context.Context) error {
			result, err := store.Retain(ctx, c.retention)
			if result.Archived+result.Purged > 0 {
				slog.Info("retention", "tenant", c.server.Tenant, "archived", result.Archived, "purged", result.Purged)
			}
			return err
		})
	}
}
