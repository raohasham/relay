import { execute } from "../dist/execution.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  Relay,
  RelayError,
  NonRetryableError,
  durationMs,
} from "../dist/index.js";

test("durations are bounded and unambiguous", () => {
  for (const [input, ms] of [
    ["24h", 86400000],
    ["20ms", 20],
    ["1m", 60000],
    ["2d", 172800000],
    [40, 40],
  ] as const)
    assert.equal(durationMs(input), ms);
  for (const bad of ["-5m", "7", "0s", "366d", "1.2s", NaN, Infinity, 0])
    assert.throws(() => durationMs(bad), NonRetryableError);
});
test("worker refuses invalid registrations before polling", async () => {
  const relay = new Relay();
  await assert.rejects(relay.work(), /no workflows/);
  relay.define("test", () => {});
  assert.throws(() => relay.define("test", () => {}), /duplicate/);
  assert.throws(() => relay.define("test bad", () => {}), /Invalid/);
  await assert.rejects(relay.work({ concurrency: 0 }), /Invalid/);
});

const job = {
  id: "parent",
  lease: "current",
  leaseMs: 30000,
  steps: [],
} as Parameters<typeof execute>[0];

test("a conflict thrown by a step is reported against its active lease", async () => {
  const calls: unknown[] = [];
  await execute(
    job,
    1000,
    (step) =>
      step.run("submit", () => {
        throw new RelayError(
          409,
          "idempotency key reused with different request",
        );
      }),
    async (path, data) => {
      calls.push({ path, data });
    },
  );
  assert.deepEqual(calls.at(-1), {
    path: "runs/parent/fail",
    data: {
      lease: "current",
      error: "idempotency key reused with different request",
      permanent: false,
    },
  });
});

test("a conflict on the current lease stops without dispatching the step or reporting failure", async () => {
  const calls: string[] = [];
  let dispatched = false;
  await execute(
    job,
    1000,
    (step) =>
      step.run("submit", () => {
        dispatched = true;
      }),
    async (path) => {
      calls.push(path);
      throw new RelayError(409, "Lease revoked");
    },
  );
  assert.deepEqual(calls, ["runs/parent/begin"]);
  assert.equal(dispatched, false);
});

test("a rejected reservation never enters the handler or reports a failure", async () => {
  for (const status of [409, 503]) {
    let entered = false;
    const calls: string[] = [];
    const promise = execute(
      { ...job, confirmationRequired: true },
      1000,
      () => {
        entered = true;
      },
      async (path) => {
        calls.push(path);
        throw new RelayError(status, "unavailable");
      },
    );
    if (status === 409) await promise;
    else await assert.rejects(promise, { status });
    assert.equal(entered, false);
    assert.deepEqual(calls, ["runs/parent/heartbeat"]);
  }
});

test("an abandoned step fails its workflow without crashing the worker", async () => {
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const calls: string[] = [];
  let dispatched = false;
  await execute(
    job,
    1000,
    (step) => {
      void step.run("abandoned", () => {
        dispatched = true;
      });
    },
    async (path) => {
      calls.push(path);
      if (path.endsWith("/begin")) await gate;
    },
  );
  resume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["runs/parent/begin", "runs/parent/fail"]);
  assert.equal(dispatched, false);
});

test("caught validation errors cannot silently complete a workflow", async () => {
  for (const invalid of ["sleep", "run"]) {
    const calls: string[] = [];
    await execute(
      job,
      1000,
      async (step) => {
        try {
          if (invalid === "sleep") await step.sleep("1");
          else await step.run("bad name", () => true);
        } catch {}
      },
      async (path) => {
        calls.push(path);
      },
    );
    assert.deepEqual(calls, ["runs/parent/fail"]);
  }
});
