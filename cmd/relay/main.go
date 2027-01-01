package main

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/raohasham/relay/internal/api"
)

var version = "development"

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	if err := run(); err != nil {
		slog.Error("relay stopped", "error", err)
		os.Exit(1)
	}
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func run() error {
	if len(os.Args) == 2 && os.Args[1] == "version" {
		fmt.Println("relay", version)
		return nil
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	migrateOnly, autoMigrate, err := migrationMode(os.Args[1:], os.Getenv("RELAY_AUTO_MIGRATE"))
	if err != nil {
		return err
	}
	configs, err := settings(migrateOnly)
	if err != nil {
		return err
	}
	lease, err := time.ParseDuration(env("RELAY_LEASE", "30s"))
	if err != nil || lease < 2*time.Second || lease > 5*time.Minute {
		return fmt.Errorf("RELAY_LEASE must be between 2s and 5m")
	}
	limit, err := strconv.Atoi(env("RELAY_MAX_INFLIGHT_SUBMISSIONS", "128"))
	if err != nil || limit < 1 || limit > 4096 {
		return fmt.Errorf("RELAY_MAX_INFLIGHT_SUBMISSIONS must be between 1 and 4096")
	}
	servers := make([]api.Server, len(configs))
	for i, c := range configs {
		servers[i] = c.server
		servers[i].SubmissionLimit = limit
	}
	if !migrateOnly {
		if _, err = api.Gateway(servers, ""); err != nil {
			return err
		}
	}
	if servers[0].Dev && !migrateOnly {
		slog.Warn("development mode: unauthenticated API")
	}
	for i, c := range configs {
		startup, cancel := context.WithTimeout(ctx, 30*time.Second)
		store, err := connect(startup, c, autoMigrate)
		cancel()
		if err != nil {
			return fmt.Errorf("workspace %s: %w", c.server.Tenant, err)
		}
		defer store.Pool.Close()
		store.Lease = lease
		servers[i].Store = store
		configs[i].server.Store = store
	}
	if migrateOnly {
		return nil
	}
	handler, err := api.Gateway(servers, env("RELAY_WEB_DIR", "web/dist"))
	if err != nil {
		return err
	}
	server := &http.Server{Handler: handler, Addr: env("RELAY_ADDR", "127.0.0.1:3000"), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16384}
	tasks, done := context.WithCancel(ctx)
	defer done()
	for _, c := range configs {
		background(tasks, c)
	}
	failures := make(chan error, 1)
	go func() { slog.Info("listening", "address", server.Addr); failures <- server.ListenAndServe() }()
	select {
	case err := <-failures:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	}
}

func maintain(ctx context.Context, name string, interval time.Duration, fn func(context.Context) error) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		tick, cancel := context.WithTimeout(ctx, 10*time.Second)
		if err := fn(tick); err != nil && ctx.Err() == nil {
			slog.Error(name, "error", err)
		}
		cancel()
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
