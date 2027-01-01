import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { NonRetryableError, Relay } from "@relay/workflow";

const [, , phase, path] = process.argv;
assert.ok(["seed", "verify"].includes(phase));
const before = phase === "seed";
const operator = new Relay();
const viewer = new Relay({ token: process.env.RELAY_VIEWER_TOKEN });
const producer = new Relay({ token: process.env.RELAY_PRODUCER_TOKEN });
const worker = new Relay({ token: process.env.RELAY_WORKER_TOKEN });
const opts = { key: "stable-order", input: { order: 25 }, maxAttempts: 1 };
async function until(id, check) {
  const end = Date.now() + 20000;
  do {
    const run = await viewer.get(id);
    if (check(run)) return run;
    await delay(100);
  } while (Date.now() < end);
  throw Error("Timed out waiting for run " + id);
}
let charged = 0;
worker
  .define("order", async (step, input) => {
    const result = await step.run("charge", () => {
      charged++;
      assert.ok(before, "a committed operation ran again");
      return { order: input.order, paid: true };
    });
    await step.sleep("5s");
    return step.run("notify", () => result);
  })
  .define("delivery", async (step) =>
    step.run("deliver", () => {
      if (before) throw new NonRetryableError("provider down");
      return "delivered";
    }),
  );
const stop = new AbortController();
const errors = [];
const running = worker.work({
  signal: stop.signal,
  pollMs: 50,
  onError: (e) => errors.push(e),
});
try {
  await assert.rejects(viewer.start("order"), (e) => e.status === 403);
  if (before) {
    const archive = await producer.start("archive", { key: "archive" });
    await operator.cancel(archive.id);
    await until(archive.id, (r) => r.archivedAt);
    const dead = await producer.start("delivery");
    await until(dead.id, (r) => r.status === "dead");
    const schedule = await operator.schedule("later", "0 0 1 1 *");
    const order = await producer.start("order", opts);
    await until(order.id, (r) => r.status === "sleeping");
    assert.equal(charged, 1);
    await writeFile(path, JSON.stringify({ order, archive, dead, schedule }));
    console.log(
      "Saved an archive, dead letter, schedule and sleeping order over HTTPS",
    );
  } else {
    const { order, archive, dead, schedule } = JSON.parse(
      await readFile(path, "utf8"),
    );
    assert.deepEqual(await producer.start("order", opts), order);
    assert.deepEqual(
      await producer.start("archive", { key: "archive" }),
      archive,
    );
    assert.ok((await viewer.get(archive.id)).archivedAt);
    await operator.redrive(dead.id);
    assert.equal(
      (await until(dead.id, (r) => r.status === "completed")).output,
      "delivered",
    );
    const done = await until(order.id, (r) => r.status === "completed");
    assert.deepEqual(done.output, { order: 25, paid: true });
    assert.equal(done.attempt, 1);
    assert.equal(charged, 0);
    assert.equal(
      done.events.filter(
        (e) => e.kind === "checkpoint" && e.message === "charge",
      ).length,
      1,
    );
    const removed = await fetch(
      process.env.RELAY_URL + "/v1/schedules/" + schedule.id,
      {
        method: "DELETE",
        headers: { authorization: "Bearer " + process.env.RELAY_TOKEN },
      },
    );
    assert.equal(removed.status, 204);
    console.log(
      "Verified TLS, restricted roles, archive, submission keys, redrive, schedule and checkpoint recovery",
    );
  }
} finally {
  stop.abort();
  await running;
  assert.deepEqual(errors, []);
}
