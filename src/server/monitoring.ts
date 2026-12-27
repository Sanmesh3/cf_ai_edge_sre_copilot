// Pure rules: one HTTP check into a monitor status, the monitor's next state,
// a backoff delay and a one-line verdict for the LLM, plus the rate limiter's
// sliding window and the short-lived check cache. No I/O, so they are easy to
// unit test. The agent and the RateLimiter Durable Object only wire them up.

import { LIMITS, type Incident, type Monitor, type MonitorStatus } from "../shared/types";
import { EDGE_ERRORS, type HttpCheckResult } from "./diagnostics";
import { normalizeTarget } from "./validate";

export const SLOW_MS = 2000;
/** Lets a monitor run when the minute alarm fires slightly early. */
export const DUE_TOLERANCE_MS = 15_000;
/** Failures closer together than this are the same blip and count once. */
export const MIN_FAILURE_GAP_MS = 30_000;

/**
 * Whether a check result means the host is down: no HTTP response, or a
 * server error. A 4xx means the server is up and rejected this request, which
 * is what verdict() tells the chat model too.
 */
export function isOutage(status: number | null): boolean {
  return status === null || status >= 500;
}

export function classify(r: HttpCheckResult): MonitorStatus {
  // A rate-limited probe proves the host is up but tells us nothing else,
  // so it gets its own status instead of counting as a failure.
  if (r.throttled) return "limited";
  if (!r.ok) return isOutage(r.status) ? "down" : "degraded";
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

/** Whether a monitor should be checked on this round of the minute alarm. */
export function isDue(m: Monitor, now: number): boolean {
  const intervalPassed =
    m.lastCheckedAt === null || now - m.lastCheckedAt >= m.intervalMinutes * 60_000 - DUE_TOLERANCE_MS;
  // Hosts that rate-limited us wait out their backoff first.
  const backoffOver = !m.backoffUntil || now >= m.backoffUntil - DUE_TOLERANCE_MS;
  return intervalPassed && backoffOver;
}

/** What the agent has to do after a check, beyond saving the new state. */
export type MonitorEvent =
  /** First rate-limited check in a row: warn once, then back off quietly. */
  | { kind: "rate-limited"; waitMs: number }
  /** Just reached the failure threshold: alert and investigate. */
  | { kind: "down"; failures: number; reason: string }
  /** The server is up but started rejecting the request (a 4xx, or a redirect we won't follow). */
  | { kind: "rejected"; reason: string }
  /** Was past the failure threshold and now answers again. */
  | { kind: "recovered"; downSince: number | null; upAt: number };

/**
 * A monitor's state after one check, and the event it triggers, if any.
 *
 * A rate-limited check proves the host is up but measured nothing. It breaks a
 * run of failures, and it ends the downtime of an outage, but the outage stays
 * open until a check gets a normal answer.
 */
export function applyCheck(monitor: Monitor, r: HttpCheckResult): { monitor: Monitor; event: MonitorEvent | null } {
  // Two checks can overlap. The older one says nothing new.
  if (monitor.lastCheckedAt !== null && r.checkedAt < monitor.lastCheckedAt) return { monitor, event: null };

  const status = classify(r);
  const wasDown = monitor.consecutiveFailures >= LIMITS.failuresBeforeIncident;
  const seen = {
    lastCheckedAt: r.checkedAt,
    lastStatus: status,
    lastHttpStatus: r.status,
    lastLatencyMs: r.latencyMs,
    lastColo: r.colo
  };

  if (status === "limited") {
    const streak = (monitor.limitedStreak ?? 0) + 1;
    const waitMs = backoffMs(monitor.intervalMinutes, streak, r.retryAfterSeconds);
    return {
      monitor: {
        ...monitor,
        ...seen,
        lastError: null,
        limitedStreak: streak,
        backoffUntil: r.checkedAt + waitMs,
        investigationPending: false,
        ...(wasDown
          ? { answeredAt: monitor.answeredAt ?? r.checkedAt }
          : { consecutiveFailures: 0, downSince: null, lastFailureAt: null })
      },
      event: streak === 1 ? { kind: "rate-limited", waitMs } : null
    };
  }

  const down = status === "down";
  // Failing again after it had answered is a new outage, not more of the last one.
  const continues = !monitor.answeredAt;
  const before = continues ? monitor.consecutiveFailures : 0;
  const sameBlip =
    before > 0 && monitor.lastFailureAt != null && r.checkedAt - monitor.lastFailureAt < MIN_FAILURE_GAP_MS;
  const failures = !down ? 0 : sameBlip ? before : before + 1;
  const next: Monitor = {
    ...monitor,
    ...seen,
    lastError: r.error ?? null,
    consecutiveFailures: failures,
    downSince: down ? ((continues ? monitor.downSince : null) ?? r.checkedAt) : null,
    lastFailureAt: !down ? null : sameBlip ? monitor.lastFailureAt : r.checkedAt,
    answeredAt: null,
    investigationPending: down ? (monitor.investigationPending ?? false) : false,
    limitedStreak: 0,
    backoffUntil: null
  };
  if (failures === LIMITS.failuresBeforeIncident && !sameBlip) {
    return { monitor: next, event: { kind: "down", failures, reason: r.error ?? `HTTP ${r.status}` } };
  }
  if (wasDown && !down) {
    const upAt = monitor.answeredAt ?? r.checkedAt;
    return { monitor: next, event: { kind: "recovered", downSince: monitor.downSince ?? null, upAt } };
  }
  // Warn once when an endpoint starts returning a 4xx, not on every check.
  const rejectedBefore =
    monitor.lastHttpStatus !== null && monitor.lastHttpStatus >= 300 && monitor.lastStatus === "degraded";
  if (status === "degraded" && !r.ok && !rejectedBefore) {
    return { monitor: next, event: { kind: "rejected", reason: r.error ?? `HTTP ${r.status}` } };
  }
  return { monitor: next, event: null };
}

/**
 * What to do about investigating an outage that began at `downSince`:
 * - "covered": an incident opened during this outage already handles it.
 * - "wait": an investigation from before the outage is still running for this
 *   URL. It may have seen a healthy host, so decide once it finishes.
 * - "cooldown": a monitor already had this URL investigated a short while ago.
 * - "failed": the investigations of this outage failed too often to try again.
 * - "start": nothing covers it. Older incidents that nobody closed don't count.
 */
export function outageAction(
  incidents: Incident[],
  url: string,
  downSince: number,
  now: number
): "covered" | "wait" | "cooldown" | "failed" | "start" {
  const same = incidents.filter((i) => i.url === url);
  const good = same.filter((i) => i.status !== "failed");
  if (good.some((i) => i.openedAt >= downSince)) return "covered";
  if (good.some((i) => i.status === "investigating")) return "wait";
  const recent = now - LIMITS.investigationCooldownMinutes * 60_000;
  if (good.some((i) => i.source === "monitor" && i.openedAt > recent)) return "cooldown";
  const failed = same.filter((i) => i.status === "failed" && i.openedAt >= downSince);
  return failed.length >= LIMITS.maxInvestigationAttempts ? "failed" : "start";
}

/**
 * The monitors a user could mean by `input`: the exact URL, else the same
 * host and path on either scheme, else, for a bare host, every monitor on
 * exactly that host. "example.com" never matches "api.example.com".
 */
export function findMonitors(monitors: Monitor[], input: string): Monitor[] {
  const target = normalizeTarget(input);
  if (!target.ok) return [];
  const { url } = target;
  const exact = monitors.filter((m) => m.url === url.toString());
  if (exact.length) return exact;
  const withoutScheme = (u: URL) => u.host + u.pathname + u.search;
  const same = monitors.filter((m) => withoutScheme(new URL(m.url)) === withoutScheme(url));
  if (same.length || url.pathname !== "/" || url.search) return same;
  return monitors.filter((m) => new URL(m.url).hostname === url.hostname);
}

/**
 * Whether the user's message names hosts, but not this one. The model sees
 * the watch list, so asked to stop "example.com" it may pass the watched
 * "www.example.com" instead. "Stop it" or "yes" names no host, so it passes.
 */
export function namesOtherHost(userText: string, hostname: string): boolean {
  const named: string[] = userText.toLowerCase().match(/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:xn--[a-z0-9-]+|[a-z]{2,})/g) ?? [];
  return named.length > 0 && !named.includes(hostname);
}

/**
 * Recent HTTP check results by URL. Chat reuses a result from the last few
 * seconds when the model asks for the same URL twice, instead of probing the
 * site again. Holds at most `maxSize` URLs, dropping the oldest first.
 */
export class RecentResults<T extends { checkedAt: number }> {
  #items = new Map<string, T>();

  constructor(
    private readonly maxAgeMs: number,
    private readonly maxSize: number
  ) {}

  get(key: string, now: number): T | undefined {
    const item = this.#items.get(key);
    return item && now - item.checkedAt < this.maxAgeMs ? item : undefined;
  }

  set(key: string, value: T) {
    this.#items.delete(key); // re-insert so it counts as the newest
    this.#items.set(key, value);
    if (this.#items.size > this.maxSize) this.#items.delete(this.#items.keys().next().value!);
  }

  get size() {
    return this.#items.size;
  }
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
  if (EDGE_ERRORS[r.status]) {
    return `DOWN. Cloudflare's network got no valid answer: ${EDGE_ERRORS[r.status]} (reported as HTTP ${r.status}).`;
  }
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
