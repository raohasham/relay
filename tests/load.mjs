// Use dedicated test servers and one empty test database. All names are
// unique to this run. No job distribution or result data is fabricated.
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { Relay } from "@relay/workflow";
const urls = process.env.LOAD_URLS?.split(",");
if (!urls?.length) throw Error("Set LOAD_URLS to disposable test servers");
const clients = urls.map((url) => new Relay({ url }));
const duration = Number(process.env.LOAD_SECONDS ?? 300);
const rate = Number(process.env.LOAD_RATE ?? 60);
const count = Number(process.env.LOAD_WORKERS ?? 4);
if (![duration, rate, count].every((v) => Number.isSafeInteger(v) && v > 0))
  throw Error("Expected positive integers");
const name = process.argv[2] ?? "load-" + randomUUID();
if (process.send) {
  const worker = clients[Number(process.argv[3]) % clients.length];
  const stop = new AbortController();
  process.once("message", () => stop.abort());
  worker.define(name, async (step, input) => {
    const key = await step.run("save", ({ idempotencyKey }) => {
      process.send({ key: idempotencyKey });
      return input.seq;
    });
    if (key % 10 === 0) await step.sleep("500ms");
    return step.run("send", ({ attempt, idempotencyKey }) => {
      if (key % 20 === 0 && attempt === 1) throw Error("planned retry");
      process.send({ key: idempotencyKey });
      return key;
    });
  });
  process.send({ ready: true });
  await worker.work({
    signal: stop.signal,
    concurrency: 12,
    pollMs: 40,
    onError: (err) => process.send({ error: String(err) }),
  });
  process.disconnect();
} else {
  const workers = [],
    effects = new Set(),
    errors = [],
    latencies = [],
    records = new Map();
  const quantile = (values, p) =>
    values.sort((a, b) => a - b)[Math.floor((values.length - 1) * p)];
  try {
    for (let i = 0; i < count; i++) {
      const w = fork(new URL(import.meta.url), [name, i]);
      workers.push(w);
      w.on("message", (m) => {
        if (m.error) errors.push(m.error);
        if (m.key) {
          if (effects.has(m.key)) errors.push("duplicate " + m.key);
          effects.add(m.key);
        }
      });
      await once(w, "message", { signal: AbortSignal.timeout(10000) });
    }
    const start = performance.now();
    const total = duration * rate;
    const inflight = new Set();
    for (let seq = 0; seq < total; seq++) {
      const wait = (1000 * seq) / rate - (performance.now() - start);
      if (wait > 0) await delay(wait);
      if (inflight.size >= 128) await Promise.race(inflight);
      const tic = performance.now();
      const p = clients[seq % clients.length]
        .start(name, {
          key: name + "-" + seq,
          input: { seq, data: "a".repeat(1024) },
        })
        .then(({ id }) => {
          records.set(id, seq);
          latencies.push(performance.now() - tic);
        })
        .catch((e) =>
          errors.push(
            `submission ${seq} (${e.status ?? "transport"}): ${e.message}`,
          ),
        )
        .finally(() => inflight.delete(p));
      inflight.add(p);
      if (seq > 0 && seq % (rate * 30) === 0)
        console.log(
          JSON.stringify({
            seconds: seq / rate,
            accepted: records.size,
            effects: effects.size,
            errors: errors.length,
          }),
        );
    }
    await Promise.all(inflight);
    const ingestion = (performance.now() - start) / 1000;
    const list = async (cursor = "") => {
      const r = await fetch(
        urls[0] +
          "/v1/runs?" +
          new URLSearchParams({ workflow: name, cursor, limit: 100 }),
        { headers: { Authorization: "Bearer " + process.env.RELAY_TOKEN } },
      );
      if (!r.ok) throw Error("List failed " + r.status);
      return r.json();
    };
    // Drain work accepted by the API even when other submissions failed.
    // Preserve the original error instead of masking it with an unrelated
    // "queued" assertion when inspecting the first page.
    if (errors.length)
      console.error({
        accepted: records.size,
        offered: total,
        errors: errors.slice(0, 10),
      });
    while (
      effects.size < 2 * records.size &&
      performance.now() - start < (duration + 180) * 1000
    )
      await delay(250);
    await delay(1000);
    let cursor = "",
      completed = 0,
      retried = 0;
    const elapsed = [];
    while (true) {
      const runs = await list(cursor);
      for (const run of runs) {
        assert.equal(run.status, "completed", run.id);
        assert.ok(records.has(run.id));
        const seq = records.get(run.id);
        for (const n of [0, seq % 10 === 0 ? 2 : 1])
          assert.ok(effects.has(run.id + ":" + n));
        assert.equal(run.attempt, seq % 20 === 0 ? 2 : 1);
        elapsed.push(Date.parse(run.finishedAt) - Date.parse(run.createdAt));
        if (run.attempt > 1) retried++;
        records.delete(run.id);
        completed++;
      }
      if (runs.length < 100) break;
      cursor = runs.at(-1).id;
    }
    console.log(
      JSON.stringify({
        name,
        seconds: ingestion,
        workers: count,
        servers: urls.length,
        completed,
        retried,
        effects: effects.size,
        errors: errors.length,
        p95SubmissionMs: quantile(latencies, 0.95),
        p50RunMs: quantile(elapsed, 0.5),
        p95RunMs: quantile(elapsed, 0.95),
        p99RunMs: quantile(elapsed, 0.99),
        maxRunMs: Math.max(...elapsed),
      }),
    );
    assert.deepEqual(errors, []);
    assert.equal(completed, total);
    assert.equal(effects.size, total * 2);
    assert.equal(records.size, 0);
  } finally {
    await Promise.all(
      workers
        .filter((w) => w.connected)
        .map((w) => {
          const done = once(w, "exit");
          w.send("stop");
          return done;
        }),
    );
  }
}
