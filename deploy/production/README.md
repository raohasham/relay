# Deploy Relay over HTTPS

This Compose profile runs a TLS proxy and a non-root API on one host. Only Caddy publishes ports. The example uses a separately managed PostgreSQL 17 primary, a dedicated database per workspace and separate logins for migrations and runtime. Run your own worker processes on trusted hosts. One Compose host remains a failure domain. For host-level redundancy, run API replicas across failure domains behind your load balancer, with a managed HA database and independent worker replicas.

## Prepare the release

1. Point a dedicated DNS name at the host. Allow inbound TCP 80 and 443 for Caddy's automatic HTTPS and redirects. Restrict PostgreSQL access to the API and migration hosts. Keep the private Compose network and Docker daemon accessible only to trusted administrators.
2. Use Docker Compose 2.30+ and PostgreSQL client tools. From this directory set `RELAY_DOMAIN` to the bare hostname. Choose a unique image tag for each release. The Caddyfile contains no secrets and must be readable inside the container.
3. Provision a fresh database owned by a dedicated migration login. Create a new login for the API without superuser, database or role creation privileges, membership in the owner role, or schema creation rights. Restrict connections to the intended database and check inherited and PUBLIC grants. Use the default `public` schema in that dedicated database. For multiple tenants, repeat for each database using different logins.
4. Configure encrypted backups and continuous WAL archiving or equivalent managed point-in-time recovery. Record the acceptable amount of data loss and recovery time. Verify restoration before admitting production traffic.

```sh
export RELAY_DOMAIN=relay.example.com
export RELAY_IMAGE="relay-production:$(git rev-parse --short HEAD)"
chmod 0644 Caddyfile
```

Supply two private files via your secret manager. Set `RELAY_MIGRATE_ENV` and `RELAY_RUNTIME_ENV` to absolute paths outside the build context or use the ignored defaults below. Limit their permissions to the release user. The migration service receives only the first file. The API receives only the second. Avoid recording resolved Compose configuration or environment dumps in logs.

**.env.migrate**

```dotenv
DATABASE_URL=postgres://relay_owner:URL_ENCODED_PASSWORD@db.example.com/relay?sslmode=verify-full
```

**.env.runtime**

```dotenv
DATABASE_URL=postgres://relay_runtime:URL_ENCODED_PASSWORD@db.example.com/relay?sslmode=verify-full&pool_max_conns=16
RELAY_TOKEN=REPLACE_OPERATOR
RELAY_WORKER_TOKEN=REPLACE_WORKER
RELAY_PRODUCER_TOKEN=REPLACE_PRODUCER
RELAY_VIEWER_TOKEN=REPLACE_VIEWER
RELAY_MAX_INFLIGHT_SUBMISSIONS=8
RELAY_LEASE=30s
```

Replace each token with an independent random secret such as the output of `openssl rand -hex 32`. For private database CAs, mount the CA certificate read-only in both services and pass its container path as the `sslrootcert` connection parameter. Use an admin-configured libpq service entry named `relay_owner` with the same database and certificate verification for the psql commands below. Keep passwords in a protected passfile. For multi-tenant deployments mount the [tenant configuration](../tenants.example.json) in both containers and supply the corresponding environment references in each file.

## Roll out

Back up existing data before upgrading. Stop pre-003 writers before migrating a legacy installation. The migration command takes the PostgreSQL advisory lock, applies missing files and exits without listening or requiring an API credential. The runtime has automatic migrations disabled. Every new database connection checks the workspace binding and required migration names. Apply the grants script for each database as its owner after every release.

```sh
docker compose build api
docker compose --profile release run --rm migrate
psql -X 'service=relay_owner' -v runtime_role=relay_runtime -f grants.sql
docker compose up -d --no-build --wait api edge
curl -fsS --retry 10 --retry-all-errors --retry-delay 3 "https://$RELAY_DOMAIN/readyz"
```

Withdraw the migration credential from the host when done. Keep Caddy's certificate storage private and persistent across restarts. Its internal readiness probe checks proxy connectivity to Relay. Independently monitor the external HTTPS endpoint for certificate and DNS failures. Use a viewer token for metrics. See [operations](../../OPERATIONS.md) for alerting and capacity planning.

Deploy SDK 0.2 workers after **all** API replicas support migration 005. Confirm your proxies forward the `Relay-Claim-Mode` and `Idempotency-Key` headers. Use a separate worker token as the worker process's `RELAY_TOKEN`. Submit one low-risk canary with an application idempotency key, confirm its result and history, then increase traffic. On a rollout failure stop new admissions, drain workers, allow unconfirmed reservations to expire under the new reaper, restore the previous compatible API and worker images and retain the additive schema. Do not reverse migrations on a database accepting writes.

## Recover a database

Use managed point-in-time recovery for the production recovery point. For a logical snapshot drill, use separate libpq service entries for the source and a **new empty database** owned by the recovery login. Store the dump on encrypted storage. Do not restore over the live primary.

```sh
umask 077
pg_dump --dbname='service=relay_owner' --format=custom --no-privileges --file=relay.dump
pg_restore --dbname='service=relay_recovery' --single-transaction --no-owner --no-privileges relay.dump
psql -X 'service=relay_recovery' -v runtime_role=relay_runtime -f grants.sql
```

Fence the previous writer before cutover. Keep producers and workers offline. Check the workspace name, migrations, run counts by status, recent event history, schedules and sample submission keys. Reconcile side effects accepted after the recovery point with their providers. A restored lease can expire and an overdue schedule can enqueue work as soon as Relay starts. Ensure deduplication records cover the entire replay window. Point the API at the restored database, check readiness, start a canary worker, then re-enable traffic in stages. Measure the actual loss window and elapsed recovery time.

## Repeat the isolated drill

From the repository root, run `npm ci && npm run build -w sdk && bash tests/recovery.sh`. This creates a temporary Compose project with random credentials, a disposable PostgreSQL server and loopback HTTPS on an ephemeral port. Only this test uses an unencrypted database network. It trusts the test CA explicitly, verifies denied runtime operations, snapshots live state, restores to a fresh database, disables the source database and tests replay and redrive. Cleanup removes the test project's containers, volumes and temporary credentials. Public certificate issuance, a regional outage and managed point-in-time recovery require separate staging tests.
