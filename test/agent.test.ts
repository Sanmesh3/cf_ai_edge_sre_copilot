// Drives the real SreAgent class over a small in-memory stand-in for the
// Agents SDK base class, to test how monitors, incidents and alerts fit together.

import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { SreAgent } from "../src/server/agent";
import { limitFor } from "../src/server/ratelimit";
import { LIMITS, type AgentState, type AlertMessage, type Incident, type Monitor } from "../src/shared/types";
import { checkResult, limiterNamespace, monitorFixture } from "./helpers";

/** The visitor behind the current call. Null for alarms and workflows. */
const caller = vi.hoisted(() => ({ ip: null as string | null }));

vi.mock("agents", () => ({
  callable: () => (method: unknown) => method,
  getCurrentAgent: () => ({ connection: caller.ip ? { state: { ip: caller.ip } } : null })
}));
const model = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("agents/models/ai-sdk", () => ({ createAI: () => () => model.current }));
vi.mock("@cloudflare/ai-chat", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const AIChatAgent = class {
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
    db = new DatabaseSync(":memory:");
    sql(strings: TemplateStringsArray, ...values: (string | number | null)[]) {
      return this.db.prepare(strings.join("?")).all(...values);
    }
    broadcast(message: string) {
      this.alerts.push(JSON.parse(message));
    }
    schedules: { id: string; callback: string; seconds: number }[] = [];
    async listSchedules() {
      return this.schedules;
    }
    async schedule(seconds: number, callback: string) {
      this.schedules = [...this.schedules, { id: crypto.randomUUID(), callback, seconds }];
    }
    async scheduleEvery(seconds: number, callback: string) {
      await this.schedule(seconds, callback);
    }
    async cancelSchedule(id: string) {
      this.schedules = this.schedules.filter((s) => s.id !== id);
    }
    connections: unknown[] = [];
    getConnections() {
      return this.connections;
    }
    destroy = vi.fn(async () => {});
    runWorkflow = vi.fn(async () => "wf-1");
    getWorkflowStatus = vi.fn(async (): Promise<{ status: string }> => ({ status: "running" }));
    terminateWorkflow = vi.fn(async () => {});
    deleteWorkflow = vi.fn(() => true);
  };
  return { AIChatAgent };
});

/** The parts of the stand-in base class that tests inspect. */
interface Base {
  alerts: AlertMessage[];
  schedules: { callback: string }[];
  connections: unknown[];
  destroy: Mock;
  runWorkflow: Mock;
  getWorkflowStatus: Mock;
  terminateWorkflow: Mock;
  deleteWorkflow: Mock;
}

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

