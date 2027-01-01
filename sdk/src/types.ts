export type Status =
  | "queued"
  | "scheduled"
  | "sleeping"
  | "running"
  | "retrying"
  | "completed"
  | "dead"
  | "canceled";
export interface Run {
  id: string;
  workflow: string;
  status: Status;
  attempt: number;
  maxAttempts: number;
  error: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  availableAt: string;
  worker: string | null;
  scheduleId: string | null;
}
export interface Checkpoint {
  position: number;
  name: string;
  status: "completed" | "failed" | "running" | "sleeping" | "canceled";
  kind: "run" | "sleep";
  output: unknown;
  durationMs: number | null;
  startedAt: string;
  finishedAt: string | null;
}
export interface Detail extends Run {
  archivedAt?: string;
  input: unknown;
  output: unknown;
  steps: Checkpoint[];
  events?: { kind: string; message: string; createdAt: string }[];
}
export interface Job extends Detail {
  lease: string;
  leaseMs: number;
  confirmationRequired?: boolean;
}
export interface StepContext {
  /** Checks the lease immediately before dispatch and supplies Idempotency-Key. */
  fetch(url: string | URL, options?: RequestInit): Promise<Response>;
  idempotencyKey: string;
  signal: AbortSignal;
  runId: string;
  attempt: number;
}
export interface Step {
  run<T>(name: string, body: (ctx: StepContext) => Promise<T> | T): Promise<T>;
  /** Run a trusted, local ESM module in a disposable worker thread. */
  runIsolated<T = unknown>(
    name: string,
    moduleURL: URL,
    input?: unknown,
  ): Promise<T>;
  sleep(duration: string | number): Promise<void>;
}
export type Handler<I = unknown> = (step: Step, input: I) => unknown;
export interface Options<I> {
  input?: I;
  runAt?: Date;
  maxAttempts?: number;
  key?: string;
}
export interface WorkerOptions {
  id?: string;
  concurrency?: number;
  signal?: AbortSignal;
  pollMs?: number;
  /** Wall-clock limit per claim, excluding durable sleeps. */ timeoutMs?: number;
  onError?: (err: unknown) => void;
}
export class RelayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export class NonRetryableError extends Error {}

export const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
export function durationMs(value: number | string): number {
  const m =
    typeof value === "string" ? /^(\d+)(ms|s|m|h|d)$/.exec(value) : null;
  const ms =
    typeof value === "number"
      ? value
      : m
        ? Number(m[1]) *
          (
            { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 } as Record<
              string,
              number
            >
          )[m[2]!]!
        : NaN;
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 365 * 86400000)
    throw new NonRetryableError("Sleep must be 1ms to 365d");
  return ms;
}
