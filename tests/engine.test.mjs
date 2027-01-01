import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Relay, RelayError, NonRetryableError } from "@relay/workflow";

if (!process.env.RELAY_URL)
  throw Error("Set RELAY_URL to a disposable test server with RELAY_LEASE=2s");
const relay = new Relay();
async function until(id, status, timeout = 12000) {
  const end = Date.now() + timeout;
  let run;
  do {
    run = await relay.get(id);
    if (run.status === status) return run;
    await delay(50);
  } while (Date.now() < end);
  assert.fail(JSON.stringify(run));
}
function work(t, client, options = {}) {
  const stop = new AbortController();
  const failures = [];
  const pending = client.work({
    pollMs: 25,
    signal: stop.signal,
    onError: (err) => failures.push(err),
    ...options,
  });
  t.after(async () => {
    stop.abort();
    await pending;
    assert.deepEqual(failures, []);
  });
}
test(
  "actual process death fences old work and restores completed results",
  { timeout: 20000 },
  async (t) => {
    const name = "crash-" + randomUUID();
    const { id } = await relay.start(name);
    const child = fork(new URL("./crash-worker.mjs", import.meta.url), [name]);
    t.after(() => {
      if (!child.killed) child.kill("SIGKILL");
    });
    const [key] = await once(child, "message", {
      signal: AbortSignal.timeout(6000),
    });
    child.kill("SIGKILL");
    await once(child, "exit");
    let invoices = 0;
    const second = new Relay().define(name, async (step) => {
      const invoice = await step.run("invoice", () => {
        invoices++;
      });
      return step.run("email", (ctx) => ({ invoice, key: ctx.idempotencyKey }));
    });
    work(t, second);
    const result = await until(id, "completed");
    assert.equal(invoices, 0);
    assert.deepEqual(result.output, { invoice: { number: 345 }, key });
    assert.equal(result.attempt, 2);
    assert.ok(result.events.some((e) => e.message.includes("lease expired")));
  },
);

test("sleep frees the only slot, retry restores checkpoints, heartbeat protects long steps", async (t) => {
  const name = "order-" + randomUUID();
  let calls = 0;
  const a = new Relay();
  const { id } = await a.run(
    name,
    async (step, input) => {
      if (input === "other") return 55;
      const total = await step.run("charge", () => {
        calls++;
        return 35;
      });
      await step.sleep("600ms");
      return step.run("email", async ({ attempt }) => {
        if (attempt === 1) throw Error("temporary");
        await delay(2500);
        return total;
      });
    },
    { key: name },
  );
  const duplicate = await relay.start(name, { key: name });
  assert.equal(duplicate.id, id);
  await assert.rejects(
    relay.start(name, { input: "different", key: name }),
    (e) => e instanceof RelayError && e.status === 409,
  );
  work(t, a, { concurrency: 1 });
  await until(id, "sleeping");
  const other = await relay.start(name, { input: "other" });
  assert.equal((await until(other.id, "completed")).output, 55);
  const run = await until(id, "completed");
  assert.equal(calls, 1);
  assert.equal(run.attempt, 2);
  assert.equal(run.output, 35);
  assert.equal(run.steps.length, 3);
});
test("dead letter, redrive, cancellation and incompatible replay", async (t) => {
  const name = "bad-" + randomUUID();
  let healthy = false;
  const a = new Relay().define(name, async (step) => {
    await step.run("one", () => 24);
    return step.run("two", () => {
      if (!healthy) throw new NonRetryableError("bad order");
      return true;
    });
  });
  work(t, a);
  const { id } = await relay.start(name);
  assert.equal((await until(id, "dead")).attempt, 1);
  healthy = true;
  await relay.redrive(id);
  assert.equal((await until(id, "completed")).output, true);
  const delayed = await relay.start(name, {
    runAt: new Date(Date.now() + 60000),
  });
  assert.equal((await relay.get(delayed.id)).status, "scheduled");
  await relay.cancel(delayed.id);
  assert.equal((await relay.get(delayed.id)).status, "canceled");
  const changed = "changed-" + randomUUID();
  let version = 0;
  const b = new Relay().define(changed, async (step) => {
    await step.run("name-" + version, () => ++version);
    await step.sleep("50ms");
  });
  work(t, b);
  const drift = await relay.start(changed);
  assert.match((await until(drift.id, "dead")).error, /history changed/);
});

