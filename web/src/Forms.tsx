import { useState, type FormEvent } from "react";
import { CalendarClock, Play } from "lucide-react";
import { api, refresh, route, type Workflow } from "./data";
import { Modal, Notice } from "./ui";

export function Trigger({
  workflows,
  close,
  initial,
  schedule,
}: {
  workflows: Workflow[];
  close: () => void;
  initial: string;
  schedule: boolean;
}) {
  const [name, setName] = useState(
    initial || workflows.find((w) => w.workers)?.name || "",
  );
  const [input, setInput] = useState("{}");
  const [attempts, setAttempts] = useState(5);
  const [cron, setCron] = useState("0 9 * * *"),
    [at, setAt] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      let json;
      try {
        json = JSON.parse(input);
      } catch {
        throw Error("Enter valid JSON for the input.");
      }
      const data = { workflow: name, input: json, maxAttempts: attempts };
      if (schedule) {
        await api("schedules", { ...data, expression: cron });
        location.hash = route("Schedules");
      } else {
        const { id } = await api<{ id: string }>("runs", {
          ...data,
          runAt: at ? new Date(at) : undefined,
        });
        location.hash = route("Runs") + "?id=" + id;
      }
      close();
      refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={schedule ? "Create schedule" : "Trigger run"} close={close}>
      <form className="content" onSubmit={submit}>
        <Notice error={error} />
        <label>
          Workflow
          <input
            list="workflows"
            required
            pattern="[A-Za-z0-9][A-Za-z0-9_.:\-]{0,127}"
            placeholder="process-order"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <datalist id="workflows">
          {workflows.map((w) => (
            <option key={w.name} value={w.name}>
              {w.workers} workers
            </option>
          ))}
        </datalist>
        {workflows.length > 0 &&
          name &&
          !workflows.some((w) => w.name === name && w.workers > 0) && (
            <small>
              No live worker for this workflow. Runs will wait in the queue.
            </small>
          )}
        <label>
          Input (JSON)
          <textarea
            className="mono"
            rows={5}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            required
          />
        </label>
        <div className="form-row">
          {schedule ? (
            <label>
              Cron expression (UTC)
              <input
                required
                value={cron}
                onChange={(e) => setCron(e.target.value)}
              />
            </label>
          ) : (
            <label>
              Start time (optional)
              <input
                type="datetime-local"
                value={at}
                onChange={(e) => setAt(e.target.value)}
              />
            </label>
          )}
          <label>
            Max attempts
            <input
              type="number"
              min={1}
              max={100}
              required
              value={attempts || ""}
              onChange={(e) => setAttempts(Number(e.target.value))}
            />
          </label>
        </div>
        <small>
          {schedule
            ? "Use five fields for minute, hour, day, month and weekday."
            : "Leave the start time blank to run immediately. Times are local."}
        </small>
        <div className="actions">
          <button className="btn" type="button" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy}>
            {schedule ? (
              <>
                <CalendarClock size={15} />
                Create schedule
              </>
            ) : (
              <>
                <Play size={15} />
                Trigger run
              </>
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function Login({ done }: { done: () => void }) {
  const [error, set] = useState("");
  return (
    <div className="login card">
      <img src="/relay.svg" alt="Relay" />
      <h2>Connect to Relay</h2>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          sessionStorage.setItem(
            "relay-token",
            String(new FormData(e.currentTarget).get("token")),
          );
          try {
            await api("info");
            done();
          } catch {
            sessionStorage.removeItem("relay-token");
            set("Check your operator token or viewer token and try again.");
          }
        }}
      >
        <Notice error={error} />
        <label>
          Operator token or viewer token
          <input type="password" name="token" required />
        </label>
        <small>Stored for this browser tab only.</small>
        <button className="btn primary">Connect</button>
      </form>
    </div>
  );
}

export function Guide({ close }: { close: () => void }) {
  return (
    <Modal title="Relay quickstart" close={close}>
      <div className="content guide">
        <h3>Register a workflow</h3>
        <p>
          Build the TypeScript SDK with <code>npm run build</code> from the
          project root. Run the following as a Node.js module in the workspace.
        </p>
        <pre>{`import { Relay } from "@relay/workflow"
const relay = new Relay()
relay.define("greet", async (step, input) => {
  const message = await step.run("format",
    () => "Hello " + input.name)
  await step.sleep("10s")
  return message
})
await relay.work()`}</pre>
        <p>
          Set <code>RELAY_URL</code> to the API origin and{" "}
          <code>RELAY_TOKEN</code> to a worker token. In local development mode,
          omit the token.
        </p>
        <h3>Trigger a run</h3>
        <p>
          Choose Trigger run, enter <code>greet</code> and use{" "}
          <code>{'{"name":"Ada"}'}</code> as the input. Open a row to inspect
          steps, events, input and output.
        </p>
        <h3>Recover safely</h3>
        <p>
          Handlers replay from the beginning. Keep external effects inside steps
          and pass the step’s idempotency key to each external service.
          Redriving a failed run reuses its completed steps.
        </p>
      </div>
    </Modal>
  );
}
