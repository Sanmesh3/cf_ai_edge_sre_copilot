// Summaries over the SQLite check history.

import { isOutage } from "./monitoring";

export interface CheckRow {
  ts: number;
  ok: number; // SQLite has no boolean type: 1 or 0
  status: number | null;
  latency_ms: number | null;
  colo: string | null;
  error: string | null;
  /** 1 when the host rate-limited the probe. Not a failure, and no usable latency. */
  throttled?: number;
}

export interface CheckSummary {
  /** The lookback window that was queried. */
  windowHours: number;
  /** How much time the stored checks actually span (first to last check). */
  observedMinutes: number;
  checks: number;
  /** Checks the host rate-limited. Left out of uptime and latency. */
  rateLimited: number;
  /** Checks with no response or a server error. */
  failures: number;
  /** Checks the server answered but rejected (4xx). They count as up. */
  rejected: number;
  uptimePct: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  maxLatencyMs: number | null;
  colos: string[];
  lastFailure: { at: string; status: number | null; error: string | null } | null;
}

/** Nearest-rank percentile. Returns null for an empty list. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function summarizeChecks(rows: CheckRow[], windowHours: number): CheckSummary {
  // A rate-limited check proves the host answered but measures nothing useful,
  // so uptime and latency come only from checks that got a real answer.
  const measured = rows.filter((r) => r.throttled !== 1);
  const latencies = measured
    .filter((r) => r.ok === 1 && r.latency_ms !== null)
    .map((r) => r.latency_ms as number);
  const failures = measured.filter((r) => r.ok !== 1 && isOutage(r.status));
  const last = failures.reduce<CheckRow | null>(
    (acc, r) => (acc === null || r.ts > acc.ts ? r : acc),
    null
  );
  const times = rows.map((r) => r.ts);
  return {
    windowHours,
    observedMinutes: rows.length
      ? Math.round((Math.max(...times) - Math.min(...times)) / 60_000)
      : 0,
    checks: rows.length,
    rateLimited: rows.length - measured.length,
    failures: failures.length,
    rejected: measured.filter((r) => r.ok !== 1).length - failures.length,
    uptimePct:
      measured.length === 0
        ? null
        : Math.round(((measured.length - failures.length) / measured.length) * 10_000) / 100,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    maxLatencyMs: latencies.length ? Math.max(...latencies) : null,
    colos: [...new Set(rows.map((r) => r.colo).filter((c): c is string => !!c))],
    lastFailure: last
      ? { at: new Date(last.ts).toISOString(), status: last.status, error: last.error }
      : null
  };
}
