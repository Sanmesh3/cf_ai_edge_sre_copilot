import { describe, expect, it } from "vitest";
import {
  applyCheck,
  backoffMs,
  classify,
  isDue,
  RecentResults,
  slidingWindow,
  verdict
} from "../src/server/monitoring";
import { LIMITS, type Monitor } from "../src/shared/types";
import { checkResult as result, monitorFixture as monitor } from "./helpers";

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

describe("isDue", () => {
  const min = 60_000;
  it("checks a new monitor right away", () => {
    expect(isDue(monitor(), 0)).toBe(true);
  });
  it("waits for the interval, with a little slack for an early alarm", () => {
    const m = monitor({ intervalMinutes: 5, lastCheckedAt: 0 });
    expect(isDue(m, 4 * min)).toBe(false);
    expect(isDue(m, 5 * min - 10_000)).toBe(true);
  });
  it("waits out a rate-limit backoff even when the interval has passed", () => {
    const m = monitor({ intervalMinutes: 1, lastCheckedAt: 0, backoffUntil: 20 * min });
    expect(isDue(m, 5 * min)).toBe(false);
    expect(isDue(m, 20 * min - 10_000)).toBe(true);
  });
});

describe("applyCheck", () => {
  const min = 60_000;
  /** Feeds checks to a monitor in order, a minute apart. */
  function run(start: Monitor, checks: ReturnType<typeof result>[]) {
    let m = start;
    return checks.map((c, i) => {
      const out = applyCheck(m, { ...c, checkedAt: i * min });
      m = out.monitor;
      return out;
    });
  }

  it("doesn't count a 429 as a failure, and lets it break a run of failures", () => {
    const [out] = run(monitor({ consecutiveFailures: 1 }), [result(429)]);
    expect(out.monitor.lastStatus).toBe("limited");
    expect(out.monitor.consecutiveFailures).toBe(0);
    expect(out.monitor.lastError).toBeNull();
    expect(out.event).toEqual({ kind: "rate-limited", waitMs: 10 * min });
    expect(out.monitor.backoffUntil).toBe(10 * min);
  });

  it("backs off further on each 429 in a row, without repeating the warning", () => {
    const outs = run(monitor({ intervalMinutes: 5 }), [result(429), result(429), result(429)]);
    expect(outs.map((o) => o.event?.kind ?? null)).toEqual(["rate-limited", null, null]);
    expect(outs.map((o) => o.monitor.limitedStreak)).toEqual([1, 2, 3]);
    expect(outs.map((o, i) => o.monitor.backoffUntil! - i * min)).toEqual([10 * min, 20 * min, 40 * min]);
  });

  it("waits at least as long as Retry-After asks", () => {
    const [out] = run(monitor({ intervalMinutes: 1 }), [result(429, { retryAfterSeconds: 1800 })]);
    expect(out.event).toEqual({ kind: "rate-limited", waitMs: 30 * min });
  });

  it("clears the backoff once the host answers normally", () => {
    const [, out] = run(monitor(), [result(429), result(200)]);
    expect(out.monitor).toMatchObject({ lastStatus: "up", limitedStreak: 0, backoffUntil: null });
    expect(out.event).toBeNull();
  });

  it("opens an incident on the second failure in a row, and only then", () => {
    const outs = run(monitor(), [result(503), result(503), result(503)]);
    expect(outs.map((o) => o.monitor.consecutiveFailures)).toEqual([1, 2, 3]);
    expect(outs.map((o) => o.event)).toEqual([
      null,
      { kind: "down", failures: LIMITS.failuresBeforeIncident, reason: "HTTP 503" },
      null
    ]);
  });

  it("gives the network error as the reason when there was no response", () => {
    const failed = result(null, { error: "Request timed out after 8000 ms" });
    const [, out] = run(monitor(), [failed, failed]);
    expect(out.event).toMatchObject({ kind: "down", reason: "Request timed out after 8000 ms" });
    expect(out.monitor.lastError).toBe("Request timed out after 8000 ms");
  });

  it("reports a recovery when a down host answers again", () => {
    const [out] = run(monitor({ consecutiveFailures: 2, downSince: 5 }), [result(200)]);
    expect(out.event).toEqual({ kind: "recovered", downSince: 5, upAt: 0 });
    expect(out.monitor.downSince).toBeNull();
    expect(out.monitor.consecutiveFailures).toBe(0);
  });

  it("doesn't call a down host recovered just because it sent a 429", () => {
    const outs = run(monitor({ consecutiveFailures: 2 }), [result(429), result(200)]);
    expect(outs[0].event?.kind).toBe("rate-limited");
    expect(outs[0].monitor.consecutiveFailures).toBe(2);
    expect(outs[1].event).toMatchObject({ kind: "recovered" });
  });

  it("doesn't join failures hours apart into one outage when 429s came between them", () => {
    const outs = run(monitor(), [result(503), result(429), result(429), result(503)]);
    expect(outs[3].event).toBeNull();
    expect(outs[3].monitor).toMatchObject({ consecutiveFailures: 1, downSince: 3 * min });
  });

  it("starts a new outage when a host answers with a 429 and then fails again", () => {
    const outs = run(monitor(), [result(503), result(503), result(429), result(503), result(503)]);
    expect(outs.map((o) => o.event?.kind ?? null)).toEqual([null, "down", "rate-limited", null, "down"]);
    expect(outs[4].monitor.downSince).toBe(3 * min);
  });

  it("ignores a result older than the last one", () => {
    const m = monitor({ lastCheckedAt: 5000, lastStatus: "up" });
    expect(applyCheck(m, result(null, { checkedAt: 4000 }))).toEqual({ monitor: m, event: null });
  });

  it("marks slow answers degraded, not failed", () => {
    const [out] = run(monitor(), [result(200, { latencyMs: 2500 })]);
    expect(out.monitor).toMatchObject({ lastStatus: "degraded", consecutiveFailures: 0 });
    expect(out.event).toBeNull();
  });
});

describe("RecentResults", () => {
  it("reuses a result only while it is fresh", () => {
    const cache = new RecentResults<{ checkedAt: number }>(15_000, 50);
    cache.set("https://a.example/", { checkedAt: 0 });
    expect(cache.get("https://a.example/", 14_999)).toBeDefined();
    expect(cache.get("https://a.example/", 15_000)).toBeUndefined();
    expect(cache.get("https://b.example/", 0)).toBeUndefined();
  });
  it("drops the least recently stored URL when full", () => {
    const cache = new RecentResults<{ checkedAt: number }>(15_000, 2);
    cache.set("a", { checkedAt: 0 });
    cache.set("b", { checkedAt: 0 });
    cache.set("a", { checkedAt: 1 }); // a is now the newest
    cache.set("c", { checkedAt: 2 });
    expect(cache.size).toBe(2);
    expect(cache.get("b", 2)).toBeUndefined();
    expect(cache.get("a", 2)).toEqual({ checkedAt: 1 });
  });
});
