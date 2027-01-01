// Compiled outside the monorepo against only the packed SDK and public types.
import { Relay, type Detail } from "@relay/workflow";

const workflow = "packaged-" + crypto.randomUUID();
const client = new Relay();
let effects = 0;
client.define<{ amount: number }>(workflow, async (step, input) => {
  const amount = await step.run("charge", () => {
    effects++;
    return input.amount;
  });
  await step.sleep("100ms");
  return step.runIsolated<number>(
    "compute",
    new URL("./compute.mjs", import.meta.url),
    amount,
  );
});
const request = { input: { amount: 21 }, key: workflow, maxAttempts: 1 };
const { id } = await client.start(workflow, request);
if ((await client.start(workflow, request)).id !== id)
  throw Error("Duplicate submission");

const stop = new AbortController();
const errors: unknown[] = [];
const worker = client.work({
  signal: stop.signal,
  pollMs: 25,
  onError: (error) => errors.push(error),
});
try {
  const until = Date.now() + 15000;
  let run: Detail;
  do {
    await new Promise((resolve) => setTimeout(resolve, 50));
    run = await client.get(id);
  } while (
    run.status !== "completed" &&
    run.status !== "dead" &&
    Date.now() < until
  );
  if (
    run.output !== 42 ||
    effects !== 1 ||
    run.steps.length !== 3 ||
    run.attempt !== 1 ||
    errors.length
  )
    throw Error(
      "Packaged workflow failed " + JSON.stringify({ run, effects, errors }),
    );
  console.log(
    "Clean TypeScript consumer completed a keyed order, sleep and isolated step",
  );
} finally {
  stop.abort();
  await worker;
}
