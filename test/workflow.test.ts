// Runs the real IncidentWorkflow with steps that execute immediately, a
// stubbed network and a stubbed model.

import { generateText } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardHost, guardModelCall, limitFor } from "../src/server/ratelimit";
import { IncidentWorkflow, REPORT_TIMEOUT_MS } from "../src/server/workflow";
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
  /** The resolver's rcode for the nth round of lookups, counting from 0. */
  rcodeAt?: (round: number) => number;
  baseline?: () => Promise<unknown>;
  http?: () => Response;
  trace?: () => Response;
}

/** Runs one investigation. Returns the saved report, the steps, and the requests sent to the site. */
async function investigate(site: Site, env = { RATE_LIMITER: limiterNamespace().ns } as unknown as Env) {
  const requests: string[] = [];
  let lookups = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.startsWith("https://cloudflare-dns.com/")) {
      const rcode = site.rcodeAt?.(Math.floor(lookups++ / 3)) ?? site.rcode ?? 0; // A, AAAA and CNAME per round
      const Answer = rcode ? [] : [{ name: HOST, type: 1, TTL: 60, data: "192.0.2.1" }];
      return Response.json({ Status: rcode, Answer });
    }
    requests.push(url);
    if (url.endsWith("/cdn-cgi/trace")) return (site.trace ?? (() => new Response("", { status: 404 })))();
    return (site.http ?? (() => new Response("ok")))();
  });

  const completeInvestigation = vi.fn();
  const steps: string[] = [];
  const step = {
    do: async (name: string, a: unknown, b?: () => Promise<unknown>) => {
      steps.push(name);
      return (typeof b === "function" ? b : (a as () => Promise<unknown>))();
    },
    sleep: async () => {},
    reportComplete: async () => {}
  };
  const workflow = new (IncidentWorkflow as unknown as new () => IncidentWorkflow)();
  Object.assign(workflow, {
    env,
    agent: { completeInvestigation, getCheckSummary: site.baseline ?? (async () => ({ checks: 0 })) }
  });
  const payload = { incidentId: "INC-1", url: `https://${HOST}/`, symptom: "it is down", visitor: "198.51.100.1" };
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
    expect(saved).toMatchObject({ severity: null, category: "rate-limited" });
  });

  it("sends nothing and says so when the per-host limit is used up", async () => {
    const env = { RATE_LIMITER: limiterNamespace().ns } as unknown as Env;
    for (let i = 0; i < limitFor("host"); i++) await guardHost(env, HOST);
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

  it("asks DNS again after a resolver hiccup instead of reporting an outage", async () => {
    const { saved, steps } = await investigate({ rcodeAt: (round) => (round === 0 ? 2 : 0) });
    expect(steps.filter((s) => s.startsWith("resolve dns"))).toHaveLength(2);
    expect(saved).toMatchObject({ severity: null, category: "healthy" });
  });

  it("reports SERVFAIL once every attempt has failed", async () => {
    const { saved, steps, requests } = await investigate({ rcode: 2 });
    expect(steps.filter((s) => s.startsWith("resolve dns"))).toHaveLength(3);
    expect(requests).toEqual([]);
    expect(saved).toMatchObject({ severity: "sev1", category: "dns" });
  });

  it("still writes a report when the model never answers", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(generateText).mockImplementation(() => new Promise(() => {}));
      const run = investigate({});
      await vi.advanceTimersByTimeAsync(REPORT_TIMEOUT_MS);
      expect((await run).saved).toMatchObject({ generatedBy: "rules" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries on without the baseline if it can't be read", async () => {
    const { saved } = await investigate({ baseline: () => Promise.reject(new Error("agent restarting")) });
    expect(saved).toMatchObject({ category: "healthy", generatedBy: "llm" });
  });

  it("counts the report against the visitor, and lets the rules write it once their share is gone", async () => {
    const env = { RATE_LIMITER: limiterNamespace().ns } as unknown as Env;
    for (let i = 1; i < LIMITS.aiCallsPerVisitorPerDay; i++) await guardModelCall(env, "198.51.100.1", true);
    expect((await investigate({}, env)).saved.generatedBy).toBe("llm");
    expect((await investigate({}, env)).saved.generatedBy).toBe("rules");
  });
});
