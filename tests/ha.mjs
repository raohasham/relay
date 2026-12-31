// Destructive only to the disposable, local relay-ha Compose cluster.
// Stop the actual primary, wait for election without manually promoting a
// replica, then restart the old primary and verify that it follows the new one.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { Relay } from "@relay/workflow";

if (process.env.RELAY_HA_DRILL !== "disposable")
  throw Error(
    "Requires the disposable relay-ha project and RELAY_HA_DRILL=disposable",
  );
const nodes = ["pg1", "pg2", "pg3"];
const compose = (args, input) =>
  execFileSync(
    "docker",
    ["compose", "-p", "relay-ha", "-f", "deploy/ha/compose.yaml", ...args],
    {
      input,
      encoding: "utf8",
      timeout: 25000,
      stdio: ["pipe", "pipe", "pipe"],
    },
  ).trim();
const sql = (node, query) =>
  compose(
    [
      "exec",
      "-T",
      node,
      "psql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-Atq",
    ],
    query,
  );
const probe = (node, q) => {
  try {
    return sql(node, q);
  } catch {
    return null;
  }
};
const wait = async (fn, limit = 90000) => {
  const deadline = Date.now() + limit;
  do {
    const value = await fn();
    if (value) return value;
    await delay(500);
  } while (Date.now() < deadline);
  throw Error("Deadline exceeded: " + fn.toString());
};
const isPrimary = (node) =>
  probe(node, "SELECT NOT pg_is_in_recovery()") === "t";
// During startup PostgreSQL can report a synchronous standby before
// Patroni records which replica may safely take over. Check both.
function hasSync(node) {
  const standby = probe(
    node,
    "SELECT application_name FROM pg_stat_replication WHERE state='streaming' AND sync_state='sync'",
  );
  if (!nodes.includes(standby) || standby === node) return false;
  try {
    const state = JSON.parse(
      compose([
        "exec",
        "-T",
        "etcd1",
        "/usr/local/bin/etcdctl",
        "get",
        "/service/relay/sync",
        "--print-value-only",
      ]),
    );
    return state.leader === node && state.sync_standby === standby;
  } catch {
    return false;
  }
}
const primary = await wait(() =>
  nodes.find(
    (n) =>
      isPrimary(n) &&
      hasSync(n) &&
      sql(
        n,
        "SELECT count(*) FROM pg_stat_replication WHERE state='streaming'",
      ) === "2",
  ),
);
const db = "drill_" + randomBytes(5).toString("hex"),
  password = randomBytes(24).toString("hex");
sql(
  primary,
  `CREATE ROLE ${db} LOGIN PASSWORD '${password}'; CREATE DATABASE ${db} OWNER ${db};`,
);
// A new database must be visible on every host before pgx can test
// whether it accepts writes. An asynchronous replica can still be replaying DDL.
await wait(() =>
  nodes.every(
    (n) =>
      probe(n, `SELECT count(*) FROM pg_database WHERE datname='${db}'`) ===
      "1",
  ),
);
const dsn = `postgres://${db}:${password}@127.0.0.1:56431,127.0.0.1:56432,127.0.0.1:56433/${db}?sslmode=disable&connect_timeout=1&target_session_attrs=read-write`;
const token = randomUUID(),
  url = "http://127.0.0.1:3161";
const child = spawn("bin/relay", [], {
  env: {
    PATH: process.env.PATH,
    RELAY_ADDR: "127.0.0.1:3161",
    DATABASE_URL: dsn,
    RELAY_TOKEN: token,
    RELAY_LEASE: "3s",
  },
  stdio: ["ignore", "inherit", "inherit"],
});
const client = new Relay({ token, url });
const ready = () =>
  fetch(url + "/readyz")
    .then((r) => r.ok)
    .catch(() => false);
const call = async (path, body) => {
  const r = await fetch(url + "/v1/" + path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  assert.ok(r.ok, "HTTP " + r.status);
  return r.status === 204 ? null : r.json();
};
let stopped = false,
  pending;
const controller = new AbortController();
try {
  await wait(ready, 12000);
  const { id } = await client.start("failover", { key: "once" });
  const claiming = { id: "interrupted", workflows: ["failover"] };
  const job = await call("claim", claiming);
  assert.equal(job.id, id);
  const action = { name: "invoice", position: 0, lease: job.lease };
  await call("runs/" + id + "/begin", action);
  await call("runs/" + id + "/checkpoint", { ...action, output: 1234 });
  const timer = await client.start("timer");
  const claim = await call("claim", { ...claiming, workflows: ["timer"] });
  await call("runs/" + timer.id + "/sleep", {
    name: "sleep",
    position: 0,
    lease: claim.lease,
    durationMs: 2000,
  });
  assert.ok(hasSync(primary), "No confirmed synchronous failover target");
  const started = Date.now();
  console.log("Checkpoint and sleep acknowledged on", primary);
  compose(["stop", "-t", "0", primary]);
  stopped = true;
  await wait(async () => !(await ready()), 8000);
  const elected = await wait(() =>
    nodes.find((n) => n !== primary && isPrimary(n) && hasSync(n)),
  );
  await wait(ready);
  console.log(
    "New synchronous primary",
    elected,
    "ready after",
    Date.now() - started,
    "ms",
  );
  assert.equal((await client.start("failover", { key: "once" })).id, id);
  let repeated = false;
  client.define("failover", async (step) => {
    const result = await step.run("invoice", () => {
      repeated = true;
    });
    return step.run("send", () => result);
  });
  client.define("timer", async (step) => {
    await step.sleep("2s");
    return true;
  });
  pending = client.work({ pollMs: 40, signal: controller.signal });
  await wait(
    async () =>
      (await client.get(id)).status === "completed" &&
      (await client.get(timer.id)).status === "completed",
    15000,
  );
  assert.equal((await client.get(id)).output, 1234);
  assert.equal((await client.get(id)).attempt, 2);
  assert.equal((await client.get(timer.id)).attempt, 1);
  assert.equal(repeated, false);
  console.log(
    "Lost claim recovered and persisted sleep resumed, no duplicate invoice",
  );
  compose(["start", primary]);
  stopped = false;
  await wait(
    () =>
      probe(primary, "SELECT pg_is_in_recovery()") === "t" &&
      sql(
        elected,
        "SELECT count(*) FROM pg_stat_replication WHERE state='streaming'",
      ) === "2",
  );
  console.log("Old leader rejoined as replica");
} finally {
  controller.abort();
  if (stopped) compose(["start", primary]);
  child.kill();
  if (pending) await pending;
}
