# Reliability checks

These measurements come from one four-vCPU Cloud machine. Use them as reproduction targets for this test setup. Actual throughput depends on database topology, payload size, step latency and worker capacity.

## 0.2.0-beta.1 integrated checks

These checks combine the four issue fixes, deployment changes and the worker reservation protocol. All network interruptions and leader changes used local disposable services.

| Scenario | Observed result |
| --- | --- |
| Two APIs and four independent Node workers | 10,800 workflows completed over a two-minute submission window at 90/s. Reconciled every run, 540 planned retries and 21,600 unique simulated effect keys. Zero reported errors or duplicate keys. |
| Latency with claim confirmation | Submission p95 89.7 ms. Creation to completion p50 102 ms, p95 1,226 ms, p99 1,777 ms, maximum 3,482 ms. The test included deliberate sleeps and backoff. |
| Last-attempt delivery | Dropping the successful claim response previously produced a dead letter before the handler started. Dropping both that reply and the first confirmation reply now completed with one attempt, one effect and a replacement lease. A confirmed worker crash still exhausted a one-attempt job. |
| Migration from schema 003 | Four concurrent migrators preserved live claims, failed an expired legacy lease normally, preserved the keyed submission and let the active worker finish its checkpoint. |
| Database failover | After stopping the synchronous primary, another became ready in 24.411 seconds. Interrupted work and sleep recovered, the invoice ran once and the old primary rejoined as a replica. This exercise uses a single host. |
| Distribution | An external TypeScript project installed the SDK tarball offline, compiled in strict mode, connected to the packaged API and completed an idempotent submission, sleep and isolated computation. |
| Recovery and access | Verified TLS with a local CA, separate PostgreSQL privileges, purge of expired archives, logical restore to a fresh database, schedule, deduplication, dead-letter redrive and checkpoint replay. |

