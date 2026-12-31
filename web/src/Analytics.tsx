import {
  Activity,
  CheckCircle2,
  CircleX,
  Timer,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { duration, number, type Bucket } from "./data";

const colors = ["teal", "blue", "red", "gray"];
const labels = ["Completed", "Recovered", "Failed", "Other"];
function measure(rows: Bucket[]) {
  const data = Array.from({ length: 72 }, () => ({
    total: 0,
    ms: 0,
    values: [0, 0, 0, 0],
  }));
  for (const r of rows) {
    const point = data[r.slot]!;
    point.total += r.count;
    if (r.status === "completed") {
      point.values[0]! += r.count - r.retried;
      point.values[1]! += r.retried;
      point.ms += r.durationMs;
    } else if (r.status === "dead") point.values[2]! += r.count;
    else point.values[3]! += r.count;
  }
  return data;
}
type Point = ReturnType<typeof measure>[number];
const metrics = (points: Point[]) => {
  let total = 0,
    ms = 0,
    success = 0,
    failed = 0;
  for (const p of points) {
    total += p.total;
    ms += p.ms;
    success += p.values[0]! + p.values[1]!;
    failed += p.values[2]!;
  }
  return [
    total,
    success + failed ? (100 * success) / (success + failed) : 0,
    success ? ms / success : 0,
    failed,
  ] as const;
};

function Spark({ values, color }: { values: number[]; color: string }) {
  const min = Math.min(...values),
    max = Math.max(...values);
  const path = values
    .map(
      (v, i) =>
        (i === 0 ? "M" : "L") +
        i * 4 +
        "," +
        (34 - (30 * (v - min)) / (max - min || 1)),
    )
    .join(" ");
  return (
    <svg
      className={"spark " + color}
      viewBox="0 0 140 42"
      preserveAspectRatio="none"
      aria-hidden
    >
      <defs>
        <linearGradient id={color} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity=".24" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={path + " V42 H0Z"} fill={"url(#" + color + ")"} />
      <path
        d={path}
        stroke="currentColor"
        strokeWidth="1.65"
        fill="none"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

function Cards({ data }: { data: Point[] }) {
  const [total, rate, avg, dead] = metrics(data);
  const groups = Array.from({ length: 36 }, (_, i) =>
    metrics(data.slice(i * 2, i * 2 + 2)),
  );
  const cards: [string, string, LucideIcon, string, string][] = [
    [
      "Total runs",
      number(total),
      Activity,
      "teal",
      "All runs created in the selected period",
    ],
    [
      "Success rate",
      total ? rate.toFixed(2) + "%" : "—",
      CheckCircle2,
      "blue",
      "Completed divided by completed and failed runs",
    ],
    [
      "Avg. duration",
      avg ? duration(avg) : "—",
      Timer,
      "purple",
      "Time from first claim to completion, including sleeps",
    ],
    [
      "Failed runs",
      number(dead),
      CircleX,
      "red",
      "Runs currently in the dead-letter queue",
    ],
  ];
  return (
    <section className="metrics">
      {cards.map(([title, value, Icon, color, hint], i) => (
        <div className="card stat" key={title} title={hint}>
          <div>
            <Icon className={color} size={17} />
            {title}
          </div>
          <strong>{value}</strong>
          <Spark values={groups.map((g) => g[i]!)} color={color} />
        </div>
      ))}
    </section>
  );
}

function when(hours: number, percent: number) {
  const d = new Date(Date.now() - 3600000 * hours * (1 - percent));
  return hours > 24
    ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : d.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
}
export function Analytics({ rows, hours }: { rows: Bucket[]; hours: number }) {
  const data = measure(rows);
  const [hover, setHover] = useState<number | null>(null);
  const [hidden, setHidden] = useState<number[]>([]);
  const peak = Math.max(
    ...data.map((d) =>
      d.values.reduce((sum, v, i) => sum + (hidden.includes(i) ? 0 : v), 0),
    ),
  );
  const unit = Math.pow(10, Math.floor(Math.log10(Math.max(peak / 4, 1))));
  const ceiling = Math.max(4, Math.ceil(peak / 4 / unit) * unit * 4);
  const active = hover !== null ? data[hover] : null;
  return (
    <>
      <Cards data={data} />
      <section className="card activity">
        <div className="section-title">
          <h2>Run activity</h2>
          <div className="legend">
            {labels.map((label, i) => (
              <button
                key={label}
                className={hidden.includes(i) ? "dim" : ""}
                aria-pressed={!hidden.includes(i)}
                onClick={() =>
                  setHidden(
                    hidden.includes(i)
                      ? hidden.filter((x) => x !== i)
                      : [...hidden, i],
                  )
                }
              >
                <i className={colors[i]} />
                {label}
              </button>
            ))}
          </div>
        </div>
        <div
          className="plot"
          role="img"
          aria-label={"Workflow runs over the last " + hours + " hours"}
        >
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="gridline" style={{ bottom: 25 * i + "%" }}>
              <span>{number((i * ceiling) / 4)}</span>
            </div>
          ))}
          <div className="bars" onMouseLeave={() => setHover(null)}>
            {data.map((p, i) => (
              <div
                key={i}
                className={
                  "bar" + (hover === null || i === hover ? "" : " faded")
                }
                onMouseEnter={() => setHover(i)}
              >
                {p.values.map(
                  (n, j) =>
                    n > 0 &&
                    !hidden.includes(j) && (
                      <div
                        key={j}
                        className={colors[j]}
                        style={{ height: (n * 100) / ceiling + "%" }}
                      />
                    ),
                )}
              </div>
            ))}
          </div>
          {!data.some((d) => d.total > 0) && (
            <div className="no-activity">No runs in this period</div>
          )}
          {active && hover !== null && (
            <div
              className="tooltip"
              style={{
                left: Math.min((hover / 72) * 100, 100) + "%",
                transform: hover > 36 ? "translateX(-104%)" : "translateX(6%)",
              }}
            >
              <strong>
                {when(hours, hover / 72)} – {when(hours, (hover + 1) / 72)}
              </strong>
              {labels.map((l, j) => (
                <div key={l}>
                  <i className={colors[j]} />
                  {l}
                  <b>{active.values[j]}</b>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="axis">
          {Array.from({ length: 9 }, (_, i) => (
            <span key={i}>{i === 8 ? "Now" : when(hours, i / 8)}</span>
          ))}
        </div>
      </section>
    </>
  );
}
