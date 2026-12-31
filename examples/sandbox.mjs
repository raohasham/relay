// Local demonstration only. Never point this at a shared Relay database.
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
const dsn = process.env.DATABASE_URL;
if (
  !dsn ||
  !new URL(dsn).pathname.endsWith("_demo") ||
  process.env.RELAY_TOKEN ||
  process.env.RELAY_WORKER_TOKEN
) {
  throw Error("Use a separate DATABASE_URL ending in _demo and omit tokens");
}
const url = "http://127.0.0.1:3000";
const server = spawn("bin/relay", [], {
  stdio: "inherit",
  env: {
    ...process.env,
    RELAY_DEV: "true",
    RELAY_ADDR: (process.env.SANDBOX_HOST ?? "127.0.0.1") + ":3000",
  },
});
let worker;
server.once("exit", (code) => {
  worker?.kill();
  process.exitCode = code ?? 1;
});
for (const signal of ["SIGTERM", "SIGINT"])
  process.once(signal, () => server.kill());
for (let n = 0; n < 100 && server.exitCode === null; n++) {
  if (
    await fetch(url + "/readyz")
      .then((r) => r.ok)
      .catch(() => false)
  ) {
    worker = spawn(process.execPath, ["examples/worker.mjs", "--sandbox"], {
      stdio: "inherit",
      env: { ...process.env, RELAY_URL: url },
    });
    worker.once("exit", (code) => {
      if (code) process.exitCode = code;
      server.kill();
    });
    break;
  }
  await wait(100);
}
if (!worker) {
  server.kill();
  throw Error("Sandbox did not become ready");
}
