import { Relay } from "@relay/workflow";
import { setTimeout as wait } from "node:timers/promises";

const names = [
  "process-order",
  "sync-inventory",
  "send-welcome-email",
  "generate-report",
  "deliver-webhook",
  "resize-image",
  "backup-database",
];
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => stop.abort());
const { signal } = stop;
function build() {
  const worker = new Relay();
  for (const name of names)
    worker.define(name, async (step, input) => {
      const reference = await step.run(
        "validate",
        async ({ runId, signal }) => {
          await wait(220, null, { signal });
          return {
            valid: true,
            reference: input?.reference ?? runId.slice(0, 8),
          };
        },
      );
      const result = await step.run(
        name,
        async ({ signal, attempt, idempotencyKey }) => {
          await wait(input?.sample ? 2200 : 450, null, { signal });
          if (input?.fail || (input?.retry && attempt === 1))
            throw Error("Upstream service timed out");
          return {
            ok: true,
            reference: reference.reference ?? input?.reference ?? null,
            idempotencyKey,
          };
        },
      );
      if (name === "process-order") {
        await step.sleep(input?.sample ? "20s" : "2s");
        await step.run("followup", () => ({ sent: true }));
      }
      return result;
    });
  return worker;
}

async function traffic() {
  const client = new Relay();
  for (let index = 0; index < 720 && !signal.aborted; index++) {
    const name = names[[0, 3, 2, 1, 4, 5, 6, 3, 1, 2][index % 10]];
    await client.start(name, {
      input: { sample: true, retry: index % 13 === 4 },
      maxAttempts: 3,
    });
    await wait(index < 5 ? 900 : 4700, null, { signal }).catch(() => {});
  }
}

const sandbox = process.argv.includes("--sandbox");
if (sandbox) {
  const url = new URL(process.env.RELAY_URL ?? "http://127.0.0.1:3000");
  if (
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !(await (await fetch(url + "/v1/info")).json()).dev
  )
    throw Error("Demo requires a local development server");
}
await Promise.all(
  sandbox
    ? [
        ...Array.from({ length: 3 }, (_, i) =>
          build().work({ id: "worker-0" + (i + 1), signal }),
        ),
        traffic(),
      ]
    : [build().work({ signal })],
);
