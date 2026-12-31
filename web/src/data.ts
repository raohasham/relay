import { useEffect, useState } from "react";
import type { Run, Status, Detail } from "@relay/workflow";
export type { Run, Status, Detail };

export interface Workflow {
  name: string;
  workers: number;
  total: number;
  dead: number;
  last: string | null;
}
export interface Schedule {
  id: string;
  workflow: string;
  expression: string;
  input: unknown;
  maxAttempts: number;
  nextAt: string;
}
export interface Worker {
  id: string;
  concurrency: number;
  active: number;
  workflows: string[];
  seenAt: string;
}
export interface Bucket {
  slot: number;
  count: number;
  status: Status;
  retried: number;
  durationMs: number;
}
export const pages = [
  "Overview",
  "Workflows",
  "Runs",
  "Schedules",
  "Workers",
  "Dead letters",
  "Archive",
] as const;
export type Page = (typeof pages)[number];
export const route = (p: Page) => "#/" + p.toLowerCase().replace(" ", "-");
export function current() {
  const [page, query] = location.hash.split("?");
  return {
    page: pages.find((p) => route(p) === page) ?? "Overview",
    params: new URLSearchParams(query),
  };
}
export async function api<T>(
  path: string,
  data?: unknown,
  method?: string,
  signal?: AbortSignal,
): Promise<T> {
  const token = sessionStorage.getItem("relay-token");
  const res = await fetch("/v1/" + path, {
    method: method ?? (data === undefined ? "GET" : "POST"),
    body: data === undefined ? undefined : JSON.stringify(data),
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    signal,
  });
  if (res.status === 401) {
    window.dispatchEvent(new Event("relay-login"));
    throw Error("A valid operator token is required.");
  }
  if (!res.ok)
    throw Error(
      (await res.json().catch(() => null))?.error ?? "Relay is unavailable",
    );
  return res.status === 204 ? (undefined as T) : await res.json();
}
export function useData<T>(path: string | null, interval = 5000) {
  const [state, set] = useState<{ path: string; data?: T; error?: string }>({
    path: "",
  });
  useEffect(() => {
    if (!path) return;
    let controller: AbortController | undefined, timer: number;
    const refresh = async () => {
      window.clearTimeout(timer);
      controller?.abort();
      const c = (controller = new AbortController());
      if (!document.hidden) {
        try {
          const data = await api<T>(
            path,
            undefined,
            undefined,
            AbortSignal.any([c.signal, AbortSignal.timeout(15000)]),
          );
          if (!c.signal.aborted) set({ path, data });
        } catch (e) {
          if (!c.signal.aborted)
            set((prev) => ({
              path,
              data: prev.path === path ? prev.data : undefined,
              error: (e as Error).message,
            }));
        }
      }
      if (!c.signal.aborted && interval)
        timer = window.setTimeout(refresh, interval);
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("relay-refresh", refresh);
    return () => {
      controller?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("relay-refresh", refresh);
    };
  }, [path, interval]);
  return state.path === path ? state : { data: undefined, error: undefined };
}
export function refresh() {
  window.dispatchEvent(new Event("relay-refresh"));
}
export function duration(ms: number) {
  if (ms < 1000) return Math.max(0, Math.round(ms)) + "ms";
  if (ms < 60000) return (ms / 1000).toFixed(2) + "s";
  if (ms < 3600000)
    return Math.floor(ms / 60000) + "m " + Math.floor((ms / 1000) % 60) + "s";
  return Math.floor(ms / 3600000) + "h " + Math.floor((ms / 60000) % 60) + "m";
}
export function age(value: string) {
  const seconds = Math.max(
    0,
    Math.round((Date.now() - Date.parse(value)) / 1000),
  );
  if (seconds < 2) return "Just now";
  if (seconds < 60) return seconds + "s ago";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m ago";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "h ago";
  return Math.floor(seconds / 86400) + "d ago";
}
export const date = (s: string) => new Date(s).toLocaleString();
export const number = (n: number) => n.toLocaleString("en-US");
