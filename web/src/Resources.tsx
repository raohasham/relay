import { ArrowUpRight, Trash2, Play } from "lucide-react";
import { useState } from "react";
import {
  age,
  api,
  date,
  number,
  refresh,
  route,
  useData,
  type Workflow,
  type Worker,
  type Schedule,
} from "./data";
import { Flow, Notice, Badge, CopyID } from "./ui";

export function Workflows({
  workflows,
  start,
}: {
  workflows: Workflow[];
  start?: (name: string) => void;
}) {
  return (
    <div className="card scroll">
      <table>
        <thead>
          <tr>
            <th>Workflow</th>
            <th>Workers</th>
            <th>Runs · 24h</th>
            <th>Failed · 24h</th>
            <th>Latest run</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {workflows.map((w) => (
            <tr key={w.name}>
              <td>
                <a
                  className="view"
                  href={
                    route("Runs") + "?workflow=" + encodeURIComponent(w.name)
                  }
                >
                  <Flow name={w.name} />
                  <ArrowUpRight size={14} />
                </a>
              </td>
              <td>{w.workers}</td>
              <td>{number(w.total)}</td>
              <td>{w.dead}</td>
              <td>{w.last ? age(w.last) : "—"}</td>
              <td>
                {start && (
                  <button className="btn" onClick={() => start(w.name)}>
                    <Play size={13} />
                    Trigger
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!workflows.length && (
        <div className="empty">
          Connect a worker or trigger a run to see workflows here.
        </div>
      )}
    </div>
  );
}
export function Workers() {
  const { data, error } = useData<Worker[]>("workers");
  return (
    <div className="card scroll">
      <Notice error={error} />
      <table>
        <thead>
          <tr>
            <th>Worker</th>
            <th>Active / Capacity</th>
            <th>Workflows</th>
            <th>Heartbeat</th>
          </tr>
        </thead>
        <tbody>
          {data?.map((w) => (
            <tr key={w.id}>
              <td>
                <span className="online">
                  <i />
                  {w.id}
                </span>
              </td>
              <td>
                {w.active} / {w.concurrency}
              </td>
              <td>
                <div className="tags">
                  {w.workflows.map((name) => (
                    <a
                      key={name}
                      href={
                        route("Runs") + "?workflow=" + encodeURIComponent(name)
                      }
                    >
                      {name}
                    </a>
                  ))}
                </div>
              </td>
              <td>{age(w.seenAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!data?.length && (
        <div className="empty">
          {data
            ? "No workers checked in during the last 30 seconds."
            : "Loading workers…"}
        </div>
      )}
    </div>
  );
}
export function Schedules({ writable }: { writable: boolean }) {
  const { data, error } = useData<Schedule[]>("schedules");
  const [failure, set] = useState("");
  async function remove(s: Schedule) {
    if (
      !confirm(
        "Delete this schedule for " +
          s.workflow +
          "? Existing runs will be preserved.",
      )
    )
      return;
    try {
      await api("schedules/" + s.id, undefined, "DELETE");
      set("");
      refresh();
    } catch (e) {
      set((e as Error).message);
    }
  }
  return (
    <div className="card scroll">
      <Notice error={error || failure} />
      <table>
        <thead>
          <tr>
            <th>Workflow</th>
            <th>Schedule (UTC)</th>
            <th>Max attempts</th>
            <th>Next run</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {data?.map((s) => (
            <tr key={s.id}>
              <td>
                <Flow name={s.workflow} />
              </td>
              <td className="mono">{s.expression}</td>
              <td>{s.maxAttempts}</td>
              <td>{date(s.nextAt)}</td>
              <td>
                {writable && (
                  <button
                    className="icon"
                    title="Delete schedule"
                    onClick={() => remove(s)}
                  >
                    <Trash2 size={16} />
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!data?.length && (
        <div className="empty">
          {data
            ? writable
              ? "Create a schedule to run a workflow on a recurring basis."
              : "No recurring schedules."
            : "Loading schedules…"}
        </div>
      )}
    </div>
  );
}

interface ArchiveEntry {
  id: string;
  workflow: string;
  archivedAt: string;
  status: "completed" | "canceled";
}
export function ArchiveList() {
  const [cursors, setCursors] = useState<string[]>([]);
  const { data, error } = useData<ArchiveEntry[]>(
    "archive?cursor=" + (cursors.at(-1) ?? ""),
    15000,
  );
  return (
    <section className="card table-card">
      <div className="section-title">
        <h2>Archived runs</h2>
        <small>Completed and canceled workflows</small>
      </div>
      <Notice error={error} />
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>Workflow</th>
              <th>Run ID</th>
              <th>Status</th>
              <th>Archived</th>
            </tr>
          </thead>
          <tbody>
            {data?.map((r) => (
              <tr
                className="click"
                key={r.id}
                onClick={() => {
                  location.hash = route("Archive") + "?id=" + r.id;
                }}
              >
                <td>
                  <button
                    className="link-row"
                    aria-label={"Inspect " + r.workflow}
                  >
                    <Flow name={r.workflow} />
                  </button>
                </td>
                <td>
                  <CopyID id={r.id} />
                </td>
                <td>
                  <Badge value={r.status} />
                </td>
                <td>{date(r.archivedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!data?.length && (
        <div className="empty">
          {data ? "No archived runs on this page." : "Loading archives…"}
        </div>
      )}
      <div className="pagination">
        <span>Page {cursors.length + 1}</span>
        <button
          className="btn"
          disabled={!cursors.length}
          onClick={() => setCursors(cursors.slice(0, -1))}
        >
          Previous
        </button>
        <button
          className="btn"
          disabled={data?.length !== 50}
          onClick={() => setCursors([...cursors, data![49]!.id])}
        >
          Next
        </button>
      </div>
    </section>
  );
}
