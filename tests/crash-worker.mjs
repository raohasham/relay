import { Relay } from "@relay/workflow";
const relay = new Relay();
relay.define(process.argv[2], async (step) => {
  await step.run("invoice", () => ({ number: 345 }));
  await step.run("email", ({ idempotencyKey }) => {
    process.send(idempotencyKey);
    return new Promise(() => {});
  });
});
await relay.work({ pollMs: 30 });
