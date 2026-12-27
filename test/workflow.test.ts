// Runs the real IncidentWorkflow with steps that execute immediately, a
// stubbed network and a stubbed model.

import { generateText } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardHost } from "../src/server/ratelimit";
import { IncidentWorkflow } from "../src/server/workflow";
import { LIMITS } from "../src/shared/types";
import { limiterNamespace } from "./helpers";

vi.mock("agents/workflows", () => ({
  AgentWorkflow: class {
    env: unknown;
    agent: unknown;
    async reportProgress() {}
  }
}));
vi.mock("agents/models/ai-sdk", () => ({ createAI: () => () => "model" }));
vi.mock("ai", () => ({ generateText: vi.fn() }));

const HOST = "shop.example.com";
const REPORT = "## Summary\n" + "The endpoint was checked from the edge. ".repeat(4);

interface Site {
  rcode?: number;
  http?: () => Response;
  trace?: () => Response;
}

/** Runs one investigation. Returns the saved report, the steps, and the requests sent to the site. */
async function investigate(site: Site, env = { RATE_LIMITER: limiterNamespace().ns } as unknown as Env) {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.startsWith("https://cloudflare-dns.com/")) {
      const Answer = site.rcode ? [] : [{ name: HOST, type: 1, TTL: 60, data: "192.0.2.1" }];
      return Response.json({ Status: site.rcode ?? 0, Answer });
    }
    requests.push(url);
    if (url.endsWith("/cdn-cgi/trace")) return (site.trace ?? (() => new Response("", { status: 404 })))();
    return (site.http ?? (() => new Response("ok")))();
  });

  const completeInvestigation = vi.fn();
  const steps: string[] = [];
  const step = {
    do: async (name: string, a: unknown, b?: unknown) => {
      steps.push(name);
      return ((b ?? a) as () => Promise<unknown>)();
    },
    sleep: async () => {},
    reportComplete: async () => {}
  };
  const workflow = new (IncidentWorkflow as unknown as new () => IncidentWorkflow)();
  Object.assign(workflow, {
    env,
    agent: { completeInvestigation, getCheckSummary: async () => ({ checks: 0 }) }
  });
  const payload = { incidentId: "INC-1", url: `https://${HOST}/`, symptom: "it is down" };
  await workflow.run({ payload } as never, step as never);
  return { saved: completeInvestigation.mock.calls[0][1], steps, requests };
}

beforeEach(() => {
  vi.mocked(generateText).mockReset().mockResolvedValue({ text: REPORT } as never);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const modelPrompt = () => vi.mocked(generateText).mock.calls[0][0].prompt as string;

describe("IncidentWorkflow", () => {
  it("probes three times and saves the model's report", async () => {
    const { saved, requests } = await investigate({ http: () => new Response("", { status: 503 }) });
    expect(requests).toHaveLength(4); // 3 probes and the trace
    expect(saved).toMatchObject({ severity: "sev1", category: "http-5xx", generatedBy: "llm" });
    expect(saved.reportMarkdown).toBe(REPORT.trim());
  });

  it("sends nothing to the site when DNS says the name doesn't exist", async () => {
    const { saved, requests } = await investigate({ rcode: 3 });
    expect(requests).toEqual([]);
    expect(saved).toMatchObject({ severity: "sev1", category: "dns" });
    expect(modelPrompt()).toContain("unknown: Skipped");
  });

  it("stops probing after the first 429", async () => {
    const { saved, steps } = await investigate({ http: () => new Response("", { status: 429 }) });
    expect(steps.filter((s) => s.startsWith("http probe"))).toHaveLength(1);
    expect(saved).toMatchObject({ severity: "sev3", category: "rate-limited" });
  });

  it("sends nothing and says so when the per-host limit is used up", async () => {
    const env = { RATE_LIMITER: limiterNamespace().ns } as unknown as Env;
    for (let i = 0; i < LIMITS.probesPerHostPerMinute; i++) await guardHost(env, HOST);
    const { saved, requests } = await investigate({}, env);
    expect(requests).toEqual([]);
    expect(saved.category).toBe("inconclusive");
  });

  it("doesn't tell the model a site is unproxied when the trace failed", async () => {
    await investigate({ trace: () => new Response("", { status: 403 }) });
    expect(modelPrompt()).toContain("unknown: The trace request got HTTP 403");
    expect(modelPrompt()).not.toContain('"cloudflareProxied":false');
  });

  it.each([
    ["fails", () => Promise.reject(new Error("quota"))],
    ["returns almost nothing", () => Promise.resolve({ text: "ok" })]
  ])("saves the rule-based report when the model %s", async (_name, reply) => {
    vi.mocked(generateText).mockImplementation(reply as never);
    const { saved } = await investigate({});
    expect(saved).toMatchObject({ category: "healthy", generatedBy: "rules" });
    expect(saved.reportMarkdown).toContain("rule-based triage");
  });
});