For the [release build and packaged consumer](INSTALL.md#build-from-a-git-checkout), use a clean output directory. For the load test below, set `LOAD_RATE=90` and `LOAD_SECONDS=120`. Run both APIs with `RELAY_MAX_INFLIGHT_SUBMISSIONS=6`. The measurements include other lightweight activity on the host. Measure your own workload and topology before setting availability and capacity targets.

## Earlier SDK 0.2 checks

| Scenario | Observed result |
| --- | --- |
| Two-minute load test after retry changes | 10,800 completed at an offered rate of 90/s across two APIs and four workers. All 540 planned retries and 21,600 distinct simulated effect keys reconciled, with zero reported errors. |
| Latency while sharing the host with builds and tests | Submission p95 55.5 ms. Run p50 201 ms, p95 1,394 ms, p99 2,127 ms and maximum 4,307 ms. |
| Lost HTTP responses | A proxy dropped the first successful response after the API committed each operation. Begin, checkpoint, sleep and completion all recovered with one allowed attempt, one charge and one checkpoint. A keyed submission returned the original ID and an unkeyed write was sent once. |
| Lease fencing | Eight concurrent copies of the same checkpoint recorded a single event. Stale leases, a changed payload and an unkeyed replay were rejected. |
| Overload | A blocked producer exhausted its workspace’s submission slot. The next submission got 429, other tenants and worker requests reached validation, and the slot was returned after an invalid body. |
| Cold-start failover | A synchronous standby appeared in PostgreSQL before Patroni marked it eligible in etcd. Killing the primary in that gap blocked election. With the promotion target confirmed, the replacement became ready in 23.266 seconds, the sleep and stale claim recovered, and the former primary rejoined. |
| Database restore | A verified local HTTPS endpoint served a restricted runtime role. After a logical backup and restore to an empty database, the original database was disabled. The archived run, dead letter, schedule and submission identities survived and the order resumed without repeating the charge. |

An early run under concurrent container builds accepted 10,792 of 10,800 submissions. The load driver exited before draining 158 accepted workflows and obscured the submission errors. Restarting the workers and resubmitting the eight missing sequence numbers with their original keys yielded 10,800 distinct completed runs and 21,600 distinct checkpoints. The driver now reports submission failures with their status and drains accepted work before asserting totals.

To isolate retry behavior, a separate burst sent 48 simultaneous keyed requests into two submission slots with an 8 ms database delay. With closely spaced retries, 30 calls exhausted the HTTP 429 retry budget. After spreading retries out past the server's requested delay, two consecutive bursts each returned 48 successes. Retries remain bounded. A producer must handle final rejection and retain its key for later resubmission.

Run `make check` with a disposable PostgreSQL database, then run `npm run e2e` and `npm run browser` against the [test server](README.md#development). The [HTTPS drill](deploy/production/README.md#repeat-the-isolated-drill) and [failover drill](deploy/ha/README.md) use different disposable clusters. The HTTPS test uses Caddy's local CA. Production certificate issuance, managed backups, external effects and multi-host recovery must be validated for each deployment.

## Earlier baseline on ec138bc

| Scenario | Observed result |
| --- | --- |
| Six-minute sustained HTTP load | 21,600 completed at 60 submissions/s, including 2,160 sleeps and 1,080 deliberately retried workflows |
| Effect reconciliation | 43,200 distinct simulated effects, zero missing or duplicate effects and zero reported errors |
| Latency | Submission p95 16.4 ms. Creation to completion p50 51 ms, p95 889 ms, p99 1,529 ms, maximum 1,837 ms |
| PostgreSQL leader loss | A replacement synchronous primary became ready in 19.833 seconds. The former primary rejoined as a replica. Both the interrupted claim and sleep recovered. |
| API and worker death | Separate tests issue SIGKILL and verify recovery of committed steps |
| Tenant isolation | Separate databases using identical workflow names and submission keys. Cross-tenant get, claim, cancellation, cache and role checks passed. |
| Retention | Concurrent sweeps, rollback on archive failure, full event history, expiry, deduplication after expiry and viewer access tested |
| Cancellation | An in-flight local HTTP request closed. A thread blocked in a busy loop was terminated before it could issue a late request. |

## Repeat the load test

Build using `npm ci && make build`. Start two instances of `bin/relay` with the same disposable PostgreSQL database and operator credential on ports 3155 and 3156. The measured run used PostgreSQL 17 with 12 pool connections per process. The HA drill used a separate cluster.

```sh
export RELAY_TOKEN="$(openssl rand -hex 32)"
export DATABASE_URL='postgres://localhost/relay_load?sslmode=disable&pool_max_conns=12'
RELAY_ADDR=127.0.0.1:3155 bin/relay &
first=$!
RELAY_ADDR=127.0.0.1:3156 bin/relay &
second=$!
for port in 3155 3156; do
  curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "http://127.0.0.1:$port/readyz"
done
LOAD_URLS=http://127.0.0.1:3155,http://127.0.0.1:3156 LOAD_WORKERS=4 LOAD_RATE=60 LOAD_SECONDS=360 node tests/load.mjs
kill "$first" "$second"
```

For the SDK 0.2 run, both API processes also had `RELAY_MAX_INFLIGHT_SUBMISSIONS=6` and the driver used `LOAD_RATE=90 LOAD_SECONDS=120`. The run overlapped the container build, recovery drill and test suites.

The driver forks four Node workers with 12 slots each, adds a 1 KiB string to each input, and checks every workflow ID, attempt count and pair of simulated effect keys against paginated API results. The offered rate is fixed. This test does not establish a saturation limit or guarantee exactly-once delivery to external systems.

See [the failover drill](deploy/ha/README.md) for the high availability test. To exercise automatic archival, run a separate test server with `RELAY_ARCHIVE_AFTER=1s`, an operator token, a viewer token and no purge configured. Run `node tests/archive.mjs` with `RELAY_URL`, `RELAY_TOKEN`, and `RELAY_VIEWER_TOKEN` set for that server.
