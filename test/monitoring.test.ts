import { describe, expect, it } from "vitest";
import type { HttpCheckResult } from "../src/server/diagnostics";
import { backoffMs, classify, slidingWindow, verdict } from "../src/server/monitoring";

const result = (status: number | null, extra: Partial<HttpCheckResult> = {}): HttpCheckResult => ({
  url: "https://www.google.com/",
  finalUrl: "https://www.google.com/",
  ok: status !== null && status >= 200 && status < 400,
  status,
  latencyMs: 80,
  redirects: [],
  headers: {},
  cfRay: null,
  colo: "LAX",
  reachable: status !== null,
  throttled: status === 429,
  retryAfterSeconds: null,
  checkedAt: 0,
  ...extra
});

describe("classify", () => {
  it("never calls a rate-limited host down", () => {
    expect(classify(result(429))).toBe("limited");
  });
  it("keeps the usual statuses", () => {
    expect(classify(result(200))).toBe("up");
    expect(classify(result(200, { latencyMs: 2500 }))).toBe("degraded");
    expect(classify(result(503))).toBe("down");
    expect(classify(result(null, { error: "timed out" }))).toBe("down");
  });
});

describe("backoffMs", () => {
  const min = 60_000;
  it("doubles the interval per limited check, up to an hour", () => {
    expect(backoffMs(1, 1, null)).toBe(2 * min);
    expect(backoffMs(1, 2, null)).toBe(4 * min);
    expect(backoffMs(5, 3, null)).toBe(40 * min);
    expect(backoffMs(30, 4, null)).toBe(60 * min);
  });
  it("never retries sooner than Retry-After", () => {
    expect(backoffMs(1, 1, 600)).toBe(10 * min);
  });
});

describe("verdict", () => {
  it("tells the model a 429 is not an outage", () => {
    const v = verdict(result(429, { retryAfterSeconds: 60 }));
    expect(v).toMatch(/^UP\./);
    expect(v).toContain("not an outage");
    expect(v).toContain("60 s");
  });
  it("separates server errors, client errors and no response", () => {
    expect(verdict(result(503))).toMatch(/^DOWN\./);
    expect(verdict(result(404))).toMatch(/^REACHABLE/);
    expect(verdict(result(null, { error: "Request timed out" }))).toContain("No HTTP response");
  });
});

describe("slidingWindow", () => {
  const minute = 60_000;
  it("allows up to the limit, then rejects with a retry time", () => {
    let hits: number[] = [];
    const results = [];
    for (let i = 0; i < 4; i++) {
      const out = slidingWindow(hits, 1_000 + i * 1_000, 3, minute);
      hits = out.hits;
      results.push(out.result);
    }
    expect(results.map((r) => r.ok)).toEqual([true, true, true, false]);
    // The oldest hit (t=1s) leaves the window at t=61s; now is t=4s.
    expect(results[3].retryAfterSeconds).toBe(57);
  });
  it("doesn't count rejected attempts, and lets hits age out", () => {
    const full = [0, 10_000, 20_000];
    expect(slidingWindow(full, 30_000, 3, minute).hits).toHaveLength(3);
    expect(slidingWindow(full, 60_001, 3, minute).result.ok).toBe(true);
  });
});
