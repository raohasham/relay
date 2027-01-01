# Operating Relay

## Deployment boundary

Relay supports multiple workspaces per API deployment. Each workspace has its own PostgreSQL database, connection pool, worker registry and dashboard cache. Run one or more stateless API replicas on the same PostgreSQL primary, then run independent Node workers. All replicas may run the scheduler and lease reaper. They lock batches of up to 100 rows per tick and skip work another replica has locked. Workers poll by registered workflow name. No sticky sessions are required.

The root Compose file is a loopback deployment with a single PostgreSQL server. The [production profile](deploy/production/README.md) provides HTTPS and separate migration credentials. For public or critical workloads, enforce request and connection limits, use a restricted network, manage secrets outside the repository and put PostgreSQL on a backed-up, monitored HA service. Use encrypted database connections with certificate verification. Scope the service account to Relay's database and schema. Workers can claim any workflow in their own tenant. Use separate tenants for mutually untrusted workers.

| Setting | Meaning |
| --- | --- |
| `DATABASE_URL` | Required pgx connection URL. Use `pool_max_conns` to budget database connections across replicas. |
| `RELAY_AUTO_MIGRATE` | Defaults to `true`. Set to `false` on API replicas that use the restricted runtime role. |
| `RELAY_MAX_INFLIGHT_SUBMISSIONS` | Concurrent run submissions per workspace per API replica. Range 1–4096, default 128. |
| `RELAY_TOKEN` | Operator bearer secret. Required outside development. Use a randomly generated value of at least 32 bytes. |
| `RELAY_WORKER_TOKEN` | Optional distinct worker bearer secret of at least 32 bytes. Pass its value as `RELAY_TOKEN` to worker processes. Compose requires both secrets. |
| `RELAY_ADDR` | Defaults to `127.0.0.1:3000` on the host. The container binds to all interfaces on its private network. |
| `RELAY_PORT` | Host loopback port published by Compose, default 3000. |
| `RELAY_LEASE` | Default 30s. Range 2s through 5m. Configure identically across replicas. The SDK renews every third of the lease period. |
| `RELAY_WEB_DIR` | Compiled static files, default `web/dist`. Serve only the built dashboard from this directory. |
| `RELAY_DEV` | Set to `true` only for isolated local development. Incompatible with configured tokens. |

By default the API runs ordered SQL migrations at startup under a transaction-scoped advisory lock. For a separate release step run `bin/relay migrate` with the database owner's connection and no bearer secrets, then [grant runtime privileges](deploy/production/grants.sql). With `RELAY_AUTO_MIGRATE=false`, missing migrations prevent startup. Reconnecting after a failover also verifies the workspace and required migrations. Migration 004 adds one nullable digest per step. Migration 005 adds claim confirmation and treats existing leases as confirmed. Apply both and replace every API replica before deploying SDK 0.2 workers. Use backward-compatible schema migrations during rolling deployments. Keep old workflow handlers available until their queues, running steps, sleeping runs and potential redrives have drained.

## Overload behavior

The admission limit applies to authenticated `POST /v1/runs` requests before reading their bodies. A full workspace returns HTTP 429 with `Retry-After: 1`. The other endpoints use separate request paths. All operations in the same tenant share a PostgreSQL connection pool. Start with a submission limit below the pool size to leave room for worker traffic, inspect queue age and tune using real workloads. This controls in-flight submissions only. Set rate and connection limits at your ingress and budget storage for pending jobs separately.

For example, use eight concurrent submissions for a pool of 16 connections per tenant per replica. SDK 0.2 respects short throttling delays on keyed submissions. Callers should use the same request and key after a timeout and apply bounded backoff if automatic retries are exhausted.

## Workspaces and access

