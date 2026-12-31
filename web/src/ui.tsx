import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  CircleX,
  Clock3,
  Copy,
  Database,
  FileBarChart,
  Image,
  Layers,
  LoaderCircle,
  Mail,
  Moon,
  Package,
  RefreshCcw,
  RotateCw,
  Webhook,
  X,
  XCircle,
} from "lucide-react";
import type { Status } from "./data";

export function Flow({ name }: { name: string }) {
  const [Icon, tone] = name.includes("order")
    ? ([Package, "blue"] as const)
    : name.includes("email")
      ? ([Mail, "purple"] as const)
      : name.includes("sync")
        ? ([RefreshCcw, "teal"] as const)
        : name.includes("report")
          ? ([FileBarChart, "gold"] as const)
          : name.includes("image")
            ? ([Image, "pink"] as const)
            : name.includes("webhook")
              ? ([Webhook, "orange"] as const)
              : name.includes("backup")
                ? ([Database, "blue"] as const)
                : ([Layers, "purple"] as const);
  return (
    <span className="flow">
      <span className={"flow-icon " + tone}>
        <Icon size={16} />
      </span>
      <span className="truncate">{name}</span>
    </span>
  );
}

export const statuses = {
  running: ["Running", LoaderCircle, "blue"],
  completed: ["Completed", CheckCircle2, "teal"],
  dead: ["Failed", XCircle, "red"],
  retrying: ["Retrying", RotateCw, "gold"],
  queued: ["Queued", CircleDashed, "gray"],
  scheduled: ["Scheduled", Clock3, "purple"],
  sleeping: ["Sleeping", Moon, "purple"],
  canceled: ["Canceled", CircleX, "gray"],
} as const;
export function Badge({ value }: { value: Status | "failed" }) {
  const [label, Icon, tone] = statuses[value === "failed" ? "dead" : value];
  return (
    <span className={"badge " + tone}>
      <Icon size={13} className={value === "running" ? "rotate" : ""} />
      {label}
    </span>
  );
}
export function Notice({ error }: { error?: string }) {
  return error ? (
    <div role="alert" className="error">
      <AlertCircle size={16} />
      {error}
    </div>
  ) : null;
}
export function Select({
  value,
  change,
  options,
  label,
  icon,
}: {
  value: string;
  change: (s: string) => void;
  options: Record<string, string>;
  label: string;
  icon?: ReactNode;
}) {
  return (
    <label className="btn select">
      {icon}
      {options[value] ?? value}
      <ChevronDown size={14} />
      <select
        aria-label={label}
        value={value}
        onChange={(e) => change(e.target.value)}
      >
        {Object.entries(options).map(([key, v]) => (
          <option key={key} value={key}>
            {v}
          </option>
        ))}
      </select>
    </label>
  );
}
export function CopyID({ id, full = false }: { id: string; full?: boolean }) {
  const [done, set] = useState(false);
  return (
    <button
      className="id mono"
      title={"Copy " + id}
      onClick={async (e) => {
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(id);
          set(true);
          setTimeout(() => set(false), 1500);
        } catch {
          window.prompt("Copy run ID", id);
        }
      }}
    >
      {full ? id : id.slice(0, 8)}
      {done ? <Check size={14} /> : <Copy size={13} />}
    </button>
  );
}

export function Modal({
  title,
  close,
  children,
  drawer = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  drawer?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => {
      el.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className={drawer ? "drawer" : ""}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="modal-inner">
        <div className="modal-title">
          <h2>{title}</h2>
          <button className="icon" aria-label="Close" onClick={close}>
            <X size={20} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
