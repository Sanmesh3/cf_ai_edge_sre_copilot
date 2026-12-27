// Drives the real SreAgent class over a small in-memory stand-in for the
// Agents SDK base class, to test how monitors, incidents and alerts fit together.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SreAgent } from "../src/server/agent";
import { LIMITS, type AgentState, type AlertMessage, type Incident, type Monitor } from "../src/shared/types";
import { limiterNamespace, monitorFixture } from "./helpers";

vi.mock("agents", () => ({
  callable: () => (method: unknown) => method,
  getCurrentAgent: () => ({ connection: null })
}));
vi.mock("agents/models/ai-sdk", () => ({ createAI: vi.fn() }));
vi.mock("@cloudflare/ai-chat", () => ({
  AIChatAgent: class {
    state: AgentState = { monitors: [], incidents: [] };
    alerts: AlertMessage[] = [];
    messages: unknown[] = [];
    constructor(
      public ctx: unknown,
      public env: unknown
    ) {}
    validateStateChange(_next: AgentState, _source: unknown) {}
    setState(next: AgentState) {
      this.validateStateChange(next, "server");
      this.state = next;
    }
    sql() {
      return [];
    }
    broadcast(message: string) {
      this.alerts.push(JSON.parse(message));
    }
    async listSchedules() {
      return [];
    }
    async scheduleEvery() {}
    async cancelSchedule() {}
    async runWorkflow() {
      return "wf-1";
    }
  }
}));

const URL_ = "https://shop.example.com/";
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 26, 12);

const incident = (extra: Partial<Incident> = {}): Incident => ({
  id: "INC-OLD",
  url: URL_,
  symptom: "Manual investigation",
  source: "ui",
  status: "analyzed",
  severity: "sev3",
  headline: "looks healthy",
  openedAt: NOW - 24 * HOUR,
  resolvedAt: null,
  workflowId: null,
  progress: null,
  ...extra
});

const watched = (extra: Partial<Monitor> = {}) =>
  monitorFixture({ url: URL_, intervalMinutes: 1, expiresAt: NOW + HOUR, ...extra });

function setup(state: Partial<AgentState> = {}) {
  const agent = new SreAgent({} as never, { RATE_LIMITER: limiterNamespace().ns } as never);
  agent.setState({ monitors: [], incidents: [], ...state });
  const { alerts } = agent as unknown as { alerts: AlertMessage[] };
  return { agent, alerts, monitor: () => agent.state.monitors[0] };
}

/** Status every probe gets. */
let status = 200;
const fetchMock = vi.fn(async () => new Response("", { status }));

