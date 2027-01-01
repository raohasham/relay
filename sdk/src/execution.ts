import { Worker } from "node:worker_threads";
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
import { jsonValue } from "./json.js";

// Only a conflict on the current run's control requests indicates lease
// loss. User steps can also receive 409s, for example when starting a child.
export class LeaseConflict extends RelayError {
  constructor(message: string) {
    super(409, message);
  }
}

export async function execute(
  job: Job,
  timeoutMs: number,
  handler: Handler,
  request: (path: string, data: unknown, timeout: number) => Promise<void>,
  controller = new AbortController(),
) {
  const { signal } = controller;
  const send = (op: string, body: object = {}) =>
    request(
      "runs/" + job.id + "/" + op,
      { lease: job.lease, ...body },
      Math.min(10000, job.leaseMs),
    ).catch((err) => {
      if (err instanceof RelayError && err.status === 409)
        throw new LeaseConflict(err.message);
      throw err;
    });
  // Confirm delivery before starting the handler or its timeout. A lost
  // reservation needs no failure report. PostgreSQL fences it on expiry.
  if (job.confirmationRequired) {
    try {
      await send("heartbeat");
    } catch (err) {
      controller.abort(err);
      if (err instanceof LeaseConflict) return;
      throw err;
    }
  }
  if (signal.aborted) return;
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
  let isolated: Promise<unknown> | undefined;
  const runIsolated = async (
    moduleURL: URL,
    input: unknown,
    ctx: StepContext,
  ) => {
    if (moduleURL.protocol !== "file:")
      throw new NonRetryableError("Expected a local module URL");
    signal.throwIfAborted();
    const { runId, attempt, idempotencyKey } = ctx;
    const task = new Worker(new URL("./isolated.js", import.meta.url), {
      workerData: {
        moduleURL: moduleURL.href,
        input,
        context: { runId, attempt, idempotencyKey },
      },
      env: {},
      execArgv: [],
    });
    const stop = () => {
      isolated ??= task.terminate();
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        task.once("error", reject);
        task.once("exit", (code) =>
          reject(
            new Error("Isolated step exited without a result (" + code + ")"),
          ),
        );
        task.once("message", (result) => {
          if (result.ok) resolve(result.value);
          else
            reject(
              result.permanent
                ? new NonRetryableError(result.error)
                : new Error(result.error),
            );
        });
      });
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      await isolated;
      isolated = undefined;
    }
  };
  let position = 0,
    busy = false,
    suspended = false;
  let failed: { reason: unknown } | undefined;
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
    if (failed) throw failed.reason;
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
      const idempotencyKey = job.id + ":" + index;
      let open = true;
      let output: unknown;
      try {
        output = jsonValue(
          await body({
            fetch: async (url, options = {}) => {
              const check = () => {
                signal.throwIfAborted();
                if (!open) throw new NonRetryableError("Step already returned");
              };
              check();
              await send("heartbeat");
              check();
              const headers = new Headers(options.headers);
              headers.set("Idempotency-Key", idempotencyKey);
              const combined = options.signal
                ? AbortSignal.any([options.signal, signal])
                : signal;
              return fetch(url, {
                ...options,
                headers,
                signal: combined,
                redirect: "error",
              });
            },
            signal,
            runId: job.id,
            attempt: job.attempt,
            idempotencyKey,
          }),
        );
      } finally {
        open = false;
      }
      signal.throwIfAborted();
      await send("checkpoint", { ...meta, output });
      return output;
    } catch (err) {
      failed = { reason: err ?? new Error("Step failed") };
      throw failed.reason;
    } finally {
      busy = false;
    }
  };
  // Observe every returned promise even if user code forgets to await it.
  // Return that same rejected promise to awaiters and keep the workflow
  // failed if the handler swallows a validation error.
  const observe = <T>(task: Promise<T>): Promise<T> => {
    void task.catch((reason) => {
      if (!suspended) failed ??= { reason };
    });
    return task;
  };
  const sleep = async (value: string | number) => {
    await advance("sleep", durationMs(value));
  };
  const step: Step = {
    run: <T>(name: string, body: (ctx: StepContext) => T | Promise<T>) =>
      observe(advance(name, null, body)) as Promise<T>,
    runIsolated: <T>(name: string, moduleURL: URL, input?: unknown) =>
      observe(
        advance(name, null, (ctx) => runIsolated(moduleURL, input, ctx)),
      ) as Promise<T>,
    sleep: (value) => observe(sleep(value)),
  };
  try {
    const output = await Promise.race([
      Promise.resolve().then(() => handler(step, job.input)),
      stopped,
    ]);
    if (suspended) return;
    if (failed) throw failed.reason;
    if (busy || position < job.steps.length)
      throw new NonRetryableError("Incomplete workflow history");
    await send("complete", { position, output: jsonValue(output) });
  } catch (err) {
    if (suspended) return;
    // Stop isolated code before the server can give the next attempt to another worker.
    controller.abort(err);
    await isolated;
    if (err instanceof LeaseConflict) return;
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
      if (!(failure instanceof LeaseConflict)) throw failure;
    }
  } finally {
    clearInterval(beat);
    clearTimeout(timer);
    controller.abort();
  }
}
