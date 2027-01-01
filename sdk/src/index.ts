import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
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
  identifier,
} from "./types.js";
import { execute, LeaseConflict } from "./execution.js";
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
  ): Promise<T> {
    const res = await fetch(this.url + "/v1/" + path, {
      method: data === undefined ? "GET" : "POST",
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(timeout),
      headers: {
        "Content-Type": "application/json",
        ...(this.token ? { Authorization: "Bearer " + this.token } : {}),
      },
    });
    if (!res.ok)
      throw new RelayError(
        res.status,
        (await res.json().catch(() => null))?.error ?? res.statusText,
      );
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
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
  start<I = unknown>(workflow: string, options: Options<I> = {}) {
    return this.request<{ id: string }>("runs", { workflow, ...options });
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
  schedule<I = unknown>(
    workflow: string,
    expression: string,
    options: Pick<Options<I>, "maxAttempts" | "input"> = {},
  ) {
    return this.request<{ id: string; nextAt: string }>("schedules", {
      workflow,
      expression,
      ...options,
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
              (path, data, timeout) => this.request<void>(path, data, timeout),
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
