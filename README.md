# Relay

Relay runs durable, sequential TypeScript workflows on Go and PostgreSQL. Workers execute your code. The API persists inputs, leases, checkpoints, timers, retries and results. The React console shows recent activity, individual step timelines and execution history.

[Install the beta](INSTALL.md) · [Production deployment](deploy/production/README.md) · [Operations and access roles](OPERATIONS.md) · [Verification results](VERIFICATION.md) · [PostgreSQL failover drill](deploy/ha/README.md) · [SDK reference](sdk/README.md)

**0.2.0-beta.1** is available under the [MIT license](LICENSE). Build the SDK and Linux server from Git with the [release instructions](INSTALL.md#build-from-a-git-checkout).

Relay supports database-per-tenant isolation, four access roles, scheduled archival and optional payload expiry. Workers can guard HTTP effects and terminate isolated steps on cancellation. All external effects still require downstream idempotency.

For a production deployment, use the [HTTPS profile](deploy/production/README.md) with an external PostgreSQL service, separate runtime and migration roles, and your own worker processes. The [recovery drill](tests/recovery.sh) tests the profile in an isolated environment.

## Run locally with Docker Compose

Use Docker with Compose v2. In a fresh checkout, generate three separate random values. The example uses hex so the database password is safe in a connection URL. Keep the resulting file private.

```sh
umask 077
test ! -e .env && for key in POSTGRES_PASSWORD RELAY_TOKEN RELAY_WORKER_TOKEN; do
  printf '%s=%s\n' "$key" "$(openssl rand -hex 32)"
done > .env
docker compose --profile example up --build --wait
```

Open [localhost on port 3000](http://localhost:3000), enter the operator value from `RELAY_TOKEN`, and choose **Trigger run**. Enter `process-order` with `{"reference":"INV-123","retry":true}`. The sample validates the order, simulates an upstream timeout, recovers, sleeps for two seconds and records a follow-up. It sends no emails or payments. Use `{"fail":true}` to see a run exhaust its retries. Redrive a failed run after resolving the cause. A permanent fault in its input will still fail.

To try several workers, run `docker compose --profile example up --scale worker=3 -d`. Omit the example profile when providing your own worker. The API listens on host loopback, and PostgreSQL uses a named volume. Run `docker compose --profile example down` to stop the stack and preserve its data.

## Write a workflow

The SDK is an npm workspace in this repository. Use Node 22.14+ and run `npm ci && npm run build` in the root. The following example can run as a local ESM module. Set `RELAY_TOKEN` in the worker process to the worker credential from the API configuration. This example simulates the external effects.

```ts
import { Relay } from "@relay/workflow"

const workflow = new Relay()
workflow.define("process-order-v1", async (step, input) => {
  const invoice = await step.run("invoice", async ({ idempotencyKey }) => {
    // Pass this key to the billing provider.
    return { invoiceId: idempotencyKey, order: input }
  })
  await step.sleep("24h")
  return step.run("followup", async ({ idempotencyKey }) => {
    // Use the email provider's idempotency support here.
    return { invoiceId: invoice.invoiceId, notificationId: idempotencyKey }
  })
})

const stop = new AbortController()
process.once("SIGTERM", () => stop.abort())
await workflow.work({ concurrency: 8, signal: stop.signal })
```

Use a separate producer with the producer credential. Use a viewer credential to inspect results.

```ts
import { Relay } from "@relay/workflow"

const client = new Relay()
const { id } = await client.start("process-order-v1", {
  input: { orderId: "A-123" }, key: "invoice:A-123", maxAttempts: 5
})
const viewer = new Relay({ token: process.env.RELAY_VIEWER_TOKEN })
console.log(await viewer.get(id))
```

Use `run(name, handler, options)` for registration plus enqueue in one process. Call `work()` to start polling. Only register a given name once per worker process. Use `start()` for subsequent submissions. See [SDK usage](sdk/README.md) for scheduling, cancellation and replay rules.

## Execution guarantees

| Situation | Relay behavior |
| --- | --- |
| Submission is retried | An optional globally unique request key deduplicates the same serialized request. A changed request with the same key returns HTTP 409. |
| A claim response is lost | The SDK confirms delivery with a heartbeat before running the handler. An unconfirmed claim is requeued on expiry with the same attempt number. |
| A step acknowledgement is lost | SDK 0.2 retries the same write. The API recognizes an identical begin or checkpoint from the current lease and preserves a single audit event. Upgrade all API replicas before workers. |
| Two workers request a job | A PostgreSQL transaction uses `FOR UPDATE SKIP LOCKED` and issues a new lease. The SDK limits in-flight claims to the worker's configured concurrency. |
| Worker dies mid-step | The reaper handles expired leases. The next worker replays saved results and retries the unfinished operation with the same step key. Expired or superseded leases cannot modify state. |
| Workflow sleeps | Committing a sleep persists its wake time and releases the worker. A subsequent claim marks the sleep complete without consuming a retry. |
| Step fails | The delay is randomized between half and all of the exponential window. The first window is one second and doubles to a maximum of 15 minutes. Attempts are counted across the whole run. |
| Retry limit is reached | The run moves to the dead-letter queue. Redrive resets its attempt budget, retains completed steps and preserves the run ID and event history. |
| API is offline at a cron tick | Each overdue schedule emits one catch-up run and advances to its next future tick in one transaction. Multiple missed ticks coalesce. |
| Operator cancels | The lease is revoked. The next lease check signals cancellation to the worker. Already-issued external requests may still succeed. |

**External effects have at-least-once delivery semantics.** A process may crash after a payment succeeds and before Relay saves the result. Use the supplied `idempotencyKey` with the receiving service or a durable uniqueness constraint. Keep side effects inside awaited steps. Payloads and results are JSON. Do not depend on object property ordering during replay.

## Development

Install Go 1.26, Node 22.14+, npm and PostgreSQL 17. Use a dedicated database. Migrations run at startup under a PostgreSQL advisory lock.

```sh
npm ci
make build
export DATABASE_URL='postgres://localhost/relay?sslmode=disable'
export RELAY_DEV=true
bin/relay
```

In a second terminal, run `npm run demo` for an example worker. Development mode disables API authentication. Keep it private and isolated. To populate an **empty disposable** database with optional synthetic activity, use a database whose name ends in `_demo`, stop other local servers on port 3000, and run the following commands.

```sh
export DATABASE_URL='postgres://localhost/relay_demo?sslmode=disable'
RELAY_DEV=true bin/relay migrate
psql "$DATABASE_URL" -f examples/sandbox.sql
npm run sandbox
```

The sandbox starts three sample worker loops and submits up to 720 example jobs. Normal startup never seeds history or generates traffic. The dashboard uses the API on the same origin. Rebuild the web workspace after changing it.

## Verification

Run `make verify` from a Git checkout on Linux x86-64 to check a change locally. Install the [build tools](INSTALL.md#build-from-a-git-checkout) and Docker with Compose v2 first. Set `CHROMIUM_PATH` to an installed Chromium binary or let Playwright download one. Leave loopback ports 3100, 3141 and 3148 free.

The command installs dependencies, starts disposable PostgreSQL 17 databases, runs `make check`, tests the release packages, exercises the API and dashboard, and verifies HTTPS backup and restore. It cleans up the test services on exit. The packaging step uses committed `HEAD`, so commit changes before checking the release archives.

### Run individual checks

Use an isolated test database with a role allowed to create temporary test databases for the tenant suite. The PostgreSQL unit and integration suite creates and removes its own schemas. The restart and HTTP suites write test runs into the configured database.

```sh
npm ci
export TEST_DATABASE_URL='postgres://localhost/relay_test?sslmode=disable'
make check
make bench
```

`make check` builds both clients and the server, runs the Go race detector and vet, executes SDK tests, and kills and restarts the API during a durable sleep. Go skips database tests if `TEST_DATABASE_URL` is unset. The benchmark measures concurrent enqueue, claim and completion against PostgreSQL and verifies the final counts. It excludes HTTP and user steps.

Run the remaining tests against a disposable server with a two-second lease. These exercise real Node process death, concurrency, timeouts, heartbeats, replay, browser controls and authentication.

```sh
npx playwright install chromium
export RELAY_URL=http://127.0.0.1:3100
export RELAY_TOKEN="$(openssl rand -hex 32)"
export RELAY_VIEWER_TOKEN="$(openssl rand -hex 32)"
DATABASE_URL="$TEST_DATABASE_URL" RELAY_DEV=false RELAY_LEASE=2s RELAY_ADDR=127.0.0.1:3100 bin/relay &
pid=$!
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$RELAY_URL/readyz"
npm run e2e && npm run browser
kill "$pid"
```

See [operations](OPERATIONS.md) for configuration, API routes, monitoring and rollout guidance.