For a single tenant, add optional `RELAY_VIEWER_TOKEN` and `RELAY_PRODUCER_TOKEN` alongside the operator and worker tokens. For multiple tenants, set `RELAY_TENANTS_FILE` to a private JSON file based on [the example](deploy/tenants.example.json). It references environment variable names for the database URLs and credentials. Assign separate database roles restricted to the intended databases. Each credential must be unique across the deployment. The tenant file supplies all workspaces in this mode and development mode is rejected.

| Role | Allowed operations |
| --- | --- |
| operator | All operations inside one workspace |
| viewer | Dashboard, read-only history, schedules, workers, archive and metrics |
| producer | Submit a run only |
| worker | Register, claim, check leases and update leased jobs |

The bearer token selects the tenant. Workspace names are bound at migration time and verified on reconnect. Existing populated databases upgrade to the name `default`. Stop older API instances before migration 003 because the new submission key table must become the only writer for deduplication. Back up first. Rotate credentials by restarting with the updated configuration. Each tenant has its own background tasks. Budget the sum of pool sizes across all tenants and replicas.

## Retention

For a single tenant, set `RELAY_ARCHIVE_AFTER=720h` to archive completed and canceled runs after 30 days. Leave it unset to preserve the live history. `RELAY_PURGE_AFTER` optionally expires archived payloads and event history after an additional duration measured from archival. Configure these per tenant as `archiveAfter` and `purgeAfter` in the tenant file. Both accept Go duration strings of at least one second. Purging requires explicit configuration and is irreversible.

Each sweep locks up to 50 eligible rows and moves the snapshot and complete event history into PostgreSQL archive storage in the same transaction. It can expire up to 100 archives per sweep. Active jobs and dead letters are excluded. The dashboard statistics cover live rows. Lookup by ID continues to work until expiry. The request key digest, request hash and run ID survive expiry for deduplication. Retrying an expired submission with the same key returns its original ID, whose details now return 404. Archives share the database and require separate backups.

## HTTP interface

Send `Authorization: Bearer <token>` and `Content-Type: application/json` for POSTs. Mutations without arguments take `{}`. Times use RFC 3339. A successful response has status 200 with JSON or 204 without a body. The API uses 400 for invalid arguments, 413 for envelopes over 512 KiB, 415 for unsupported media types, 401 for invalid credentials, 403 for denied permissions, 404 for absent runs or schedules and 409 for lease, sequence or state conflicts. JSON errors include an `error` field.

| Method and path | Purpose |
| --- | --- |
| `POST /v1/runs` | Submit `{workflow,input?,key?,maxAttempts?,runAt?}`. Returns `{id}`. |
| `GET /v1/runs` | Newest first. Optional `status`, `workflow`, `q`, `hours`, `limit` (1–100) and `cursor` (last ID on the previous page). Use `status=dead` for the dead-letter queue. |
| `GET /v1/runs/{id}` | Consistent snapshot of the run, ordered steps and 200 latest events or full archived history. |
| `POST /v1/runs/{id}/cancel` | Stop a nonterminal run and revoke its lease. |
| `POST /v1/runs/{id}/redrive` | Requeue a dead run with its previous completed steps. |
| `GET /v1/archive` | Up to 50 archived runs, newest first. Pass the last ID as `cursor` for the next page. |
| `GET /v1/stats?hours=24` | Counts and duration totals over 72 buckets for the selected 1–720 hour range. Cached for four seconds. |
| `GET /v1/workflows` | Workflows seen in the last 24 hours or on live workers. |
| `GET /v1/workers` | Workers registered within 30 seconds, with capacity and running counts. |
| `POST /v1/schedules` | Create `{workflow,expression,input?,maxAttempts?}` using a five-field UTC cron expression. |
| `GET /v1/schedules` | Next 500 recurring schedules ordered by due time. |
| `DELETE /v1/schedules/{id}` | Remove a recurring schedule. Already-created runs remain. |

