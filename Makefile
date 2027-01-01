.PHONY: build check test bench verify
build:
	npm run build
	go build -trimpath -o bin/relay ./cmd/relay

test:
	go test -race -count=1 ./...
	npm test

check: build test
	@test -n "$$TEST_DATABASE_URL" || (echo 'Set TEST_DATABASE_URL to a disposable PostgreSQL database'; exit 1)
	go vet ./...
	test -z "$$(gofmt -l cmd internal)"
	node tests/restart.mjs

bench:
	@test -n "$$TEST_DATABASE_URL"
	go test -run '^$$' -bench=. -benchtime=5s -benchmem ./internal/engine

verify:
	bash tests/verify.sh
