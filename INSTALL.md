# Install Relay 0.2.0-beta.1

This is a self-hosted beta for Linux x86-64, PostgreSQL 17 and Node.js 22.14 or later. The server includes a dashboard. You supply PostgreSQL and run your workflow code in trusted Node processes. The [MIT license](LICENSE) applies to Relay. Bundled dependencies retain their licenses in the server archive.

## Verify the files

Keep the three archives and `SHA256SUMS` together. Check the manifest against a trusted copy. Checksums detect corruption and do not authenticate a publisher.

```sh
sha256sum -c SHA256SUMS
tar -xzf relay-0.2.0-beta.1-linux-amd64.tar.gz
cd relay
bin/relay version
cat REVISION
```

Use separate directories for the server archive and source zip. Both extract to `relay/`. The source zip includes the full deployment configuration, tests and SDK source.

## Run a private smoke test

Start with an empty disposable PostgreSQL database. Set `DATABASE_URL` to its owner's connection string in your shell. Use a private environment for credentials. The following commands start a loopback-only API with a temporary operator token. Run from the extracted server directory so the API finds `web/dist`.

```sh
export RELAY_TOKEN="$(openssl rand -hex 32)"
export RELAY_URL=http://127.0.0.1:3000
bin/relay migrate
RELAY_AUTO_MIGRATE=false bin/relay &
server=$!
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$RELAY_URL/readyz"
```

In the same shell, install the SDK tarball into a **new** directory. This test uses the operator token for both submission and execution. It makes no external calls.

```sh
mkdir consumer && cd consumer
npm init -y
npm install --offline ../../relay-workflow-0.2.0-beta.1.tgz
node --input-type=module <<'JS'
import { Relay } from "@relay/workflow"
const relay = new Relay()
const stop = new AbortController()
const { id } = await relay.run("welcome", async step => {
  const value = await step.run("invoice", () => 42)
  await step.sleep("1s")
  return step.run("followup", () => value)
}, { key: crypto.randomUUID() })
const worker = relay.work({ signal: stop.signal })
try {
  const end = Date.now() + 15000
  let run
  do {
    await new Promise(resolve => setTimeout(resolve, 250))
    run = await relay.get(id)
  } while (!["completed", "dead"].includes(run.status) && Date.now() < end)
  if (run.status !== "completed" || run.output !== 42) throw Error(run.error || run.status)
  console.log(run.id, run.status, run.output)
} finally {
  stop.abort()
  await worker
}
JS
kill "$server"
```

## Before production traffic

- Use the [HTTPS deployment guide](https://github.com/raohasham/relay/tree/main/deploy/production) in the source distribution. Configure a restricted runtime database login, separate producer, worker, viewer and operator secrets, and TLS with certificate verification. Keep migration credentials off the running API.
- Back up the database. Apply migrations through 005 and refresh the runtime grants. Upgrade every API replica before starting 0.2 workers. Keep workflow definitions compatible with stored history. See [operations](OPERATIONS.md) for headers, lease behavior, rollout, metrics and rollback.
- Exercise restore and primary loss with your own topology and data sizes. Measure queue lag and throughput against your service objectives. Confirm how external systems deduplicate each step's idempotency key. Delivery is at least once.
- Use the [SDK guide](sdk/README.md) for separate producers and workers. The package is distributed as a tarball. It has no third-party runtime dependencies.

## Build from a Git checkout

On Linux with Git, Go 1.26, Node 24, npm, GNU tar, gzip, unzip, curl and OpenSSL installed, run the following commands from the repository root. Use a disposable database for `TEST_DATABASE_URL`. The release build takes its source from committed `HEAD`, ignores uncommitted files and requires an empty output directory.

```sh
npm ci
make check
bash scripts/release.sh dist/release
bash tests/release.sh dist/release
```

The release check verifies hashes, installs the packed SDK in a fresh project offline, type-checks an independent consumer, migrates the database and starts the archived binary with automatic migrations disabled. It downloads every dashboard asset, then runs a keyed workflow with sleep and an isolated step.
