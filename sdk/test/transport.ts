import test from "node:test";
import assert from "node:assert/strict";
import { Relay } from "../dist/index.js";
import { retryDelay } from "../dist/transport.js";

test("throttled producers spread out after Retry-After while lease retries remain short", () => {
  assert.equal(retryDelay(0, 1000, 0), 1000);
  assert.equal(retryDelay(0, 1000, 0.5), 1500);
  assert.equal(retryDelay(1, 1000, 0.5), 2000);
  assert.equal(retryDelay(1, 5000, 0.75), 6500);
  assert.equal(retryDelay(1, undefined, 0.5), 75);
});

test("keyed submissions respect backpressure and freeze payloads across bounded retries", async (t) => {
  const bodies: unknown[] = [];
  const throttled = () =>
    Response.json(
      { error: "busy" },
      { status: 429, headers: { "Retry-After": "0" } },
    );
  const responses = [
    throttled(),
    Response.json({}, { status: 503 }),
    Response.json({ id: "abc" }),
    throttled(),
    throttled(),
    throttled(),
    throttled(),
  ];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, opts: RequestInit) => {
      bodies.push(opts.body);
      return responses.shift();
    },
  );
  const relay = new Relay();
  const input = { order: 1 };
  const submission = relay.start("order", { key: "k", input });
  input.order = 2;
  assert.deepEqual(await submission, { id: "abc" });
  assert.equal(bodies.length, 3);
  assert.equal(new Set(bodies).size, 1);
  assert.equal(JSON.parse(String(bodies[0])).input.order, 1);
  await assert.rejects(relay.start("order"), { status: 429 });
  assert.equal(bodies.length, 4);
  await assert.rejects(relay.start("order", { key: "other" }), { status: 429 });
  assert.equal(bodies.length, 7);
});

test("invalid dates, retry limits and lossy JSON are rejected before submission", async (t) => {
  const sent: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, opts: RequestInit) => {
      sent.push(String(opts.body));
      return Response.json({ id: "abc" });
    },
  );
  const client = new Relay();
  await assert.rejects(
    client.start("later", { runAt: new Date(NaN) }),
    /runAt/,
  );
  for (const key of ["", "x".repeat(201), "\ud800", "k\0"]) {
    await assert.rejects(client.start("later", { key }), /key/);
  }
  for (const maxAttempts of [0, 101, 1.5, NaN]) {
    await assert.rejects(client.start("later", { maxAttempts }), /maxAttempts/);
    await assert.rejects(
      client.schedule("later", "* * * * *", { maxAttempts }),
      /maxAttempts/,
    );
  }
  for (const input of [
    { amount: Infinity },
    { id: undefined },
    [NaN],
    new Map(),
    new Date(),
    { id: "\0" },
    { ["\0"]: "a" },
    "\ud800",
    "x".repeat(256 * 1024),
    1n,
  ]) {
    await assert.rejects(client.start("later", { input }), /JSON/);
    await assert.rejects(
      client.schedule("later", "* * * * *", { input }),
      /JSON/,
    );
  }
  assert.equal(sent.length, 0);
  const runAt = new Date("2030-11-02T01:30:00Z");
  const input = { amount: 0, value: [false, "🚀", null] };
  await client.start("later", { runAt, input, maxAttempts: 1 });
  assert.deepEqual(JSON.parse(sent[0]!), {
    workflow: "later",
    runAt: runAt.toISOString(),
    input,
    maxAttempts: 1,
  });
});