The SDK worker endpoints are `POST /v1/workers` for registration, `POST /v1/claim` for one claim or an empty poll, `POST /v1/leases` for batched ownership checks, and `POST /v1/runs/{id}/{action}` for heartbeat, begin, checkpoint, sleep, complete and fail. Each worker transition requires the current unexpired lease. No database transaction stays open during user code or a sleep.

SDK 0.2 workers send `Relay-Claim-Mode: confirm`. Forward this header through proxies. A claim with `confirmationRequired: true` reserves a lease. The worker sends a heartbeat with that lease and waits for success before entering the handler. If the reservation expires first, the reaper appends an `unconfirmed` event and requeues the job without spending a workflow attempt. A sustained increase in the `relay_unconfirmed_claims` gauge or repeated unconfirmed events can indicate a broken worker or transport. Once a confirmation commits, a worker failure can spend an attempt even if all confirmation replies are lost. Legacy polls without the header retain immediate ownership. Before rolling the API back, stop new workers and let pending reservations expire under the new reaper.

For `begin` and `checkpoint`, SDK 0.2 supplies a unique `Idempotency-Key` header per operation. Use the same header (up to 200 bytes), payload, position and lease for retransmission. A repeated begin is accepted only while the same step is running. A repeated checkpoint is accepted only at the most recently completed position. A superseded or expired lease always loses write access. A successful sleep, completion or failure releases ownership, so a retransmission can return 409 without repeating the transition.

Names use 1–128 ASCII letters, digits, dots, underscores, hyphens or colons, beginning with a letter or digit. Each worker supports up to 128 names and 256 concurrent handlers. Runs default to five total attempts and allow 1–100. Request keys are at most 200 bytes. Limit JSON request bodies to 512 KiB, each input or output to 256 KiB, and each run to 512 steps and 4 MiB of cumulative checkpoint output. For larger documents, store an immutable reference in the workflow. Errors are limited to 4 KiB.

## Monitoring and recovery

- Use `GET /healthz` for liveness and `GET /readyz` for a bounded writability check across configured workspaces. Both are public. The server emits structured JSON logs.
- Scrape `GET /metrics` with a viewer bearer token. Monitor `relay_dead_runs` for unresolved failures. Alert on a sustained increase in `relay_rejected_submissions_total` and compare `relay_inflight_submissions` with `relay_submission_limit` and pool usage with `relay_pool_max_connections`. The rejection counter resets on restart. Alert on sustained `relay_oldest_ready_seconds`, a growing `relay_ready_runs`, missing `relay_online_workers`, `relay_expired_leases` or `relay_overdue_schedules`. Check `relay_running_runs` and `relay_pool_acquired_connections` when tuning concurrency. Sum process-local pool usage across replicas. Database-derived gauges describe the same shared queue on every replica.
- The dashboard groups by creation time and current status. Recovered runs completed after a retry in their current attempt budget. Other includes active, waiting and canceled runs. Success rate uses completed and dead runs. Duration includes sleeps and retries.
- On worker failure, check live registrations and expired leases. The recovery loop runs every second. If a run is waiting with no owner, check for an exact name match, worker token access, capacity, the next available timestamp and database connectivity. Scale workers gradually and measure queue age, database latency and external service limits.
- On dead letters, inspect the failing step and events. Verify the external provider's idempotency records before redriving. Preserve the workflow version and use the existing run ID. To change input, submit a new run and account for a new idempotency key.
- On PostgreSQL failure, restore the primary first. Workers retry transport failures with backoff. Expired claims recover when the API can write again. After a point-in-time restore, reconcile downstream effects against restored checkpoints before restarting workers.
- Configure encrypted backups, restore drills and a retention policy. Relay keeps run history and request keys indefinitely by default. Inputs, outputs, event messages and worker error text are visible to operators. Keep credentials and sensitive fields out of them. Test configured archival and expiry on a disposable database first.
- Before production rollout, load-test representative payloads, retry rates, workflow lengths and database topology. Verify database failover, safe shutdown, worker rollout and downstream idempotency with your own integrations.
