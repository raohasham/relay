# @relay/workflow

Node.js ESM client for Relay. Build from the monorepo with `npm ci && npm run build`. To use elsewhere, run `npm pack --workspace @relay/workflow` and install the resulting tarball in the consumer. The SDK has no third-party runtime dependencies.

```ts
import { Relay, NonRetryableError } from "@relay/workflow"

type Order = { id: string }
const client = new Relay({ url: process.env.RELAY_URL, token: process.env.RELAY_TOKEN })

await client.run<Order>("process-order", async (step, input) => {
  const order = await step.run("validate", () => {
    if (!input?.id) throw new NonRetryableError("Missing order ID")
    return input.id
  })
  await step.sleep("24h")
  return step.run("followup", ({ idempotencyKey }) => ({ order, idempotencyKey }))
}, { input: { id: "123" }, key: "process-order:123" })
await client.work({ concurrency: 4 })
```

This combined example needs the operator token. In production, register with `define` in each worker replica and submit with `start` from a separate producer. Workflow code lives in worker processes. The API never executes uploaded code.

| Operation | Semantics |
| --- | --- |
| `new Relay({url,token})` | Defaults to `RELAY_URL` or `http://127.0.0.1:3000`, and `RELAY_TOKEN`. |
| `define<I>(name,handler)` | Register a handler before calling `work`. The generic describes the expected JSON input. Validate untrusted data at runtime. |
| `start(name,{input,key,runAt,maxAttempts})` | Enqueue and return `{id}`. The optional `runAt` is a JavaScript Date. Keep the same request and key when retrying submission after a network timeout. |
| `schedule(name,"0 9 * * 1-5",{input})` | Create a recurring UTC schedule. Returns its ID and next execution time. Each call creates another schedule. |
| `get(id)`, `cancel(id)`, `redrive(id)` | Inspect, revoke an active or waiting run, or retry a dead letter. |
| `work({id,signal,timeoutMs,pollMs,concurrency,onError})` | Poll until the signal aborts, then drain in-flight work. Defaults to four slots, a 500 ms idle poll with jitter and a five-minute timeout per claim. Assign unique worker IDs, or use the generated ones. |

## Writing replayable handlers

- Await one step at a time. A handler restarts from the beginning after a sleep, failure or crash. Cached step results come from PostgreSQL. Wrap nondeterministic choices such as random values and current timestamps in steps too.
- Preserve step order, names, sleep durations and branching behavior for existing runs. Register a versioned workflow name for incompatible changes. Relay rejects a changed recorded step or a shortened history.
- An awaited sleep accepts integer milliseconds or a positive value with `ms`, `s`, `m`, `h` or `d` units. The maximum is 365 days. Sleep suspends execution internally. Keep cleanup code free of business effects and allow step failures to propagate.
- Step callbacks receive `{runId, attempt, signal, idempotencyKey}`. The key is the run UUID and zero-based step position, separated by a colon. Use it to deduplicate side effects. Pass the abort signal to I/O and avoid blocking the event loop so the SDK can renew leases.
- Use JSON primitives, arrays and plain objects for both inputs and outputs. Keep each value within 256 KiB. Convert dates to strings inside payloads. Invalid dates for `runAt`, nonfinite numbers, nested undefined values and empty submission keys are rejected locally. A void result is stored as null. Throw `NonRetryableError` for permanent failures. Retry ordinary errors inside a step only if the operation is safe to repeat.
- Worker tokens permit claiming and executing workflows. Operator tokens also permit submissions and console access. `RelayError.status` exposes HTTP failures.

## Cancellation and external effects

For an HTTP effect use the step's guarded fetch. It checks the lease immediately before dispatch, sets a stable `Idempotency-Key`, rejects redirects and combines the workflow cancellation signal with an optional caller signal. Use one provider operation per step. The provider must honor idempotency because revocation can race with transmission.

```ts
await step.run("notify", async ctx => {
  const response = await ctx.fetch("https://service.example/notify", {
    method: "POST", body: JSON.stringify({ orderId: "123" }),
    headers: { "Content-Type": "application/json" }
  })
  if (!response.ok) throw new Error("Notification failed")
  return response.json()
})
```

For CPU-heavy or non-cooperative code use `await step.runIsolated("compute", new URL("./compute.mjs", import.meta.url), input)`. Export a default function accepting the input and `{runId,attempt,idempotencyKey}`. It executes in a disposable Node worker thread with an empty environment. Relay terminates it on timeout or detected lease loss. Use only trusted modules. Threads share the host's filesystem permissions and cannot undo a request already accepted by a third party. Ordinary in-process steps should honor `ctx.signal`. Active leases are checked in batches every 500 ms, independently of renewals. Detection can take longer during network outages.

## Network interruptions

Upgrade every API replica through migration 005 before deploying SDK 0.2 workers. Forward the `Relay-Claim-Mode` request header. A new worker confirms each reservation before starting the handler. Lost reservations expire without consuming attempts. Once confirmed, a crash can consume an attempt. The SDK makes up to three attempts for keyed submissions and leased writes after transport failures or HTTP 408, 500, 502, 503 and 504. Keyed submissions also retry HTTP 429 with an integer Retry-After of zero through five seconds. The SDK waits at least that long, then adds up to one second of random delay for the first retry and two seconds for the second. Exhaustion returns the error to the producer. The client reuses the serialized body and the step request identity. A replayed step write requires the original live lease. Repeated release commands are fenced once the lease is gone. These HTTP retries do not increment a workflow's attempt count.

Supply a stable application key to `start` and retain it across producer restarts. An unkeyed submission, a schedule creation and a claim are never automatically retransmitted. If a keyed submission remains ambiguous, repeat the same submission with the original key. Always deduplicate external effects at the receiving service.