function setup(state: Partial<AgentState> = {}, limits = limiterNamespace()) {
  const agent = new SreAgent({} as never, { RATE_LIMITER: limits.ns } as never);
  agent.setState({ monitors: [], incidents: [], ...state });
  const base = agent as unknown as Base;
  return { agent, base, alerts: base.alerts, monitor: () => agent.state.monitors[0] };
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
  caller.ip = null;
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
    expect(alerts.at(-1)).toMatchObject({ level: "success", detail: expect.stringContaining("about 3 min") });
    expect(agent.state.incidents.every((i) => i.status === "resolved")).toBe(true);
  });

  it("waits for a free investigation slot, then starts", async () => {
    const running = ["a", "b"].map((id) =>
      incident({ id, url: `https://${id}.example.com/`, status: "investigating", openedAt: NOW })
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
    for (let i = 0; i < limitFor("host"); i++) {
      // A trailing dot names the same host, so it can't be used for a second budget.
      await (i % 2 ? agent.trace("a.example.com") : agent.probe("https://a.example.com./"));
    }
    fetchMock.mockClear();
    await expect(agent.trace("a.example.com")).rejects.toThrow(/holding off/);
    await expect(agent.probe("https://a.example.com/")).rejects.toThrow(/holding off/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("overlapping and mixed checks", () => {
  it("counts a double-click on Check now during one blip once", async () => {
    const { agent, alerts, monitor } = setup({ monitors: [watched()] });
    status = 503;
    await Promise.all([agent.checkNow("m1"), agent.checkNow("m1")]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 5000);
    await agent.checkNow("m1"); // seconds later, still the same blip
    expect(monitor().consecutiveFailures).toBe(1);
    expect(alerts).toHaveLength(0);
  });

  it("ends the downtime at the first answer, even if that is a 429", async () => {
    const { agent, alerts } = setup({ monitors: [watched()] });
    status = 503;
    for (let i = 0; i < 3; i++) await nextRound(agent); // down from minute 1
    status = 429;
    await nextRound(agent); // answers at minute 4
    status = 200;
    for (let i = 0; i < 5; i++) await nextRound(agent);
    expect(alerts.at(-1)).toMatchObject({ level: "success", detail: expect.stringContaining("about 3 min") });
    expect(agent.state.incidents[0]).toMatchObject({ status: "resolved", downMinutes: 3 });
  });
});

describe("automatic investigations", () => {
  /** Fails twice, recovers, and repeats, once a minute. */
  const flap = async (agent: SreAgent, minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      status = i % 3 === 2 ? 200 : 503;
      await nextRound(agent);
    }
  };

  it("investigates an endpoint that keeps flapping at most once per cooldown", async () => {
    const { agent, base } = setup({ monitors: [watched({ expiresAt: NOW + 9 * HOUR })] });
    await flap(agent, 60);
    expect(base.runWorkflow).toHaveBeenCalledTimes(2);
  });

  it("starts one after the cooldown if the endpoint is still down", async () => {
    const recent = incident({ source: "monitor", status: "resolved", openedAt: NOW - 10 * 60_000 });
    const { agent, base, alerts, monitor } = setup({ monitors: [watched()], incidents: [recent] });
    status = 503;
    for (let i = 0; i < 3; i++) await nextRound(agent);
    expect(base.runWorkflow).not.toHaveBeenCalled();
    expect(alerts[0].detail).toContain("If it stays down");
    expect(monitor().investigationPending).toBe(true);
    vi.setSystemTime(NOW + 20 * 60_000);
    await nextRound(agent);
    expect(base.runWorkflow).toHaveBeenCalledTimes(1);
  });

  it("counts them against the visitor who added the monitor, across sessions", async () => {
    const limits = limiterNamespace();
    caller.ip = "198.51.100.1";
    const first = setup({}, limits);
    const second = setup({}, limits);
    await first.agent.addMonitor(URL_, 1);
    await second.agent.addMonitor("https://b.example.org/", 1);
    caller.ip = null;
    for (let i = 0; i < LIMITS.autoInvestigationsPerDay - 1; i++) {
      await limits.ns.get(limits.ns.idFromName("autoInvestigation:ip:198.51.100.1")).hit(99, 86_400);
    }
    status = 503;
    for (let i = 0; i < 2; i++) await nextRound(first.agent);
    for (let i = 0; i < 2; i++) await nextRound(second.agent);
    expect(first.base.runWorkflow).toHaveBeenCalledTimes(1);
    expect(second.base.runWorkflow).not.toHaveBeenCalled();
    expect(first.base.runWorkflow.mock.calls[0][1]).toMatchObject({ visitor: "198.51.100.1" });
    expect(second.alerts.at(-1)!.detail).toContain("daily limit");
  });
});

describe("investigations that never report back", () => {
  const running = (id: string, minutes: number, extra: Partial<Incident> = {}) =>
    incident({ id, status: "investigating", openedAt: NOW - minutes * 60_000, workflowId: `wf_${id}`, ...extra });

  it("frees the slots of dead workflows when a new one is requested", async () => {
    const { agent, base } = setup({ incidents: [running("a", 10), running("b", 10)] });
    base.getWorkflowStatus
      .mockResolvedValueOnce({ status: "errored" })
      .mockRejectedValueOnce(new Error("(instance.not_found) Workflow instance not found"));
    const started = await agent.startInvestigation(URL_, "down");
    expect(started.status).toBe("investigating");
    expect(agent.state.incidents.filter((i) => i.status === "failed").map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("leaves a slow one alone, and one whose status can't be read, until the maximum", async () => {
    const { agent, base } = setup({ incidents: [running("a", 10), running("b", 10)] });
    base.getWorkflowStatus.mockResolvedValueOnce({ status: "running" }).mockRejectedValueOnce(new Error("network lost"));
    await agent.checkInvestigations();
    expect(agent.state.incidents.every((i) => i.status === "investigating")).toBe(true);
    expect(base.schedules.map((s) => s.callback)).toEqual(["checkInvestigations"]);
    vi.setSystemTime(NOW + LIMITS.investigationMaxMinutes * 60_000);
    await agent.checkInvestigations();
    expect(agent.state.incidents.every((i) => i.status === "failed")).toBe(true);
    expect(base.terminateWorkflow).toHaveBeenCalledTimes(2);
  });

  it("lets the user close a stuck one, but not one that just started", async () => {
    const { agent, base } = setup({ incidents: [running("old", 10), running("new", 1)] });
    expect(await agent.resolveIncident("new")).toBe(false);
    expect(await agent.resolveIncident("old")).toBe(true);
    expect(base.terminateWorkflow).toHaveBeenCalledWith("wf_old");
  });

  it("tries a failed automatic investigation again, then gives up", async () => {
    const { agent, base } = setup({ monitors: [watched()] });
    status = 503;
    for (let i = 0; i < 8; i++) {
      await nextRound(agent);
      const open = agent.state.incidents.find((x) => x.status === "investigating");
      if (open) await agent.onWorkflowError("INCIDENT_WORKFLOW", open.workflowId!, "boom");
    }
    expect(base.runWorkflow).toHaveBeenCalledTimes(LIMITS.maxInvestigationAttempts);
  });
});

describe("visitor limits", () => {
  it("caps new monitors per visitor, across sessions", async () => {
    const limits = limiterNamespace();
    caller.ip = "198.51.100.1";
    const add = (n: number) => setup({}, limits).agent.addMonitor(`https://h${n}.example.com/`, 5);
    for (let i = 0; i < LIMITS.newMonitorsPerDay; i++) await add(i);
    await expect(add(99)).rejects.toThrow(/this demo's limit/);
    caller.ip = "198.51.100.2";
    await expect(add(99)).resolves.toBeDefined();
  });

  it("caps the checks one visitor can run on different hosts", async () => {
    const { agent } = setup();
    caller.ip = "198.51.100.1";
    for (let i = 0; i < LIMITS.probesPerVisitorPerMinute; i++) await agent.probe(`https://site${i}.com/`);
    await expect(agent.probe("https://one-more.com/")).rejects.toThrow(/checks in the last minute/);
  });

  it("keeps part of a host's limit for scheduled checks, so visitors can't blind a monitor", async () => {
    const { agent, monitor } = setup({ monitors: [watched({ lastStatus: "up" })] });
    for (let i = 0; i < limitFor("host"); i++) await agent.probe(URL_);
    await expect(agent.probe(URL_)).rejects.toThrow(/holding off/);
    status = 503;
    await agent.runMonitorChecks();
    expect(monitor().lastStatus).toBe("down");
  });

  it("refuses URLs that are too long to store", async () => {
    const { agent } = setup();
    await expect(agent.addMonitor(`https://example.com/${"a".repeat(LIMITS.maxUrlChars)}`)).rejects.toThrow(/longer than/);
  });
});

describe("stored data", () => {
  const checks = (agent: SreAgent) => agent.getRecentChecks(URL_, 200).length;

  it("drops old checks in a session with no monitors", async () => {
    const { agent } = setup();
    agent.recordCheck(URL_, checkResult(200, { checkedAt: NOW - 8 * 24 * HOUR }), "chat");
    agent.recordCheck(URL_, checkResult(200, { checkedAt: NOW }), "chat");
    await agent.onStart();
    expect(checks(agent)).toBe(1);
  });

  it("deletes the report and workflow record of an incident that leaves the list", async () => {
    const list = Array.from({ length: LIMITS.maxIncidents }, (_, i) => incident({ id: `I${i}`, workflowId: `wf_${i}` }));
    const { agent, base } = setup({ incidents: list });
    const last = `I${LIMITS.maxIncidents - 1}`;
    const report = { incidentId: last, severity: null, category: "healthy", headline: "h", reportMarkdown: "r", generatedBy: "rules" as const };
    agent.completeInvestigation(last, report);
    expect(agent.getIncidentReport(last)).toMatchObject({ severity: null });
    await agent.startInvestigation(URL_, "down");
    expect(agent.getIncidentReport(last)).toBeNull();
    expect(base.deleteWorkflow).toHaveBeenCalledWith(`wf_${LIMITS.maxIncidents - 1}`);
  });

  it("deletes a session nobody uses, but never one with a monitor or an open tab", async () => {
    const watching = setup({ monitors: [watched()] });
    await watching.agent.expireSession();
    const open = setup();
    open.base.connections = [{}];
    await open.agent.expireSession();
    const idle = setup();
    await idle.agent.expireSession();
    expect(watching.base.destroy).not.toHaveBeenCalled();
    expect(open.base.destroy).not.toHaveBeenCalled();
    expect(open.base.schedules).toHaveLength(1);
    expect(idle.base.destroy).toHaveBeenCalledOnce();
  });

  it("restarts the countdown on each visit instead of stacking up", async () => {
    const { agent, base } = setup();
    const connection = { setState: vi.fn() };
    const ctx = { request: new Request("https://app.example/", { headers: { "cf-connecting-ip": "2001:db8::1" } }) };
    await agent.onConnect(connection as never, ctx as never);
    await agent.onConnect(connection as never, ctx as never);
    expect(base.schedules.map((s) => s.callback)).toEqual(["expireSession"]);
    expect(connection.setState).toHaveBeenCalledWith({ ip: "2001:db8:0:0::/64" });
  });
});

describe("chat", () => {
  /** A model that asks for one more DNS lookup at every step. */
  const alwaysLooksUp = () =>
    new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "tool-call", toolCallId: crypto.randomUUID(), toolName: "dns_lookup", input: '{"hostname":"example.com"}' },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: undefined },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 }
              }
            }
          ]
        }) as never
      })
    });
  const ask = async (used: number) => {
    const limits = limiterNamespace();
    const { agent } = setup({}, limits);
    agent.messages = [{ id: "1", role: "user", parts: [{ type: "text", text: "is it up?" }] }];
    caller.ip = "198.51.100.1";
    const counter = limits.ns.get(limits.ns.idFromName("ai:ip:198.51.100.1"));
    for (let i = 0; i < used; i++) await counter.hit(99, 60);
    const mock = alwaysLooksUp();
    model.current = mock;
    fetchMock.mockImplementation(async () => Response.json({ Status: 0, Answer: [] }));
    const text = await (await agent.onChatMessage(null)).text();
    fetchMock.mockImplementation(async () => new Response("", { status }));
    return { text, calls: mock.doStreamCalls.length };
  };

  it("counts every model call of a reply, and says why it stopped partway", async () => {
    const { text, calls } = await ask(LIMITS.aiCallsPerMinute - 2);
    expect(calls).toBe(2);
    expect(text).toContain("model calls a minute");
    expect(text).not.toContain("The model call failed");
  });

  it("answers without the model when the limit is already used up", async () => {
    const { text, calls } = await ask(LIMITS.aiCallsPerMinute);
    expect(calls).toBe(0);
    expect(text).toContain("model calls a minute");
  });

  /** Answers each step with the next text, in small pieces as the real model does. */
  const says = async (...replies: string[]) => {
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 }
    };
    const mock = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            ...(replies.shift() ?? "").match(/[^]{1,7}/g)!.map((delta) => ({ type: "text-delta", id: "t", delta })),
            { type: "text-end", id: "t" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }
          ]
        }) as never
      })
    });
    model.current = mock;
    const { agent } = setup();
    agent.messages = [{ id: "1", role: "user", parts: [{ type: "text", text: "Compare the records" }] }];
    fetchMock.mockImplementation(async () => Response.json({ Status: 0, Answer: [] }));
    const body = await (await agent.onChatMessage(null)).text();
    fetchMock.mockImplementation(async () => new Response("", { status }));
    const chunks = body.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
    const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("");
    const ran = chunks.filter((c) => c.type === "tool-output-available").length;
    return { text, ran, error: chunks.find((c) => c.type === "error")?.errorText, calls: mock.doStreamCalls.length };
  };
  const call = (recordType: string) =>
    JSON.stringify({ type: "function", name: "dns_lookup", parameters: { hostname: "github.com", recordType } });

  it("runs tool calls the model wrote as text, and never shows their JSON", async () => {
    const out = await says(JSON.stringify([call("A"), call("AAAA")]), "**github.com resolves.**");
    expect(out).toEqual({ text: "**github.com resolves.**", ran: 2, error: undefined, calls: 2 });
  });

  it("shows a plain message instead of a broken call", async () => {
    const out = await says(call("A").slice(0, -5));
    expect(out).toMatchObject({ text: "", ran: 0, error: expect.stringContaining("Try again") });
  });

  it("passes ordinary JSON-looking answers through unchanged", async () => {
    expect((await says('{"status": 200}')).text).toBe('{"status": 200}');
  });

  it("says when chat is back if the account's daily quota is used up", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    model.current = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("AiError: you have used up your daily free allocation of 10,000 neurons, please upgrade");
      }
    });
    const { agent } = setup();
    agent.messages = [{ id: "1", role: "user", parts: [{ type: "text", text: "is it up?" }] }];
    const text = await (await agent.onChatMessage(null)).text();
    expect(text).toContain("back at 00:00 UTC");
    expect(text).not.toMatch(/neurons|upgrade/);
  });
});
