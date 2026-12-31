import {
  ArrowRight,
  ChevronRight,
  ChevronLeft,
  Filter,
  Search,
} from "lucide-react";
import { useState, useEffect } from "react";
import {
  age,
  date,
  duration,
  route,
  useData,
  type Run,
  type Page,
  type Workflow,
} from "./data";
import { Badge, CopyID, Flow, Notice, Select, statuses } from "./ui";

export function Runs({
  page,
  hours,
  flow,
  workflows,
  interval,
}: {
  page: Page;
  hours: number;
  flow: string;
  workflows: Workflow[];
  interval: number;
}) {
  const recent = page === "Overview",
    dead = page === "Dead letters";
  const [search, setSearch] = useState(""),
    [query, setQuery] = useState("");
  const [status, setStatus] = useState(dead ? "dead" : ""),
    [workflow, setWorkflow] = useState(flow);
  const [cursors, setCursors] = useState<string[]>([]);
  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(search.trim());
      setCursors([]);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);
  const limit = recent ? 8 : 25;
  const path =
    "runs?" +
    new URLSearchParams({
      q: query,
      workflow,
      status,
      cursor: cursors.at(-1) ?? "",
      limit: String(limit + 1),
      hours: recent ? String(hours) : "0",
    });
  const { data, error } = useData<Run[]>(path, interval);
  const open = (id: string) => {
    const q = new URLSearchParams(location.hash.split("?")[1]);
    q.set("id", id);
    location.hash = route(page) + "?" + q;
  };
  return (
    <section className="card table-card">
      {recent ? (
        <div className="section-title">
          <h2>Recent runs</h2>
          <a className="view" href={route("Runs")}>
            View all runs <ArrowRight size={15} />
          </a>
        </div>
      ) : (
        <div className="filters">
          <label className="search">
            <Search size={16} />
            <input
              type="search"
              placeholder="Search by workflow or run ID"
              maxLength={128}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          {!dead && (
            <Select
              icon={<Filter size={14} />}
              label="Status"
              value={status}
              change={(v) => {
                setStatus(v);
                setCursors([]);
              }}
              options={{
                "": "All statuses",
                ...Object.fromEntries(
                  Object.entries(statuses).map(([k, v]) => [k, v[0]]),
                ),
              }}
            />
          )}
          <Select
            label="Workflow"
            value={workflow}
            change={(v) => {
              setWorkflow(v);
              setCursors([]);
            }}
            options={{
              "": "All workflows",
              ...Object.fromEntries(workflows.map((w) => [w.name, w.name])),
            }}
          />
        </div>
      )}
      <Notice error={error} />
      <div className="scroll">
        <table className="runs">
          <thead>
            <tr>
              <th>Workflow</th>
              <th>Run ID</th>
              <th>Status</th>
              <th>{dead ? "Last error" : "Duration"}</th>
              <th>Attempt</th>
              <th>Created</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.slice(0, limit).map((r) => (
              <tr key={r.id} className="click" onClick={() => open(r.id)}>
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
                <td className="numeric">
                  {dead ? (
                    <span className="truncate" title={r.error}>
                      {r.error}
                    </span>
                  ) : r.startedAt ? (
                    duration(
                      (r.finishedAt ? Date.parse(r.finishedAt) : Date.now()) -
                        Date.parse(r.startedAt),
                    )
                  ) : (
                    "—"
                  )}
                </td>
                <td className="numeric">
                  {r.attempt}
                  <span className="subtle"> / {r.maxAttempts}</span>
                </td>
                <td title={date(r.createdAt)}>{age(r.createdAt)}</td>
                <td>
                  <ChevronRight size={15} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(!data || !data.length) && (
        <div className="empty">
          {!data
            ? "Loading runs…"
            : dead && !query && !workflow
              ? "No dead letters."
              : recent
                ? "Trigger a run to see it here."
                : "No runs found."}
        </div>
      )}
      {!recent && (
        <div className="pagination">
          <span>Page {cursors.length + 1}</span>
          <button
            className="btn"
            disabled={!cursors.length}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            <ChevronLeft size={14} />
            Previous
          </button>
          <button
            className="btn"
            disabled={!data || data.length <= limit}
            onClick={() => setCursors([...cursors, data![limit - 1]!.id])}
          >
            Next
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </section>
  );
}
