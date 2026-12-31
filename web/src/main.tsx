import "./style.css";
import { createRoot } from "react-dom/client";
import { useState, useEffect } from "react";
import {
  Activity,
  Archive,
  BookOpen,
  Box,
  CalendarClock,
  ChevronDown,
  Clock3,
  ExternalLink,
  Inbox,
  Layers3,
  LayoutDashboard,
  LogOut,
  Menu,
  Pause,
  Plus,
  Server,
  Workflow as FlowIcon,
  X,
} from "lucide-react";
import {
  pages,
  current,
  route,
  useData,
  type Bucket,
  type Workflow,
  type Run,
} from "./data";
import { Analytics } from "./Analytics";
import { Runs } from "./Runs";
import { Login, Trigger, Guide } from "./Forms";
import { Modal, Notice, Select } from "./ui";
import { RunDetail } from "./RunDetail";
import { Schedules, Workers, Workflows, ArchiveList } from "./Resources";

const icons = [
  LayoutDashboard,
  FlowIcon,
  Layers3,
  CalendarClock,
  Server,
  Inbox,
  Archive,
];

interface Session {
  dev: boolean;
  role: "viewer" | "operator";
  tenant: string;
}
function Console({ dev, role, tenant }: Session) {
  const writable = role === "operator";
  const label = dev
    ? "Development"
    : tenant === "default"
      ? "Production"
      : tenant;
  const [{ page, params }, setPage] = useState(current);
  const [menu, setMenu] = useState(false);
  const [modal, show] = useState("");
  const [initial, setInitial] = useState("");
  const [hours, period] = useState("24");
  const [live, toggle] = useState(true);
  const interval = live ? 5000 : 0;
  const overview = page === "Overview";
  const { data: workflows = [], error } = useData<Workflow[]>(
    "workflows",
    15000,
  );
  const stats = useData<Bucket[]>(
    overview ? "stats?hours=" + hours : null,
    live ? 10000 : 0,
  );
  const { data: dead } = useData<Run[]>("runs?status=dead&limit=100", 15000);
  const run = params.get("id");
  const flow = params.get("workflow") ?? "";
  function start(name = "") {
    setInitial(name);
    show("trigger");
  }
  useEffect(() => {
    const update = () => {
      setPage(current());
      setMenu(false);
    };
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  useEffect(() => {
    document.title = page + " · Relay";
    if (!run) window.scrollTo(0, 0);
  }, [page]);
  function close() {
    show("");
  }
  function hideRun() {
    params.delete("id");
    location.hash = route(page) + (params.size ? "?" + params : "");
  }
  return (
    <>
      {menu && (
        <button
          className="shade"
          aria-label="Dismiss menu"
          onClick={() => setMenu(false)}
        />
      )}
      <aside className={menu ? "visible" : ""}>
        <a className="brand" href="#/overview" onClick={() => setMenu(false)}>
          <img src="/relay.svg" alt="" />
          Relay
        </a>
        <button className="workspace" onClick={() => show("connection")}>
          <Box size={17} />
          <span className="truncate">{label}</span>
          <ChevronDown size={15} />
        </button>
        <nav>
          {pages.map((p, i) => {
            const Icon = icons[i]!;
            return (
              <a
                href={route(p)}
                key={p}
                aria-current={page === p ? "page" : undefined}
                onClick={() => setMenu(false)}
              >
                <Icon size={18} />
                {p}
                {p === "Dead letters" && !!dead?.length && (
                  <span className="count">
                    {dead.length === 100 ? "99+" : dead.length}
                  </span>
                )}
              </a>
            );
          })}
        </nav>
        <div className="bottom">
          <button onClick={() => show("docs")}>
            <BookOpen size={17} />
            Documentation
            <ExternalLink size={13} />
          </button>
          <div className={"system" + (error ? " offline" : "")}>
            <i />
            {error ? "Connection lost" : "API connected"}
          </div>
        </div>
      </aside>
      <main>
        <div className="container">
          <header>
            <button
              className="icon mobile"
              aria-label="Menu"
              onClick={() => setMenu(!menu)}
            >
              {menu ? <X /> : <Menu />}
            </button>
            <h1>{page}</h1>
            {(overview || page === "Runs" || page === "Dead letters") && (
              <button
                className={"live" + (!live ? " paused" : "")}
                title={
                  live ? "Pause automatic refresh" : "Resume automatic refresh"
                }
                onClick={() => toggle(!live)}
              >
                {live ? <i /> : <Pause size={11} />}
                {live ? "Live" : "Paused"}
              </button>
            )}
            <div className="toolbar">
              {overview && (
                <Select
                  value={hours}
                  label="Time range"
                  change={period}
                  icon={<Clock3 size={15} />}
                  options={{
                    "1": "Last hour",
                    "6": "Last 6 hours",
                    "24": "Last 24 hours",
                    "168": "Last 7 days",
                    "720": "Last 30 days",
                  }}
                />
              )}
              {!writable ? (
                <span className="live paused">Read only</span>
              ) : page === "Schedules" ? (
                <button
                  className="btn primary"
                  onClick={() => show("schedule")}
                >
                  <Plus size={17} />
                  Create schedule
                </button>
              ) : (
                <button className="btn primary" onClick={() => start(flow)}>
                  <Plus size={18} />
                  Trigger run
                </button>
              )}
            </div>
          </header>
          <Notice error={error || stats.error} />
          {overview && <Analytics rows={stats.data ?? []} hours={+hours} />}
          {(overview || page === "Runs" || page === "Dead letters") && (
            <Runs
              key={page + flow}
              page={page}
              flow={flow}
              hours={+hours}
              workflows={workflows}
              interval={interval}
            />
          )}
          {page === "Workflows" && (
            <Workflows
              workflows={workflows}
              start={writable ? start : undefined}
            />
          )}
          {page === "Schedules" && <Schedules writable={writable} />}
          {page === "Workers" && <Workers />}
          {page === "Archive" && <ArchiveList />}
        </div>
      </main>
      {run && (
        <RunDetail writable={writable} key={run} id={run} close={hideRun} />
      )}
      {(modal === "trigger" || modal === "schedule") && (
        <Trigger
          initial={initial}
          workflows={workflows}
          schedule={modal === "schedule"}
          close={close}
        />
      )}
      {modal === "docs" && <Guide close={close} />}
      {modal === "connection" && (
        <Modal title="Connection" close={close}>
          <div className="content guide">
            <h3>
              <Activity size={16} /> <span className="truncate">{label}</span>
            </h3>
            <p>
              {dev
                ? "Development mode allows unauthenticated requests. Only use it in a private, isolated environment."
                : "Workspace " + tenant + " · " + role + " access"}
            </p>
            <pre>{location.origin}/v1</pre>
            {!dev && (
              <button
                className="btn"
                onClick={() => {
                  sessionStorage.removeItem("relay-token");
                  location.reload();
                }}
              >
                <LogOut size={16} />
                Disconnect
              </button>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}

function App() {
  const [login, set] = useState(false);
  useEffect(() => {
    const auth = () => set(true);
    window.addEventListener("relay-login", auth);
    return () => window.removeEventListener("relay-login", auth);
  }, []);
  const info = useData<Session>(login ? null : "info", 0);
  if (login) return <Login done={() => set(false)} />;
  if (!info.data)
    return (
      <div className="login">
        <Notice error={info.error} />
        {info.error ? (
          <button className="btn" onClick={() => location.reload()}>
            Reconnect
          </button>
        ) : (
          "Connecting…"
        )}
      </div>
    );
  return <Console {...info.data} />;
}
createRoot(document.getElementById("root")!).render(<App />);
