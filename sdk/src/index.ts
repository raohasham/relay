import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { badText, jsonValue } from "./json.js";
import { retryDelay } from "./transport.js";
import { setTimeout as delay } from "node:timers/promises";

export { RelayError, NonRetryableError, durationMs } from "./types.js";
export type {
  Status,
  Run,
  Checkpoint,
  Detail,
  StepContext,
  Step,
  Handler,
  Options,
  WorkerOptions,
} from "./types.js";
import {
  type Handler,
  type Detail,
  type Options,
  type Job,
  type WorkerOptions,
  RelayError,
  NonRetryableError,
  identifier,
} from "./types.js";
import { execute, LeaseConflict } from "./execution.js";
function submission(
  workflow: string,
  { input, maxAttempts }: Pick<Options<unknown>, "input" | "maxAttempts">,
) {
  if (!identifier.test(workflow))
    throw new NonRetryableError("Invalid workflow name");
  if (
    maxAttempts !== undefined &&
    (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100)
  )
    throw new NonRetryableError("maxAttempts must be an integer from 1 to 100");
  return { workflow, maxAttempts, input: jsonValue(input, "Workflow inputs") };
}

export class Relay {
  private readonly handlers = new Map<string, Handler>();
  private readonly url: string;
  private readonly token?: string;
  constructor(options: { url?: string; token?: string } = {}) {
    this.url = (
      options.url ??
      process.env.RELAY_URL ??
      "http://127.0.0.1:3000"
    ).replace(/\/$/, "");
    this.token = options.token ?? process.env.RELAY_TOKEN;
  }

  private async request<T>(
    path: string,
    data?: unknown,
    timeout = 10000,
    options: { retry?: boolean; signal?: AbortSignal; requestId?: string } = {},
  ): Promise<T> {
    // Freeze the wire representation before the first send. Retrying a
    // mutated input (or calling toJSON twice) could change its identity.
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = {
      "Content-Type": "application/json",
      ...(path === "claim" ? { "Relay-Claim-Mode": "confirm" } : {}),
      ...(this.token ? { Authorization: "Bearer " + this.token } : {}),
      ...(options.requestId ? { "Idempotency-Key": options.requestId } : {}),
    };
    for (let attempt = 0; ; attempt++) {
      const timer = AbortSignal.timeout(timeout);
      const signal = options.signal
        ? AbortSignal.any([options.signal, timer])
        : timer;
      signal.throwIfAborted();
      let retryAfterMs: number | undefined;
      try {
        const res = await fetch(this.url + "/v1/" + path, {
          method: body === undefined ? "GET" : "POST",
          body,
          headers,
          signal,
          redirect: "error",
        });
        if (res.status === 429 && path === "runs") {
          const seconds = res.headers.get("Retry-After");
          if (seconds && /^[0-5]$/.test(seconds))
            retryAfterMs = Number(seconds) * 1000;
        }
        if (!res.ok)
          throw new RelayError(
            res.status,
            (await res.json().catch(() => null))?.error ?? res.statusText,
          );
        return res.status === 204
          ? (undefined as T)
          : ((await res.json()) as T);
      } catch (err) {
        options.signal?.throwIfAborted();
        if (
          !options.retry ||
          attempt >= 2 ||
          (err instanceof RelayError &&
            retryAfterMs === undefined &&
            ![408, 500, 502, 503, 504].includes(err.status))
        )
          throw err;
        await delay(retryDelay(attempt, retryAfterMs), undefined, {
          signal: options.signal,
        });
      }
    }
  }

  define<I = unknown>(name: string, fn: Handler<I>): this {
    if (!identifier.test(name) || this.handlers.has(name))
      throw new Error("Invalid or duplicate workflow: " + name);
    this.handlers.set(name, fn as Handler);
    return this;
  }
  /** Register once at boot and enqueue a run. Use define + start for separate producers. */
  async run<I = unknown>(
    name: string,
    fn: Handler<I>,
    options: Options<I> = {},
  ) {
    this.define(name, fn);
    return this.start(name, options);
  }
  async start<I = unknown>(workflow: string, options: Options<I> = {}) {
    const { runAt, key } = options;
    if (
      runAt !== undefined &&
      (!(runAt instanceof Date) ||
        !Number.isFinite(runAt.getTime()) ||
        runAt.getUTCFullYear() < 1 ||
        runAt.getUTCFullYear() > 9999)
    )
      throw new NonRetryableError(
        "runAt must be a valid Date from year 1 to 9999",
      );
    if (
      key !== undefined &&
      (typeof key !== "string" ||
        !key ||
        badText(key) ||
        Buffer.byteLength(key) > 200)
    )
      throw new NonRetryableError(
        "key must be a nonempty string up to 200 bytes",
      );
    const payload = {
      ...submission(workflow, options),
      runAt: runAt?.toISOString(),
      key,
    };
    return this.request<{ id: string }>("runs", payload, 10000, {
      retry: key !== undefined,
    });
  }
  get(id: string) {
    return this.request<Detail>("runs/" + encodeURIComponent(id));
  }
  cancel(id: string) {
    return this.request<void>("runs/" + encodeURIComponent(id) + "/cancel", {});
  }
  redrive(id: string) {
    return this.request<void>(
      "runs/" + encodeURIComponent(id) + "/redrive",
      {},
    );
  }
  async schedule<I = unknown>(
    workflow: string,
    expression: string,
    options: Pick<Options<I>, "maxAttempts" | "input"> = {},
  ) {
    return this.request<{ id: string; nextAt: string }>("schedules", {
      ...submission(workflow, options),
      expression,
    });
  }