/** Moves the clock on a minute and runs the scheduled round. */
async function nextRound(agent: SreAgent) {
  vi.setSystemTime(Date.now() + 60_000);
  await agent.runMonitorChecks();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  status = 200;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("agent state", () => {
  it("can't be written by a client, only by the server", () => {
    const { agent } = setup();
    const next = { monitors: [watched()], incidents: [] };
    expect(() => agent.validateStateChange(next, { id: "conn" } as never)).toThrow(/directly/);
    expect(() => agent.validateStateChange(next, "server")).not.toThrow();
  });
});

describe("outages", () => {
  it("investigates even if an old incident for the URL was never closed", async () => {
    const { agent, alerts } = setup({ monitors: [watched()], incidents: [incident()] });
    status = 503;
    await nextRound(agent);
    await nextRound(agent);
    expect(agent.state.incidents).toHaveLength(2);
    expect(agent.state.incidents[0]).toMatchObject({ source: "monitor", status: "investigating" });
    expect(alerts[0].detail).toContain("Starting an investigation");
  });

  it("doesn't open a second incident when one was opened during the outage", async () => {
    const { agent, alerts } = setup({ monitors: [watched()] });
    status = 503;
    await nextRound(agent);
    agent.setState({ ...agent.state, incidents: [incident({ openedAt: Date.now() + 1000 })] });
    await nextRound(agent);
    expect(agent.state.incidents).toHaveLength(1);
    expect(alerts[0].detail).toContain("already open");
  });

  it("reports downtime from the first failed check, not from an old incident", async () => {
    const { agent, alerts } = setup({ monitors: [watched()], incidents: [incident()] });
    status = 503;
    for (let i = 0; i < 3; i++) await nextRound(agent);
    status = 200;
    await nextRound(agent);
    expect(alerts.at(-1)).toMatchObject({ level: "success", detail: expect.stringContaining("after 3 min") });
    expect(agent.state.incidents.every((i) => i.status === "resolved")).toBe(true);
  });

  it("waits for a free investigation slot, then starts", async () => {
    const running = ["a", "b"].map((id) =>
      incident({ id, url: `https://${id}.example.com/`, status: "investigating" })
    );
    const { agent, alerts, monitor } = setup({ monitors: [watched()], incidents: running });
    status = 503;
    await nextRound(agent);
    await nextRound(agent);
    expect(agent.state.incidents).toHaveLength(2);
    expect(monitor().investigationPending).toBe(true);
    expect(alerts[0].detail).toContain("as soon as a slot is free");

    agent.setState({
      ...agent.state,
      incidents: running.map((i) => ({ ...i, status: "analyzed" as const }))
    });
    await nextRound(agent);
    await nextRound(agent);
    expect(agent.state.incidents.filter((i) => i.url === URL_)).toHaveLength(1);
    expect(monitor().investigationPending).toBe(false);
  });

  it("drops a waiting investigation once the endpoint recovers", async () => {
    const { agent, monitor } = setup({
      monitors: [watched({ consecutiveFailures: 2, downSince: NOW, lastStatus: "down", investigationPending: true })]
    });
    await nextRound(agent);
    expect(monitor().investigationPending).toBe(false);
    expect(agent.state.incidents).toHaveLength(0);
  });
});

describe("4xx responses", () => {
  it.each([401, 403, 404])("warns once about HTTP %i and never calls it down", async (code) => {
    const { agent, alerts, monitor } = setup({ monitors: [watched()] });
    status = code;
    for (let i = 0; i < 3; i++) await nextRound(agent);
    expect(monitor()).toMatchObject({ lastStatus: "degraded", consecutiveFailures: 0 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ level: "warning", detail: expect.stringContaining(`HTTP ${code}`) });
    expect(agent.state.incidents).toHaveLength(0);
  });
});

describe("addMonitor", () => {
  it("renews the expiry when the URL is already watched", async () => {
    const { agent, monitor } = setup({ monitors: [watched()] });
    const returned = await agent.addMonitor(URL_, 2);
    const expiresAt = NOW + LIMITS.monitorTtlHours * HOUR;
    expect(returned).toMatchObject({ intervalMinutes: 2, expiresAt });
    expect(monitor()).toMatchObject({ intervalMinutes: 2, expiresAt });
    expect(agent.state.monitors).toHaveLength(1);
  });
});

describe("removeMonitorByUrl", () => {
  const mon = (id: string, url: string) => watched({ id, url });

  it("never removes a different host that contains the name", async () => {
    const { agent } = setup({ monitors: [mon("a", "https://api.example.com/")] });
    for (const input of ["example.com", "", "api.example.co"]) {
      expect(await agent.removeMonitorByUrl(input)).toHaveProperty("error");
    }
    expect(agent.state.monitors).toHaveLength(1);
  });

  it("checks the model's choice against what the user wrote", async () => {
    const url = "https://www.example.com/";
    const { agent } = setup({ monitors: [mon("a", url)] });
    const say = (text: string) => {
      agent.messages = [{ id: "1", role: "user", parts: [{ type: "text", text }] }];
    };
    say("Stop watching example.com");
    expect(await agent.removeMonitorByUrl(url)).toMatchObject({ error: expect.stringContaining("Ask whether") });
    expect(agent.state.monitors).toHaveLength(1);
    say("yes, that one");
    expect(await agent.removeMonitorByUrl(url)).toEqual({ stopped: url });

    agent.setState({ ...agent.state, monitors: [mon("a", url)] });
    say("Stop watching https://WWW.example.com/, please.");
    expect(await agent.removeMonitorByUrl(url)).toEqual({ stopped: url });
  });

  it("finds a monitor by host alone or with the other scheme", async () => {
    const { agent } = setup({
      monitors: [mon("a", "https://a.example.com/health"), mon("b", "http://b.example.com/x")]
    });
    expect(await agent.removeMonitorByUrl("a.example.com")).toEqual({ stopped: "https://a.example.com/health" });
    expect(await agent.removeMonitorByUrl("b.example.com/x")).toEqual({ stopped: "http://b.example.com/x" });
    expect(agent.state.monitors).toHaveLength(0);
  });

  it("asks which one when several match", async () => {
    const { agent } = setup({
      monitors: [mon("a", "https://a.example.com/one"), mon("b", "https://a.example.com/two")]
    });
    expect(await agent.removeMonitorByUrl("a.example.com")).toMatchObject({ error: expect.stringContaining("which one") });
    expect(agent.state.monitors).toHaveLength(2);
  });
});

describe("per-host limit", () => {
  it("counts edge traces and probes together", async () => {
    const { agent } = setup();
    for (let i = 0; i < LIMITS.probesPerHostPerMinute; i++) {
      // A trailing dot names the same host, so it can't be used for a second budget.
      await (i % 2 ? agent.trace("a.example.com") : agent.probe("https://a.example.com./"));
    }
    fetchMock.mockClear();
    await expect(agent.trace("a.example.com")).rejects.toThrow(/holding off/);
    await expect(agent.probe("https://a.example.com/")).rejects.toThrow(/holding off/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
