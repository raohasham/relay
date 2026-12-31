// A separate event loop allows the parent to stop work even when the step
// never observes AbortSignal. Only trusted application modules belong here.
import { parentPort, workerData } from "node:worker_threads";
import { NonRetryableError } from "./types.js";
const { moduleURL, input, context } = workerData;
try {
  const mod = await import(moduleURL);
  if (typeof mod.default !== "function")
    throw new NonRetryableError("Isolated step needs a default function");
  const value = await mod.default(input, context);
  parentPort!.postMessage({ ok: true, value });
} catch (e) {
  parentPort!.postMessage({
    ok: false,
    error: e instanceof Error ? e.message : String(e),
    permanent: e instanceof NonRetryableError,
  });
}