  async work(options: WorkerOptions = {}): Promise<void> {
    const {
      concurrency = 4,
      signal,
      pollMs = 500,
      timeoutMs = 300000,
      onError = console.error,
    } = options;
    const id =
      options.id ??
      hostname()
        .replace(/[^\w.-]/g, "")
        .slice(0, 60) +
        "-" +
        randomUUID();
    const workflows = [...this.handlers.keys()];
    if (
      !identifier.test(id) ||
      !workflows.length ||
      workflows.length > 128 ||
      !Number.isInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > 256 ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 2147483647 ||
      !Number.isInteger(pollMs) ||
      pollMs < 10 ||
      pollMs > 60000
    )
      throw new Error("Invalid worker settings or no workflows registered");
    const worker = { id, concurrency, workflows };
    const register = () => this.request("workers", worker);
    // A worker can start before the API or during a rolling restart.
    let startupDelay = 250;
    while (!signal?.aborted) {
      try {
        await register();
        break;
      } catch (err) {
        if (err instanceof RelayError && err.status < 500 && err.status !== 429)
          throw err;
        onError(err);
        await delay(startupDelay, undefined, { signal }).catch(() => {});
        startupDelay = Math.min(30000, startupDelay * 2);
      }
    }
    if (signal?.aborted) return;
    const timer = setInterval(() => void register().catch(onError), 10000);
    const active = new Set<Promise<void>>();
    const watching = new Map<
      string,
      { lease: string; controller: AbortController }
    >();
    let checking = false;
    const monitor = setInterval(async () => {
      if (checking || !watching.size) return;
      const snapshot = [...watching];
      checking = true;
      try {
        const valid = new Set(
          await this.request<string[]>(
            "leases",
            snapshot.map(([id, { lease }]) => ({ id, lease })),
            2000,
          ),
        );
        for (const [id, { controller }] of snapshot) {
          if (!valid.has(id))
            controller.abort(new LeaseConflict("Lease revoked"));
        }
      } catch (err) {
        // An inconclusive poll doesn't confer or revoke ownership. Regular
        // heartbeats and pre-dispatch checks still fail closed.
        onError(err);
      } finally {
        checking = false;
      }
    }, 500);
    let failures = 0;
    try {
      while (!signal?.aborted) {
        if (active.size >= concurrency) {
          await Promise.race(active);
          continue;
        }
        try {
          const job = await this.request<Job | undefined>("claim", worker);
          failures = 0;
          if (job) {
            const controller = new AbortController();
            watching.set(job.id, { lease: job.lease, controller });
            const running = execute(
              job,
              timeoutMs,
              this.handlers.get(job.workflow)!,
              (path, data, timeout) => {
                // Leave room for three heartbeats before expiry. A failure
                // report must still be sent after handler cancellation.
                if (path.endsWith("/heartbeat"))
                  timeout = Math.min(timeout, Math.floor(job.leaseMs / 6));
                return this.request<void>(path, data, timeout, {
                  retry: true,
                  signal: path.endsWith("/fail")
                    ? undefined
                    : controller.signal,
                  requestId:
                    path.endsWith("/begin") || path.endsWith("/checkpoint")
                      ? randomUUID()
                      : undefined,
                });
              },
              controller,
            )
              .catch(onError)
              .finally(() => {
                active.delete(running);
                if (watching.get(job.id)?.controller === controller)
                  watching.delete(job.id);
              });
            active.add(running);
            continue;
          }
        } catch (err) {
          if (
            err instanceof RelayError &&
            err.status < 500 &&
            err.status !== 429
          )
            throw err;
          onError(err);
          failures = Math.min(6, failures + 1);
        }
        await delay(
          Math.min(30000, pollMs * 2 ** failures) * (0.8 + Math.random() * 0.4),
          undefined,
          { signal },
        ).catch(() => {});
      }
    } finally {
      await Promise.allSettled(active);
      clearInterval(timer);
      clearInterval(monitor);
    }
  }
}
