# Local failover drill

Run these commands from the repository root with Docker Compose v2, Node 22.14+, npm, OpenSSL and Go 1.26. Use an isolated machine with ports 56431–56433 and 3161 free. This project starts three PostgreSQL 17 nodes managed by Patroni and three etcd voters. Only database ports are published on host loopback. Keep control traffic on a trusted private network. This lab uses plaintext transport and a single Docker host.

**The drill immediately stops the elected primary.** Only run it on this disposable Compose project. The script generates a unique database with a dedicated non-superuser login. The database remains until you remove the lab volumes.

```sh
npm ci
make build
docker build -t relay-patroni:17 deploy/ha
umask 077
test -e .env.ha || for key in PATRONI_SUPERUSER_PASSWORD PATRONI_REPLICATION_PASSWORD PATRONI_RESTAPI_PASSWORD; do
  printf '%s=%s\n' "$key" "$(openssl rand -hex 32)"
done > .env.ha
set -a
. ./.env.ha
set +a
docker compose -p relay-ha -f deploy/ha/compose.yaml up -d
RELAY_HA_DRILL=disposable node tests/ha.mjs
docker compose -p relay-ha -f deploy/ha/compose.yaml down
```

The drill checks that the streaming synchronous standby reported by PostgreSQL matches Patroni’s eligible standby in etcd both before fault injection and after election. PostgreSQL can start synchronous replication before Patroni publishes that record. If the primary dies in this interval, automatic promotion may be blocked until a safe candidate is available. Monitor this state separately from Relay's HTTP readiness check.

The test waits for streaming replication, writes a step checkpoint and a durable sleep, then stops the primary with a zero-second grace period. It requires readiness to drop, automatic election of a new writable primary with a synchronous standby, successful deduplication, recovery of both runs and the former primary rejoining as a replica. The Relay API stays up throughout.

For deployment, use one hostname per node in the connection string, for example `postgres://relay@db1:5432,db2:5432,db3:5432/relay?sslmode=verify-full&connect_timeout=3&target_session_attrs=read-write`. Supply credentials and trust roots through your secret manager. Relay validates writability and workspace identity on connection. A client retry after an uncertain write must reuse its submission key.

Strict synchronous replication trades write availability for durability. Without a qualifying standby, commits can block. For a real cluster, distribute voters and replicas across independent failure domains, secure etcd and Patroni with TLS and network policies, configure fencing, monitor lag and quorum, and test restores from off-host backups. A host outage can take down every container in this lab.
