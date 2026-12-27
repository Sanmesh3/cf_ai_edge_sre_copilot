import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { groupParts } from "../src/client/components/Chat";
import { Markdown } from "../src/client/components/Markdown";
import { monitorStatus } from "../src/client/components/OpsPanel";
import { strip } from "../src/client/components/StripChart";
import { nearBottom } from "../src/client/lib";
import type { CheckRow } from "../src/server/stats";
import { monitorFixture } from "./helpers";

describe("Markdown", () => {
  const html = (md: string) => renderToStaticMarkup(createElement(Markdown, { children: md }));

  it("never loads images, which could call a checked site's server", () => {
    const out = html("![pixel](https://evil.example/p.png?d=secret) **ok**");
    expect(out).not.toContain("<img");
    expect(out).not.toContain("evil.example");
    expect(out).toContain("[image: pixel]");
    expect(out).toContain("<strong>ok</strong>");
  });
});

describe("nearBottom", () => {
  it("is true at the end, false once the reader scrolls up", () => {
    expect(nearBottom({ scrollTop: 1500, clientHeight: 500, scrollHeight: 2000 })).toBe(true);
    expect(nearBottom({ scrollTop: 1450, clientHeight: 500, scrollHeight: 2000 })).toBe(true);
    expect(nearBottom({ scrollTop: 900, clientHeight: 500, scrollHeight: 2000 })).toBe(false);
  });
});

describe("strip chart", () => {
  const row = (status: number | null, latency_ms = 100, throttled = 0): CheckRow => ({
    ts: 0, ok: status === 200 ? 1 : 0, status, latency_ms, colo: null, error: null, throttled
  });

  it("breaks the line at a failed check instead of drawing its timeout as latency", () => {
    const s = strip([row(200), row(200, 200), row(null, 8000), row(200), row(200)]);
    expect(s.lines).toHaveLength(2);
    expect(s.marks).toEqual([{ at: 0.5, tone: "bad" }]);
    expect(s.peakMs).toBe(200);
  });
  it("marks a 4xx and a rate limit differently from a failure", () => {
    expect(strip([row(404), row(429, 50, 1), row(503)]).marks.map((m) => m.tone)).toEqual(["warn", "neutral", "bad"]);
  });
  it("shows the current reading only when the newest check has one", () => {
    expect(strip([row(200), row(200)]).latest).not.toBeNull();
    expect(strip([row(200), row(503)]).latest).toBeNull();
    expect(strip([row(null), row(503)]).peakMs).toBeNull();
  });
});

describe("monitorStatus", () => {
  it("tells a slow site from one that rejects requests", () => {
    const word = (status: number) => monitorStatus(monitorFixture({ lastStatus: "degraded", lastHttpStatus: status }), 0).word;
    expect(word(200)).toBe("Slow");
    expect(word(404)).toBe("Rejecting requests");
  });
  it("doesn't show an old status as current once checks stop arriving", () => {
    const m = monitorFixture({ lastStatus: "up", lastCheckedAt: 0, intervalMinutes: 5 });
    expect(monitorStatus(m, 6 * 60_000).word).toBe("Up");
    expect(monitorStatus(m, 9 * 60_000).word).toBe("Not checked recently");
    // Waiting out a backoff is on purpose.
    expect(monitorStatus({ ...m, lastStatus: "limited", backoffUntil: 30 * 60_000 }, 20 * 60_000).word).toContain("rate limited");
  });
});

describe("groupParts", () => {
  it("puts neighboring checks in one readout, skipping empty parts", () => {
    const tool = (id: string) => ({ type: "tool-dns_lookup", toolCallId: id, state: "input-available", input: {} });
    const text = (t: string) => ({ type: "text", text: t });
    const parts = [tool("a"), { type: "step-start" }, tool("b"), text(" "), text("done"), tool("c")] as never;
    expect(groupParts(parts).map((g) => (Array.isArray(g) ? g.length : g))).toEqual([2, "done", 1]);
  });
});
