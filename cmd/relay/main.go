package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/raohasham/relay/internal/api"
	"github.com/raohasham/relay/internal/engine"
)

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
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	token, worker := os.Getenv("RELAY_TOKEN"), os.Getenv("RELAY_WORKER_TOKEN")
	dev := os.Getenv("RELAY_DEV") == "true"
	if dev && (token != "" || worker != "") {
		return errors.New("remove RELAY_DEV when using tokens")
	}
	if !dev && (len(token) < 32 || (worker != "" && (len(worker) < 32 || worker == token))) {
		return errors.New("set RELAY_TOKEN and, optionally, a distinct RELAY_WORKER_TOKEN (at least 32 bytes each)")
	}
	if dev {
		slog.Warn("development mode: unauthenticated API")
	}
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		return errors.New("DATABASE_URL required")
	}
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return err
	}
	defer pool.Close()
	store := engine.New(pool)
	lease, err := time.ParseDuration(env("RELAY_LEASE", "30s"))
	if err != nil || lease < 2*time.Second || lease > 5*time.Minute {
		return fmt.Errorf("RELAY_LEASE must be between 2s and 5m")
	}
	store.Lease = lease
	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err = store.Migrate(startup); err != nil {
		return err
	}
	if len(os.Args) == 2 && os.Args[1] == "migrate" {
		return nil
	}
	handler := api.Server{Store: store, Token: token, WorkerToken: worker, Dev: dev, WebDir: env("RELAY_WEB_DIR", "web/dist")}.Handler()
	server := &http.Server{Handler: handler, Addr: env("RELAY_ADDR", "127.0.0.1:3000"), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16384}
	go maintain(ctx, "recovery", time.Second, store.Reap)
	go maintain(ctx, "scheduler", time.Second, store.Tick)
	go maintain(ctx, "worker cleanup", time.Hour, func(ctx context.Context) error {
		_, err := pool.Exec(ctx, "DELETE FROM workers WHERE seen_at<now()-interval '24 hours'")
		return err
	})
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
