# Reliability checks

These measurements come from one four-vCPU Cloud machine. Use them as reproduction targets for this test setup. Actual throughput depends on database topology, payload size, step latency and worker capacity.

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

The driver forks four Node workers with 12 slots each, adds a 1 KiB string to each input, and checks every workflow ID, attempt count and pair of simulated effect keys against paginated API results. The offered rate is fixed. This test does not establish a saturation limit or guarantee exactly-once delivery to external systems.

See [the failover drill](deploy/ha/README.md) for the high availability test. To exercise automatic archival, run a separate test server with `RELAY_ARCHIVE_AFTER=1s`, an operator token, a viewer token and no purge configured. Run `node tests/archive.mjs` with `RELAY_URL`, `RELAY_TOKEN`, and `RELAY_VIEWER_TOKEN` set for that server.
