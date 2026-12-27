// SreAgent: one Durable Object per browser session.
//
// - Chat: AIChatAgent persists the conversation and streams Llama 3.3 replies.
// - State: monitors and incidents live in agent state, synced live to the UI.
// - SQL: check history and investigation reports live in the DO's SQLite.
// - Scheduling: a single 60s interval drives every monitor's checks.
// - Workflows: incidents are investigated by IncidentWorkflow, which reports
//   progress and results back here over RPC.

import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { callable, getCurrentAgent, type Connection, type ConnectionContext } from "agents";
import { createAI } from "agents/models/ai-sdk";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  pruneMessages,
  stepCountIs,
  streamText
} from "ai";
import {
  LIMITS,
  MODEL_ID,
  type AgentState,
  type AlertMessage,
  type Incident,
  type IncidentReport,
  type Monitor
} from "../shared/types";
import { edgeTrace, httpCheck, type HttpCheckResult, type TraceResult } from "./diagnostics";
import { applyCheck, findMonitors, isDue, namesOtherHost, outageAction, RecentResults } from "./monitoring";
import { chatSystemPrompt } from "./prompts";
import { allow, guardHost, ProbeLimitError } from "./ratelimit";
import { summarizeChecks, type CheckRow, type CheckSummary } from "./stats";
import { createTools } from "./tools";
import { normalizeTarget } from "./validate";
import type { InvestigationParams } from "./workflow";

/** How many recent chat messages are sent to the model on each turn. */
const CONTEXT_MESSAGES = 16;

