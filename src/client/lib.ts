import { useEffect, useState } from "react";

const SESSION_KEY = "edge-sre-copilot:session";

/** Each browser gets its own agent instance (Durable Object), keyed by this ID. */
export function loadSessionId(): string {
  const existing = localStorage.getItem(SESSION_KEY);
  if (existing) return existing;
  const id = crypto.randomUUID();
  localStorage.setItem(SESSION_KEY, id);
  return id;
}

export function resetSessionId(): string {
  const id = crypto.randomUUID();
  localStorage.setItem(SESSION_KEY, id);
  return id;
}

/** Re-renders every `ms` so relative timestamps stay fresh. */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function ago(ts: number | null, now: number): string {
  if (ts === null) return "never";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return `${h}h ago`;
}

/** The Cloudflare data center this browser reaches, e.g. "SJC". Null until known. */
export function useNearestColo(): string | null {
  const [colo, setColo] = useState<string | null>(null);
  useEffect(() => {
    fetch("/healthz")
      .then((r) => r.json() as Promise<{ colo?: string | null }>)
      .then((d) => setColo(d.colo ?? null))
      .catch(() => {});
  }, []);
  return colo;
}

export function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname === "/" ? u.host : `${u.host}${u.pathname}`;
  } catch {
    return url;
  }
}

/** Whether a scroll container is at, or almost at, its end. */
export function nearBottom(
  el: { scrollTop: number; clientHeight: number; scrollHeight: number },
  slack = 80
): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= slack;
}

export function cx(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}
