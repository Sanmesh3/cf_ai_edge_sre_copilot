// Pure rules: one HTTP check into a monitor status, a backoff delay and a
// one-line verdict for the LLM, plus the rate limiter's sliding window.
// No I/O, so they are easy to unit test.

import type { MonitorStatus } from "../shared/types";
import type { HttpCheckResult } from "./diagnostics";

export const SLOW_MS = 2000;

export function classify(r: HttpCheckResult): MonitorStatus {
  // A rate-limited probe proves the host is up but tells us nothing else,
  // so it gets its own status instead of counting as a failure.
  if (r.throttled) return "limited";
  if (!r.ok) return "down";
  return r.latencyMs >= SLOW_MS ? "degraded" : "up";
}

/**
 * How long to leave a host alone after it rate-limited the monitor: the
 * monitor's interval doubled for each limited check in a row, never sooner
 * than the server's Retry-After, never longer than an hour.
 */
export function backoffMs(intervalMinutes: number, streak: number, retryAfterSeconds: number | null): number {
  const doubled = intervalMinutes * 60_000 * 2 ** Math.min(Math.max(streak, 1), 6);
  return Math.min(60 * 60_000, Math.max((retryAfterSeconds ?? 0) * 1000, doubled));
}

/** A plain verdict for the chat model, so it can't read "HTTP 429" as "down". */
export function verdict(r: HttpCheckResult): string {
  if (r.throttled) {
    const what = r.status === 429 ? "HTTP 429 Too Many Requests" : `HTTP ${r.status} bot challenge`;
    const wait = r.retryAfterSeconds ? ` It asked for a ${r.retryAfterSeconds} s pause.` : "";
    return `UP. The server answered but refused this automated probe (${what}). That is rate limiting, not an outage.${wait}`;
  }
  if (r.ok) {
    return r.latencyMs >= SLOW_MS
      ? `UP but slow: HTTP ${r.status} in ${r.latencyMs} ms.`
      : `UP. HTTP ${r.status} in ${r.latencyMs} ms.`;
  }
  if (r.status === null) return `DOWN. No HTTP response: ${r.error ?? "connection failed"}.`;
  if (r.error) return `REACHABLE, but the check stopped: ${r.error}`;
  if (r.status >= 500) return `DOWN. The server answered with HTTP ${r.status}, a server error.`;
  return `REACHABLE, but this URL returned HTTP ${r.status}. The server is up and rejected the request (path, auth or access rules).`;
}

export interface LimitResult {
  ok: boolean;
  /** When not ok: seconds until the oldest hit leaves the window. */
  retryAfterSeconds: number;
}

/**
 * Sliding-window log: allow a hit if fewer than `limit` hits landed in the
 * last `periodMs`. Rejected attempts aren't recorded, so a client that keeps
 * retrying gets back in as soon as its old hits age out. Pure, for testing.
 */
export function slidingWindow(
  hits: number[],
  now: number,
  limit: number,
  periodMs: number
): { hits: number[]; result: LimitResult } {
  const recent = hits.filter((t) => now - t < periodMs);
  if (recent.length >= limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((recent[0] + periodMs - now) / 1000));
    return { hits: recent, result: { ok: false, retryAfterSeconds } };
  }
  return { hits: [...recent, now], result: { ok: true, retryAfterSeconds: 0 } };
}
