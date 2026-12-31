import {
  type Handler,
  type Job,
  type Step,
  type StepContext,
  NonRetryableError,
  RelayError,
  identifier,
  durationMs,
} from "./types.js";
function jsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    const data = JSON.stringify(value, function (key, v) {
      const original = this[key];
      if (
        original &&
        typeof original === "object" &&
        !Array.isArray(original) &&
        Object.getPrototypeOf(original) !== Object.prototype &&
        Object.getPrototypeOf(original) !== null
      )
        throw new Error();
      if (typeof v === "string" && v.includes("\0")) throw new Error();
      if (
        (typeof v === "number" && !Number.isFinite(v)) ||
        ["undefined", "symbol", "function"].includes(typeof v)
      )
        throw new Error();
      return v;
    });
    if (Buffer.byteLength(data) > 262144) throw new Error();

    return JSON.parse(data);
  } catch {
    throw new NonRetryableError(
      "Step and workflow outputs must be JSON up to 256 KiB",
    );
  }
}

export async function execute(
  job: Job,
  timeoutMs: number,
  handler: Handler,
  request: (path: string, data: unknown, timeout: number) => Promise<void>,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const send = (op: string, body: object = {}) =>
    request(
      "runs/" + job.id + "/" + op,
      { lease: job.lease, ...body },
      Math.min(10000, job.leaseMs),
    );
  let beating = false;
  const beat = setInterval(
    async () => {
      if (beating) return;
      beating = true;
      try {
        await send("heartbeat");
      } catch (error) {
        controller.abort(error);
      } finally {
        beating = false;
      }
    },
    Math.floor(job.leaseMs / 3),
  );
  const timer = setTimeout(
    () => controller.abort(new Error("Workflow timed out")),
    timeoutMs,
  );
  const stopped = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    }),
  );
  let position = 0,
    busy = false,
    suspended = false;
  let failed: unknown;
  const pause = new Error("Durable sleep");
  // History is a strict prefix. A changed name, kind, duration or shorter
  // execution indicates an incompatible deployment, never a fresh step.
  const advance = async (
    name: string,
    ms: number | null,
    body?: (ctx: StepContext) => unknown,
  ) => {
    signal.throwIfAborted();
    if (suspended) throw pause;
    if (failed) throw failed;
    if (busy) throw new NonRetryableError("Await each step sequentially");
    if (!identifier.test(name))
      throw new NonRetryableError("Invalid step name");
    busy = true;
    const index = position++;
    const meta = { position: index, name };
    try {
      const previous = job.steps[index];
      if (previous) {
        if (
          previous.kind !== (body ? "run" : "sleep") ||
          previous.name !== name ||
          previous.durationMs !== ms
        )
          throw new NonRetryableError(
            "Workflow history changed at step " + index,
          );
        if (previous.status === "completed") return previous.output;
      }
      if (!body) {
        await send("sleep", { ...meta, durationMs: ms });
        suspended = true;
        throw pause;
      }
      await send("begin", meta);
      signal.throwIfAborted();
      const output = jsonValue(
        await body({
          signal,
          runId: job.id,
          attempt: job.attempt,
          idempotencyKey: job.id + ":" + index,
        }),
      );
      signal.throwIfAborted();
      await send("checkpoint", { ...meta, output });
      return output;
    } catch (err) {
      failed = err ?? new Error("Step failed");
      throw failed;
    } finally {
      busy = false;
    }
  };
  const step: Step = {
    run: <T>(name: string, body: (ctx: StepContext) => T | Promise<T>) =>
      advance(name, null, body) as Promise<T>,
    sleep: async (value) => {
      await advance("sleep", durationMs(value));
    },
  };
  try {
    const output = await Promise.race([
      Promise.resolve().then(() => handler(step, job.input)),
      stopped,
    ]);
    if (suspended) return;
    if (failed) throw failed;
    if (busy || position < job.steps.length)
      throw new NonRetryableError("Incomplete workflow history");
    await send("complete", { position, output: jsonValue(output) });
  } catch (err) {
    if (suspended) return;
    if (err instanceof RelayError && err.status === 409) return;
    const reason = err instanceof Error ? err.message : String(err);
    const error = Array.from(reason.replaceAll("\0", "") || "Workflow failed")
      .slice(0, 1000)
      .join("");
    try {
      await send("fail", {
        error,
        permanent:
          err instanceof NonRetryableError ||
          (err instanceof RelayError && err.status === 400),
      });
    } catch (failure) {
      if (!(failure instanceof RelayError && failure.status === 409))
        throw failure;
    }
  } finally {
    clearInterval(beat);
    clearTimeout(timer);
    controller.abort();
  }
}
