import { describe, expect, it, vi } from "vitest";
import type { SreAgent } from "../src/server/agent";
import type { HttpCheckResult } from "../src/server/diagnostics";
import { ProbeLimitError } from "../src/server/ratelimit";
import { createTools } from "../src/server/tools";
import { checkResult } from "./helpers";

type Probe = (url: string) => Promise<HttpCheckResult & { reused?: boolean }>;

/** Runs the http_check tool against a fake agent, as the model would call it. */
async function httpCheck(url: string, probe: Probe) {
  const agent = { probe: vi.fn(probe), recordCheck: vi.fn() };
  const tool = createTools(agent as unknown as SreAgent).http_check;
  const out = (await tool.execute!({ url }, { toolCallId: "call_1", messages: [] } as never)) as Record<
    string,
    unknown
  >;
  return { out, agent };
}

describe("http_check tool", () => {
  it("leads with the verdict and reports a 429 as rate limiting", async () => {
    const throttled = checkResult(429, {
      colo: null,
      retryAfterSeconds: 30,
      headers: { "cf-cache-status": "DYNAMIC", "retry-after": "30" }
    });
    const { out, agent } = await httpCheck("google.com", async () => throttled);

    expect(Object.keys(out)[0]).toBe("verdict");
    expect(out.verdict).toMatch(/^UP\..*not an outage/);
    expect(out).toMatchObject({ status: 429, rateLimited: true, retryAfterSeconds: 30 });
    expect(out).not.toHaveProperty("probedFrom");
    // A Worker subrequest always gets cf-cache-status, so it is dropped.
    expect(out.headers).toEqual({ "retry-after": "30" });
    expect(agent.probe).toHaveBeenCalledWith("https://google.com/", { reuseRecent: true });
    expect(agent.recordCheck).toHaveBeenCalledWith("https://google.com/", throttled, "chat");
  });

  it("leaves out fields that don't apply, so the model can't misread them", async () => {
    const { out } = await httpCheck("cloudflare.com", async () => checkResult(200, { colo: "SJC" }));
    expect(out.probedFrom).toBe("SJC");
    for (const key of ["rateLimited", "retryAfterSeconds", "error"]) expect(out).not.toHaveProperty(key);
  });

  it("doesn't record a reused result a second time", async () => {
    const { agent } = await httpCheck("cloudflare.com", async () => ({ ...checkResult(200), reused: true }));
    expect(agent.recordCheck).not.toHaveBeenCalled();
  });

  it("passes on the app's own per-host limit as a plain error", async () => {
    const { out, agent } = await httpCheck("google.com", async () => {
      throw new ProbeLimitError("google.com", 12);
    });
    expect(out.error).toContain("Try again in 12 s");
    expect(agent.recordCheck).not.toHaveBeenCalled();
  });

  it("refuses private and local targets without probing", async () => {
    const { out, agent } = await httpCheck("http://localhost:8080", async () => checkResult(200));
    expect(out.error).toMatch(/private or local/);
    expect(agent.probe).not.toHaveBeenCalled();
  });
});
