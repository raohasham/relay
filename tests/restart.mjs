// Owns the API process. Use only with a disposable test database.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Relay } from "@relay/workflow";

if (!process.env.TEST_DATABASE_URL) throw Error("Set TEST_DATABASE_URL");
const port = process.env.TEST_PORT ?? "3141";
const url = "http://127.0.0.1:" + port;
const token = randomUUID(),
  workerToken = randomUUID();
const api = new Relay({ url, token });
const name = "restart-" + randomUUID();

async function server() {
  const p = spawn("bin/relay", [], {
    stdio: "inherit",
    env: {
      ...process.env,
      RELAY_ADDR: "127.0.0.1:" + port,
      RELAY_TOKEN: token,
      RELAY_WORKER_TOKEN: workerToken,
      RELAY_DEV: "false",
      RELAY_LEASE: "2s",
      DATABASE_URL: process.env.TEST_DATABASE_URL,
    },
  });
  for (let i = 0; i < 100; i++) {
    if (p.exitCode !== null) throw Error("Relay exited");
    if (
      await fetch(url + "/readyz")
        .then((r) => r.ok)
        .catch(() => false)
    )
      return p;
    await delay(100);
  }
  p.kill();
  throw Error("Relay did not become ready");
}
async function until(id, status) {
  for (let i = 0; i < 120; i++) {
    const run = await api.get(id);
    if (run.status === status) return run;
    await delay(50);
  }
  throw Error("Timed out waiting for " + status);
}

let child = await server();
let count = 0;
const worker = new Relay({ url, token: workerToken }).define(
  name,
  async (step) => {
    const value = await step.run("saved", () => ++count);
    await step.sleep("1500ms");
    return step.run("after", () => value + 1);
  },
);
const stop = new AbortController();
const active = worker.work({
  signal: stop.signal,
  pollMs: 50,
  onError: (e) => {
    if (!(e instanceof TypeError)) console.error(e);
  },
});
try {
  const { id } = await api.start(name);
  await until(id, "sleeping");
  child.kill("SIGKILL");
  await once(child, "exit");
  child = await server();
  const run = await until(id, "completed");
  assert.equal(count, 1);
  assert.equal(run.attempt, 1);
  assert.equal(run.output, 2);
  assert.deepEqual(
    run.steps.map((s) => s.name),
    ["saved", "sleep", "after"],
  );
  assert.equal((await fetch(url + "/metrics")).status, 401);
  const metrics = await fetch(url + "/metrics", {
    headers: { Authorization: "Bearer " + token },
  });
  const text = await metrics.text();
  assert.match(text, /relay_online_workers \d+/);
  assert.match(text, /relay_unconfirmed_claims 0\n/);
  await assert.rejects(worker.cancel(id), (e) => e.status === 403);
  console.log("API process restart, metrics and worker authorization passed");
} finally {
  stop.abort();
  await active;
  child.kill();
}