test("timeouts propagate AbortSignal, sync failures are caught, unsupported JSON fails permanently", async (t) => {
  const name = "expire-" + randomUUID();
  let stopped = false;
  const worker = new Relay().define(name, (step, input) => {
    if (input === "sync") throw Error("sync error");
    if (input === "json") return step.run("bad", () => new Map());
    return step.run("slow", async ({ signal }) => {
      try {
        await delay(3000, null, { signal });
      } finally {
        stopped = true;
      }
    });
  });
  work(t, worker, { timeoutMs: 350 });
  const a = await relay.start(name, { maxAttempts: 1 });
  assert.match((await until(a.id, "dead")).error, /timed out/);
  assert.equal(stopped, true);
  const b = await relay.start(name, { input: "sync", maxAttempts: 1 });
  assert.equal((await until(b.id, "dead")).error, "sync error");
  const c = await relay.start(name, { input: "json" });
  assert.equal((await until(c.id, "dead")).attempt, 1);
});

test("concurrent workers drain the queue without duplicate successful steps", async (t) => {
  const name = "batch-" + randomUUID();
  const calls = new Map();
  for (let i = 0; i < 4; i++) {
    const client = new Relay().define(name, async (step, input) =>
      step.run("task", () => {
        calls.set(input, (calls.get(input) ?? 0) + 1);
        return input;
      }),
    );
    work(t, client, { concurrency: 4 });
  }
  const records = await Promise.all(
    Array.from({ length: 64 }, (_, input) => relay.start(name, { input })),
  );
  await Promise.all(
    records.map(async ({ id }, n) =>
      assert.equal((await until(id, "completed")).output, n),
    ),
  );
  assert.equal(calls.size, 64);
  for (const n of calls.values()) assert.equal(n, 1);
});

test("isolated steps stop non-cooperative code on cancel and timeout", async (t) => {
  const { createServer } = await import("node:http");
  const events = [];
  const server = createServer((req, res) => {
    events.push(req.url);
    res.end("ok");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const name = "isolate-" + randomUUID();
  const client = new Relay().define(name, (step, input) =>
    step.runIsolated(
      "effect",
      new URL("./isolated-effect.mjs", import.meta.url),
      { url, block: input },
    ),
  );
  work(t, client, { timeoutMs: 1200, concurrency: 3 });
  const normal = await client.start(name, { input: false });
  assert.equal((await until(normal.id, "completed")).output, normal.id + ":0");
  const cancel = await client.start(name, { input: true, maxAttempts: 1 });
  for (let i = 0; i < 80 && events.length < 3; i++) await delay(25);
  assert.equal(events.length, 3);
  await client.cancel(cancel.id);
  const timeout = await client.start(name, { input: true, maxAttempts: 1 });
  assert.match((await until(timeout.id, "dead")).error, /timed out/);
  await delay(1100);
  assert.deepEqual(events, ["/started", "/sent", "/started", "/started"]);
  assert.equal((await client.get(cancel.id)).status, "canceled");
});

test("guarded HTTP rechecks lease, sets a stable key and aborts in-flight I/O", async (t) => {
  const { createServer } = await import("node:http");
  let closed = false;
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.headers["idempotency-key"]);
    res.on("close", () => {
      closed = true;
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const name = "http-" + randomUUID();
  const client = new Relay().define(name, (step) =>
    step.run("notify", async (ctx) => {
      await ctx.fetch("http://127.0.0.1:" + server.address().port, {
        method: "POST",
      });
    }),
  );
  work(t, client);
  const { id } = await client.start(name);
  for (let i = 0; i < 80 && !seen.length; i++) await delay(25);
  assert.deepEqual(seen, [id + ":0"]);
  await client.cancel(id);
  for (let i = 0; i < 80 && !closed; i++) await delay(25);
  assert.equal(closed, true);
  assert.equal((await client.get(id)).status, "canceled");
});

test("a conflicting child submission fails the parent with its actual cause", async (t) => {
  const name = "parent-" + randomUUID();
  const key = randomUUID();
  const child = await relay.start("child-" + name, { key, input: 1 });
  t.after(() => relay.cancel(child.id));
  const worker = new Relay().define(name, (step) =>
    step.run("submit-child", () =>
      relay.start("child-" + name, { key, input: 2 }),
    ),
  );
  work(t, worker);
  const { id } = await relay.start(name, { maxAttempts: 1 });
  const parent = await until(id, "dead");
  assert.match(parent.error, /idempotency key reused/);
  assert.equal(parent.steps[0].status, "failed");
  assert.equal(
    parent.events.some((event) => event.message.includes("lease expired")),
    false,
  );
  assert.equal((await relay.get(child.id)).input, 1);
});