const shortId = (prefix: string) =>
  `${prefix}-${crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;

/** A short, single-line reason, without stack frames or file paths. */
function describeError(error: unknown): string {
  const firstLine = (s: string) => s.split(/\n|\s+at\s+(?:async\s+)?[\w.<>]+\s+\(/)[0].trim();
  if (!(error instanceof Error)) return firstLine(String(error)).slice(0, 200);
  const msg = firstLine(error.message);
  const cause = error.cause instanceof Error ? firstLine(error.cause.message) : null;
  return (cause && cause !== msg ? `${msg} (${cause})` : msg).slice(0, 200);
}

/** What the "is DOWN" alert says about the investigation. */
const OUTAGE_NOTE = {
  start: "Starting an investigation.",
  covered: "An investigation for this outage is already open.",
  wait: "An investigation will start as soon as a slot is free.",
  failed: "The investigation couldn't start."
} as const;

/** An investigation can't start right now because of a limit. Worth trying again later. */
class InvestigationLimitError extends Error {}

/** A chat reply that doesn't come from the model, e.g. when a visitor is rate-limited. */
function plainReply(text: string): Response {
  const id = crypto.randomUUID();
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({
      execute: ({ writer }) => {
        writer.write({ type: "text-start", id });
        writer.write({ type: "text-delta", id, delta: text });
        writer.write({ type: "text-end", id });
      }
    })
  });
}

export class SreAgent extends AIChatAgent<Env, AgentState> {
  initialState: AgentState = { monitors: [], incidents: [] };
  maxPersistedMessages = 80;

  /**
   * The Agents SDK lets any connected client replace the agent's state by
   * default. Here that would skip the URL checks, the monitor cap and the
   * expiry, so clients can only change state through the @callable methods.
   */
  validateStateChange(_next: AgentState, source: Connection | "server") {
    if (source !== "server") throw new Error("Clients can't write agent state directly.");
  }

  #tablesReady = false;

  #ensureTables() {
    if (this.#tablesReady) return;
    this.sql`CREATE TABLE IF NOT EXISTS checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL,
      ts INTEGER NOT NULL,
      ok INTEGER NOT NULL,
      status INTEGER,
      latency_ms INTEGER,
      colo TEXT,
      error TEXT,
      source TEXT NOT NULL
    )`;
    this.sql`CREATE INDEX IF NOT EXISTS idx_checks_url_ts ON checks (url, ts)`;
    // Added after v1. Sessions created before it get the column on first use.
    const cols = this.sql<{ name: string }>`SELECT name FROM pragma_table_info('checks')`;
    if (!cols.some((c) => c.name === "throttled")) {
      this.sql`ALTER TABLE checks ADD COLUMN throttled INTEGER NOT NULL DEFAULT 0`;
    }
    this.sql`CREATE TABLE IF NOT EXISTS incident_reports (
      incident_id TEXT PRIMARY KEY,
      severity TEXT NOT NULL,
      category TEXT NOT NULL,
      headline TEXT NOT NULL,
      report TEXT NOT NULL,
      generated_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`;
    this.#tablesReady = true;
  }

  async onStart() {
    this.#ensureTables();
    // Re-arm the monitor loop after a deploy or eviction.
    await this.#syncMonitorSchedule();
  }

  // Remember each connection's client IP for the per-visitor rate limits.
  onConnect(connection: Connection, ctx: ConnectionContext) {
    connection.setState({ ip: ctx.request.headers.get("cf-connecting-ip") ?? "local" });
  }

  /** Client IP of the WebSocket that triggered this call, or null for alarms and workflows. */
  #callerIp(): string | null {
    const state = getCurrentAgent().connection?.state as { ip?: string } | null | undefined;
    return state?.ip ?? null;
  }

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const ip = this.#callerIp();
    const limited = ip ? await allow(this.env, "ai", `ip:${ip}`) : null;
    if (limited && !limited.ok) {
      return plainReply(
        `You're sending messages faster than this demo allows (${LIMITS.aiCallsPerMinute} a minute per visitor, to protect the shared Workers AI quota). Try again in ${limited.retryAfterSeconds} seconds.`
      );
    }
    const ai = createAI({ binding: this.env.AI });

    // Send only the recent turns, starting at a user message. Older turns
    // stay in storage and in the UI. This keeps us well inside the context.
    let recent = this.messages.slice(-CONTEXT_MESSAGES);
    const firstUser = recent.findIndex((m) => m.role === "user");
    if (firstUser > 0) recent = recent.slice(firstUser);

    const result = streamText({
      model: ai(MODEL_ID, { sessionAffinity: this.sessionAffinity }),
      system: chatSystemPrompt(this.state, new Date()),
      messages: pruneMessages({
        messages: await convertToModelMessages(recent),
        toolCalls: "before-last-2-messages"
      }),
      tools: createTools(this),
      temperature: 0.2,
      stopWhen: stepCountIs(8),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse({
      // Send the client a readable reason instead of a generic failure.
      onError: (error) => {
        console.error("chat stream error", error);
        return `The model call failed: ${describeError(error)}`;
      }
    });
  }

  // -------------------------------------------------------------------------
  // Check history (SQLite)
  // -------------------------------------------------------------------------

  #recentChecks = new RecentResults<HttpCheckResult>(LIMITS.checkCacheSeconds * 1000, 50);

  /**
   * Every HTTP check from chat, monitors and the panel goes through here.
   * A chat check can reuse a result from the last few seconds (the model
   * sometimes asks twice), and every real request, redirects included, counts
   * against the app-wide per-host limit. Throws ProbeLimitError when that limit is reached.
   */
  async probe(url: string, { reuseRecent = false } = {}): Promise<HttpCheckResult & { reused?: boolean }> {
    const cached = reuseRecent ? this.#recentChecks.get(url, Date.now()) : undefined;
    if (cached) return { ...cached, reused: true };
    const result = await httpCheck(url, { timeoutMs: 8000, guard: (host) => guardHost(this.env, host) });
    this.#recentChecks.set(url, result);
    return result;
  }

  /** Edge trace for the chat. Counts against the per-host limit like a probe. */
  async trace(hostname: string): Promise<TraceResult> {
    await guardHost(this.env, hostname);
    return edgeTrace(hostname);
  }

  recordCheck(url: string, r: HttpCheckResult, source: "chat" | "monitor" | "manual") {
    this.#ensureTables();
    this.sql`INSERT INTO checks (url, ts, ok, status, latency_ms, colo, error, source, throttled)
      VALUES (${url}, ${r.checkedAt}, ${r.ok ? 1 : 0}, ${r.status}, ${r.latencyMs}, ${r.colo}, ${r.error ?? null}, ${source}, ${r.throttled ? 1 : 0})`;
  }

  getCheckSummary(url: string, hours: number): CheckSummary {
    this.#ensureTables();
    const since = Date.now() - hours * 3_600_000;
    const rows = this.sql<CheckRow>`SELECT ts, ok, status, latency_ms, colo, error, throttled
      FROM checks WHERE url = ${url} AND ts >= ${since} ORDER BY ts DESC LIMIT 5000`;
    return summarizeChecks(rows, hours);
  }

  /** Recent checks for a monitor, for the UI sparkline. */
  @callable()
  getRecentChecks(url: string, limit = 30) {
    this.#ensureTables();
    const n = Math.min(Math.max(1, Math.floor(limit)), 200);
    return this.sql<CheckRow>`SELECT ts, ok, status, latency_ms, colo, error, throttled
      FROM checks WHERE url = ${url} ORDER BY ts DESC LIMIT ${n}`.reverse();
  }

  // -------------------------------------------------------------------------
  // Monitors
  // -------------------------------------------------------------------------

  @callable()
  async addMonitor(rawUrl: string, intervalMinutes?: number): Promise<Monitor> {
    const target = normalizeTarget(rawUrl);
    if (!target.ok) throw new Error(target.reason);
    const url = target.url.toString();

    const interval = Math.round(
      Math.min(
        LIMITS.maxIntervalMinutes,
        Math.max(LIMITS.minIntervalMinutes, intervalMinutes ?? LIMITS.defaultIntervalMinutes)
      )
    );

    const existing = this.state.monitors.find((m) => m.url === url);
    if (existing) {
      // Asking again renews the monitor for another full period.
      const renewed = {
        intervalMinutes: interval,
        expiresAt: Date.now() + LIMITS.monitorTtlHours * 3_600_000
      };
      this.#patchMonitor(existing.id, renewed);
      return { ...existing, ...renewed };
    }
    if (this.state.monitors.length >= LIMITS.maxMonitors) {
      throw new Error(`You can watch up to ${LIMITS.maxMonitors} endpoints. Remove one first.`);
    }

    const now = Date.now();
    const monitor: Monitor = {
      id: shortId("MON"),
      url,
      intervalMinutes: interval,
      createdAt: now,
      expiresAt: now + LIMITS.monitorTtlHours * 3_600_000,
      lastCheckedAt: null,
      lastStatus: "pending",
      lastHttpStatus: null,
      lastLatencyMs: null,
      lastColo: null,
      lastError: null,
      consecutiveFailures: 0,
      downSince: null,
      investigationPending: false,
      limitedStreak: 0,
      backoffUntil: null
    };
    this.#setMonitors([...this.state.monitors, monitor]);
    await this.#syncMonitorSchedule();

    // Run the first check right away so the user gets a baseline immediately.
    // If the per-host limit is reached, the scheduled check picks it up later.
    try {
      const result = await this.probe(url);
      this.recordCheck(url, result, "monitor");
      await this.#applyMonitorResult(monitor.id, result);
    } catch (err) {
      if (!(err instanceof ProbeLimitError)) throw err;
    }
    return this.state.monitors.find((m) => m.id === monitor.id) ?? monitor;
  }

  @callable()
  async removeMonitor(monitorId: string): Promise<boolean> {
    const before = this.state.monitors.length;
    this.#setMonitors(this.state.monitors.filter((m) => m.id !== monitorId));
    await this.#syncMonitorSchedule();
    return this.state.monitors.length < before;
  }

  #lastUserText(): string {
    const last = this.messages.filter((m) => m.role === "user").at(-1);
    return last?.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ") ?? "";
  }

  /** Removes the monitor the user named. Refuses to guess when it's unclear which one. */
  async removeMonitorByUrl(rawUrl: string): Promise<{ stopped: string } | { error: string }> {
    const matches = findMonitors(this.state.monitors, rawUrl);
    if (matches.length === 1) {
      if (namesOtherHost(this.#lastUserText(), new URL(matches[0].url).hostname)) {
        return {
          error: `Nothing was removed. The user named a different host than ${matches[0].url}. Ask whether they mean that one.`
        };
      }
      await this.removeMonitor(matches[0].id);
      return { stopped: matches[0].url };
    }
    const list = (ms: Monitor[]) => ms.map((m) => m.url).join(", ");
    if (matches.length > 1) {
      return { error: `Several monitors match ${rawUrl}: ${list(matches)}. Ask the user which one to stop.` };
    }
    const watched = this.state.monitors.length ? ` Watched: ${list(this.state.monitors)}.` : "";
    return { error: `Not watching ${rawUrl}. Nothing was removed.${watched}` };
  }

  @callable()
  async checkNow(monitorId: string): Promise<Monitor | null> {
    const monitor = this.state.monitors.find((m) => m.id === monitorId);
    if (!monitor) return null;
    const result = await this.probe(monitor.url);
    this.recordCheck(monitor.url, result, "manual");
    await this.#applyMonitorResult(monitorId, result);
    return this.state.monitors.find((m) => m.id === monitorId) ?? null;
  }

  /** Scheduled callback: runs every 60s while at least one monitor exists. */
  async runMonitorChecks() {
    const now = Date.now();
    const live = this.state.monitors.filter((m) => m.expiresAt > now);
    if (live.length !== this.state.monitors.length) {
      const expired = this.state.monitors.filter((m) => m.expiresAt <= now);
      this.#setMonitors(live);
      this.#alert({
        type: "alert",
        level: "info",
        title: `Stopped watching ${expired.length} expired monitor(s)`,
        detail: expired.map((m) => m.url).join(", ")
      });
    }

    const due = live.filter((m) => isDue(m, now));
    const results = await Promise.all(
      due.map(async (m) => {
        try {
          return [m, await this.probe(m.url)] as const;
        } catch (err) {
          if (err instanceof ProbeLimitError) return [m, null] as const; // try again next round
          throw err;
        }
      })
    );
    for (const [m, result] of results) {
      if (!result) continue;
      this.recordCheck(m.url, result, "monitor");
      await this.#applyMonitorResult(m.id, result);
    }

    // Outages that had to wait for a free investigation slot.
    for (const m of this.state.monitors) {
      if (m.investigationPending && m.lastStatus === "down") await this.#investigateOutage(m.id);
    }

    this.#ensureTables();
    const cutoff = now - LIMITS.checkRetentionDays * 86_400_000;
    this.sql`DELETE FROM checks WHERE ts < ${cutoff}`;
    await this.#syncMonitorSchedule();
  }

  async #applyMonitorResult(monitorId: string, result: HttpCheckResult) {
    // Re-read state: the monitor may have been removed while we were probing.
    const monitor = this.state.monitors.find((m) => m.id === monitorId);
    if (!monitor) return;

    // The rules live in monitoring.ts (applyCheck), where they are unit tested.
    const { monitor: next, event } = applyCheck(monitor, result);
    this.#setMonitors(this.state.monitors.map((m) => (m.id === monitorId ? next : m)));
    if (!event) return;

    if (event.kind === "rate-limited") {
      this.#alert({
        type: "alert",
        level: "warning",
        title: `${monitor.url} is rate-limiting the monitor`,
        detail: `HTTP ${result.status}: the site answered, so it's up. Checking less often (next in ${Math.round(event.waitMs / 60_000)} min) until it stops.`
      });
    } else if (event.kind === "down") {
      const outcome = await this.#investigateOutage(monitorId);
      this.#alert({
        type: "alert",
        level: "critical",
        title: `${monitor.url} is DOWN`,
        detail: `${event.failures} consecutive failed checks (${event.reason}). ${OUTAGE_NOTE[outcome]}`
      });
    } else if (event.kind === "rejected") {
      this.#alert({
        type: "alert",
        level: "warning",
        title: `${monitor.url} is rejecting requests`,
        detail: `${event.reason}. The server is up, so this isn't counted as an outage. Check the path, auth or access rules.`
      });
    } else {
      const open = this.state.incidents.filter(
        (i) => i.url === monitor.url && i.status !== "resolved" && i.status !== "failed"
      );
      for (const i of open) this.#patchIncident(i.id, { status: "resolved", resolvedAt: Date.now() });
      this.#alert({
        type: "alert",
        level: "success",
        title: `${monitor.url} recovered`,
        detail: event.downSince !== null
          ? `Back up after ${Math.max(1, Math.round((result.checkedAt - event.downSince) / 60_000))} min (HTTP ${result.status}, ${result.latencyMs} ms).`
          : `HTTP ${result.status}, ${result.latencyMs} ms.`
      });
    }
  }

  /**
   * Opens an investigation for a monitor's current outage, unless one already
   * covers it. If a limit is in the way, the monitor is marked and
   * runMonitorChecks tries again every minute until it starts or recovers.
   */
  async #investigateOutage(monitorId: string): Promise<keyof typeof OUTAGE_NOTE> {
    const monitor = this.state.monitors.find((m) => m.id === monitorId);
    if (!monitor) return "failed";
    const action = outageAction(this.state.incidents, monitor.url, monitor.downSince ?? Date.now());
    this.#patchMonitor(monitorId, { investigationPending: action === "wait" });
    if (action !== "start") return action;

    const reason = monitor.lastError ?? `HTTP ${monitor.lastHttpStatus}`;
    try {
      await this.startInvestigation(
        monitor.url,
        `Monitor saw ${monitor.consecutiveFailures} consecutive failed checks (${reason}).`,
        "monitor"
      );
      return "start";
    } catch (err) {
      if (err instanceof InvestigationLimitError) {
        this.#patchMonitor(monitorId, { investigationPending: true });
        return "wait";
      }
      console.error("auto-investigation failed to start", err);
      return "failed";
    }
  }

  #patchMonitor(id: string, patch: Partial<Monitor>) {
    this.#setMonitors(this.state.monitors.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  }

  #setMonitors(monitors: Monitor[]) {
    this.setState({ ...this.state, monitors });
  }

  async #syncMonitorSchedule() {
    const schedules = (await this.listSchedules()).filter((s) => s.callback === "runMonitorChecks");
    if (this.state.monitors.length > 0) {
      if (schedules.length === 0) await this.scheduleEvery(60, "runMonitorChecks");
    } else {
      for (const s of schedules) await this.cancelSchedule(s.id);
    }
  }

  // -------------------------------------------------------------------------
  // Incidents & investigations
  // -------------------------------------------------------------------------

  @callable()
  async startInvestigation(
    rawUrl: string,
    symptom: string,
    source: Incident["source"] = "ui"
  ): Promise<Incident> {
    const target = normalizeTarget(rawUrl);
    if (!target.ok) throw new Error(target.reason);
    const url = target.url.toString();

    // Visitors (not the monitor loop) are limited per IP across all their sessions.
    const ip = this.#callerIp();
    const limited = ip ? await allow(this.env, "investigation", `ip:${ip}`) : null;
    if (limited && !limited.ok) {
      throw new InvestigationLimitError(
        `You've started ${LIMITS.investigationsPerMinute} investigations in the last minute. Try again in ${limited.retryAfterSeconds} s.`
      );
    }

    const running = this.state.incidents.filter((i) => i.status === "investigating").length;
    if (running >= LIMITS.maxConcurrentInvestigations) {
      throw new InvestigationLimitError(
        `${running} investigations are already running. Wait for one to finish first.`
      );
    }

    const incident: Incident = {
      id: shortId("INC"),
      url,
      symptom: symptom.trim().slice(0, 300) || "Investigation requested",
      source,
      status: "investigating",
      severity: null,
      headline: null,
      openedAt: Date.now(),
      resolvedAt: null,
      workflowId: null,
      progress: { step: "queued", message: "Starting workflow", percent: 0.02 }
    };
    this.#upsertIncident(incident);

    try {
      const params: InvestigationParams = { incidentId: incident.id, url, symptom: incident.symptom };
      const workflowId = await this.runWorkflow("INCIDENT_WORKFLOW", params, {
        metadata: { incidentId: incident.id }
      });
      this.#patchIncident(incident.id, { workflowId });
    } catch (err) {
      this.#patchIncident(incident.id, {
        status: "failed",
        headline: `Couldn't start the investigation: ${(err as Error).message}`,
        progress: null
      });
      throw err;
    }
    return this.state.incidents.find((i) => i.id === incident.id) ?? incident;
  }

  /** Called by IncidentWorkflow over RPC when the report is ready. */
  completeInvestigation(incidentId: string, report: Omit<IncidentReport, "createdAt">) {
    this.#ensureTables();
    const createdAt = Date.now();
    this.sql`INSERT OR REPLACE INTO incident_reports
      (incident_id, severity, category, headline, report, generated_by, created_at)
      VALUES (${incidentId}, ${report.severity}, ${report.category}, ${report.headline},
              ${report.reportMarkdown}, ${report.generatedBy}, ${createdAt})`;

    const incident = this.state.incidents.find((i) => i.id === incidentId);
    this.#patchIncident(incidentId, {
      status: incident?.status === "resolved" ? "resolved" : "analyzed",
      severity: report.severity,
      headline: report.headline,
      progress: null
    });
    this.#alert({
      type: "alert",
      level: report.severity === "sev1" ? "critical" : report.severity === "sev2" ? "warning" : "info",
      title: `Investigation ${incidentId} finished: ${report.severity.toUpperCase()}`,
      detail: report.headline
    });
  }

  @callable()
  getIncidentReport(incidentId: string): IncidentReport | null {
    this.#ensureTables();
    const [row] = this.sql<{
      incident_id: string;
      severity: IncidentReport["severity"];
      category: string;
      headline: string;
      report: string;
      generated_by: IncidentReport["generatedBy"];
      created_at: number;
    }>`SELECT * FROM incident_reports WHERE incident_id = ${incidentId}`;
    if (!row) return null;
    return {
      incidentId: row.incident_id,
      severity: row.severity,
      category: row.category,
      headline: row.headline,
      reportMarkdown: row.report,
      generatedBy: row.generated_by,
      createdAt: row.created_at
    };
  }

  @callable()
  resolveIncident(incidentId: string): boolean {
    const incident = this.state.incidents.find((i) => i.id === incidentId);
    if (!incident || incident.status === "investigating") return false;
    this.#patchIncident(incidentId, { status: "resolved", resolvedAt: Date.now() });
    return true;
  }

  async onWorkflowProgress(_workflowName: string, _workflowId: string, progress: unknown) {
    const p = progress as { incidentId?: string; step?: string; message?: string; percent?: number };
    if (!p.incidentId) return;
    const incident = this.state.incidents.find((i) => i.id === p.incidentId);
    if (incident?.status !== "investigating") return;
    this.#patchIncident(p.incidentId, {
      progress: {
        step: p.step ?? "running",
        message: p.message ?? "",
        percent: Math.min(1, Math.max(0, p.percent ?? 0))
      }
    });
  }

  async onWorkflowError(_workflowName: string, workflowId: string, error: string) {
    const incident = this.state.incidents.find((i) => i.workflowId === workflowId);
    if (!incident) return;
    this.#patchIncident(incident.id, {
      status: "failed",
      headline: `Investigation failed: ${error.slice(0, 200)}`,
      progress: null
    });
    this.#alert({ type: "alert", level: "warning", title: `Investigation ${incident.id} failed`, detail: error });
  }

  #upsertIncident(incident: Incident) {
    const others = this.state.incidents.filter((i) => i.id !== incident.id);
    let incidents = [incident, ...others];
    // Cap the list, but never drop an investigation that's still running.
    while (incidents.length > LIMITS.maxIncidents) {
      let idx = -1;
      for (let n = incidents.length - 1; n >= 0; n--) {
        if (incidents[n].status !== "investigating") {
          idx = n;
          break;
        }
      }
      if (idx === -1) break;
      incidents = incidents.filter((_, n) => n !== idx);
    }
    this.setState({ ...this.state, incidents });
  }

  #patchIncident(id: string, patch: Partial<Incident>) {
    this.setState({
      ...this.state,
      incidents: this.state.incidents.map((i) => (i.id === id ? { ...i, ...patch } : i))
    });
  }

  #alert(message: AlertMessage) {
    this.broadcast(JSON.stringify(message));
  }
}
