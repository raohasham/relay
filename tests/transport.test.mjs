import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Relay } from "@relay/workflow";

if (!process.env.RELAY_URL)
  throw Error("Set RELAY_URL to a disposable test server");

// Drop the downstream socket only after the real API has committed and
// returned success. The caller cannot distinguish this from a failed write.
async function disconnect(t, operations, holdReply = false) {
  const pending = new Set(operations);
  const attempts = [];
  const proxy = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const headers = new Headers({ "Content-Type": "application/json" });
      for (const key of [
        "authorization",
        "idempotency-key",
        "relay-claim-mode",
      ]) {
        if (req.headers[key]) headers.set(key, req.headers[key]);
      }
      const reply = await fetch(process.env.RELAY_URL + req.url, {
        method: req.method,
        headers,
        body: body.length ? body : undefined,
      });
      const data = Buffer.from(await reply.arrayBuffer());
      const op = req.url.split("/").at(-1);
      if (operations.includes(op))
        attempts.push({ op, status: reply.status, data: data.toString() });
      if (reply.ok && pending.delete(op)) {
        // Holding the socket open lets the lease monitor cancel the send
        // before a network error can trigger a retry.
        if (!holdReply) res.destroy();
        return;
      }
      res.writeHead(reply.status).end(data);
    } catch (err) {
      res.destroy(err);
    }
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());
  return {
    worker: new Relay({ url: "http://127.0.0.1:" + proxy.address().port }),
    pending,
    attempts,
  };
}

const relay = new Relay();
for (const [op, holdReply] of [
  ["checkpoint", false],
  ["begin", false],
  ["sleep", false],
  ["complete", false],
  ["sleep", true],
  ["complete", true],
]) {
  test(
    (holdReply ? "held " : "lost ") + op + " reply on the last allowed attempt",
    { timeout: 10000 },
    async (t) => {
      const { worker, pending, attempts } = await disconnect(
        t,
        [op],
        holdReply,
      );
      const name = "lost-" + randomUUID();
      let calls = 0;
      worker.define(name, async (step) => {
        const value = await step.run("charge", () => ++calls);
        if (op === "sleep") await step.sleep("300ms");
        return value;
      });
      const { id } = await relay.start(name, { maxAttempts: 1 });
      const stop = new AbortController();
      const errors = [];
      const running = worker.work({
        signal: stop.signal,
        pollMs: 25,
        concurrency: 1,
        onError: (err) => errors.push(err),
      });
      try {
        let run;
        do {
          await delay(25);
          run = await relay.get(id);
        } while (
          !["completed", "dead"].includes(run.status) &&
          !t.signal.aborted
        );
        assert.equal(run.status, "completed", run.error);
        assert.equal(run.output, 1);
        assert.equal(run.attempt, 1);
        assert.equal(calls, 1);
        for (const kind of ["started", "checkpoint", "completed"]) {
          assert.equal(run.events.filter((e) => e.kind === kind).length, 1);
        }
      } finally {
        stop.abort();
        await running;
      }
      assert.deepEqual(errors, []);
      assert.equal(pending.size, 0);
      const statuses = attempts.map(({ status }) => status);
      if (holdReply) {
        assert.deepEqual(statuses, [204]);
      } else if (op === "begin" || op === "checkpoint") {
        // The lease stays live. The same write must be acknowledged twice.
        assert.deepEqual(statuses, [204, 204]);
      } else {
        // Sleep and complete release the lease. The monitor can cancel the
        // retry first, or the API can reject it under the old lease.
        assert.deepEqual(statuses, statuses.length === 1 ? [204] : [204, 409]);
      }
    },
  );
}

test("a keyed submission survives a lost response and an unkeyed write is never retried", async (t) => {
  const name = "submit-" + randomUUID();
  const { worker, attempts } = await disconnect(t, ["runs"]);
  const result = await worker.start(name, { key: name });
  assert.equal(attempts.length, 2);
  for (const reply of attempts)
    assert.deepEqual(JSON.parse(reply.data), result);
  await relay.cancel(result.id);
  const single = await disconnect(t, ["runs"]);
  await assert.rejects(single.worker.start(name));
  assert.equal(single.attempts.length, 1);
  await relay.cancel(JSON.parse(single.attempts[0].data).id);
});

test("swallowed falsy failures cannot silently skip a step", async (t) => {
  const name = "handler-" + randomUUID();
  const worker = new Relay().define(name, async (step, input) => {
    try {
      await step.run("invalid", () => {
        throw input;
      });
    } catch {}
    return "unreachable";
  });
  const stop = new AbortController();
  const running = worker.work({ signal: stop.signal, pollMs: 25 });
  try {
    for (const input of [false, 0]) {
      const { id } = await relay.start(name, { input, maxAttempts: 1 });
      let run;
      const deadline = Date.now() + 6000;
      do {
        await delay(25);
        run = await relay.get(id);
      } while (run.status !== "dead" && Date.now() < deadline);
      assert.equal(run.status, "dead");
      assert.equal(run.error, String(input));
    }
  } finally {
    stop.abort();
    await running;
  }
});

test(
  "a lost claim and a lost confirmation do not spend the last attempt",
  { timeout: 15000 },
  async (t) => {
    const { worker, attempts, pending } = await disconnect(t, [
      "claim",
      "heartbeat",
    ]);
    const name = "dispatch-" + randomUUID();
    let calls = 0;
    worker.define(name, async (step) => step.run("charge", () => ++calls));
    const { id } = await relay.start(name, { maxAttempts: 1 });
    const stop = new AbortController();
    const errors = [];
    const running = worker.work({
      signal: stop.signal,
      pollMs: 25,
      concurrency: 1,
      onError: (err) => errors.push(err),
    });
    try {
      let run;
      do {
        await delay(25);
        run = await relay.get(id);
      } while (
        !["dead", "completed"].includes(run.status) &&
        !t.signal.aborted
      );
      assert.equal(run.status, "completed", run.error);
      assert.equal(run.attempt, 1);
      assert.equal(calls, 1);
      assert.equal(
        run.events.filter((e) => e.kind === "unconfirmed").length,
        1,
      );
      const claims = attempts.filter(
        (a) => a.op === "claim" && a.status === 200,
      );
      assert.equal(claims.length, 2);
      assert.notEqual(
        JSON.parse(claims[0].data).lease,
        JSON.parse(claims[1].data).lease,
      );
      assert.equal(pending.size, 0);
      assert.equal(errors.length, 1); // The failed poll is surfaced to the operator.
    } finally {
      stop.abort();
      await running;
    }
  },
);
