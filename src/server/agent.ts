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
  streamText,
  wrapLanguageModel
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
import { fitContext } from "./context";
import { chatSystemPrompt } from "./prompts";
import {
  allow,
  DailyBudgetError,
  guardHost,
  guardModelCall,
  guardVisitorProbe,
  isQuotaError,
  LimitError,
  visitorKey
} from "./ratelimit";
import { summarizeChecks, type CheckRow, type CheckSummary } from "./stats";
import { BrokenToolCallError, llamaToolCalls } from "./toolcalls";
import { createTools } from "./tools";
import { userTarget } from "./validate";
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
  cooldown: `It was investigated less than ${LIMITS.investigationCooldownMinutes} minutes ago. If it stays down, a new investigation will follow.`,
  limited: "This demo's daily limit for automatic investigations is used up. You can still start one yourself.",
  failed: "The investigation couldn't start."
} as const;

/** Every investigation slot of this session is taken. */
class NoSlotError extends LimitError {}

const WORKFLOW = "INCIDENT_WORKFLOW";
const MINUTE = 60_000;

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
    // Who added each monitor, so its automatic investigations count against
    // that visitor. Kept out of the agent state, which is sent to the browser.
    this.sql`CREATE TABLE IF NOT EXISTS monitor_owners (
      monitor_id TEXT PRIMARY KEY,
      visitor TEXT NOT NULL
    )`;
    this.#tablesReady = true;
  }

  async onStart() {
    this.#ensureTables();
    this.#pruneChecks();
    // Re-arm the monitor loop after a deploy or eviction.
    await this.#syncMonitorSchedule();
    // A restart can interrupt an investigation as it starts.
    if (this.state.incidents.some((i) => i.status === "investigating")) await this.#scheduleInvestigationCheck();
  }

  async onConnect(connection: Connection, ctx: ConnectionContext) {
    // Remember each connection's visitor for the per-visitor rate limits.
    connection.setState({ ip: visitorKey(ctx.request.headers.get("cf-connecting-ip") ?? "local") });
    await this.#postponeExpiry();
  }

  /** Restarts the countdown to deleting this session. */
  async #postponeExpiry() {
    for (const s of await this.listSchedules()) {
      if (s.callback === "expireSession") await this.cancelSchedule(s.id);
    }
    await this.schedule(LIMITS.sessionIdleDays * 86_400, "expireSession");
  }

  /** Scheduled callback: deletes a session nobody has opened for a week, so storage doesn't grow forever. */
  async expireSession() {
    const inUse = [...this.getConnections()].length > 0 || this.state.monitors.length > 0;
    if (inUse) await this.schedule(LIMITS.sessionIdleDays * 86_400, "expireSession");
    else await this.destroy();
  }

  #pruneChecks() {
    this.#ensureTables();
    this.sql`DELETE FROM checks WHERE ts < ${Date.now() - LIMITS.checkRetentionDays * 86_400_000}`;
  }

  /** Visitor (see visitorKey) behind the WebSocket that triggered this call, or null for alarms and workflows. */
  #callerIp(): string | null {
    const state = getCurrentAgent().connection?.state as { ip?: string } | null | undefined;
    return state?.ip ?? null;
  }

  // -------------------------------------------------------------------------
  // Chat
  // -------------------------------------------------------------------------

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const ip = this.#callerIp();
    try {
      await guardModelCall(this.env, ip);
    } catch (err) {
      if (err instanceof LimitError) return plainReply(err.message);
      throw err;
    }
    const ai = createAI({ binding: this.env.AI });

    // Send only the recent turns that fit. Older turns stay in storage and in the UI.
    const recent = fitContext(this.messages, CONTEXT_MESSAGES);

    const result = streamText({
      model: wrapLanguageModel({
        model: ai(MODEL_ID, { sessionAffinity: this.sessionAffinity }),
        middleware: llamaToolCalls
      }),
      system: chatSystemPrompt(this.state, new Date()),
      messages: pruneMessages({
        messages: await convertToModelMessages(recent),
        toolCalls: "before-last-2-messages"
      }),
      tools: createTools(this),
      temperature: 0.2,
      stopWhen: stepCountIs(6),
      // Each step is another model call, so each one counts. The first was counted above.
      prepareStep: async ({ stepNumber }) => {
        if (stepNumber > 0) await guardModelCall(this.env, ip);
        return {};
      },
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse({
      // Send the client a readable reason instead of a generic failure.
      onError: (error) => {
        if (error instanceof LimitError || error instanceof BrokenToolCallError) return error.message;
        console.error("chat stream error", error);
        if (isQuotaError(error)) return new DailyBudgetError().message;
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
   * against the app-wide per-host limit. Checks a visitor asks for also count
   * against that visitor. Throws LimitError when a limit is reached.
   */
  async probe(
    url: string,
    { reuseRecent = false, scheduled = false } = {}
  ): Promise<HttpCheckResult & { reused?: boolean }> {
    const cached = reuseRecent ? this.#recentChecks.get(url, Date.now()) : undefined;
    if (cached) return { ...cached, reused: true };
    await this.#guardCaller();
    const result = await httpCheck(url, { timeoutMs: 8000, guard: (host) => guardHost(this.env, host, scheduled) });
    this.#recentChecks.set(url, result);
    return result;
  }

  async #guardCaller() {
    const ip = this.#callerIp();
    if (ip) await guardVisitorProbe(this.env, ip);
  }

  /** Edge trace for the chat. Counts against the same limits as a probe. */
  async trace(hostname: string): Promise<TraceResult> {
    await this.#guardCaller();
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
    const target = userTarget(rawUrl);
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
    const ip = this.#callerIp();
    if (ip) {
      const mine = await allow(this.env, "monitor", `ip:${ip}`);
      if (!mine.ok) {
        throw new LimitError(`You've added ${LIMITS.newMonitorsPerDay} monitors in a day, which is this demo's limit.`);
      }
      // Another call may have added a monitor while this one waited.
      if (this.state.monitors.some((m) => m.url === url) || this.state.monitors.length >= LIMITS.maxMonitors) {
        return this.addMonitor(rawUrl, intervalMinutes);
      }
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
    if (ip) {
      this.#ensureTables();
      this.sql`INSERT OR REPLACE INTO monitor_owners (monitor_id, visitor) VALUES (${monitor.id}, ${ip})`;
    }
    await this.#syncMonitorSchedule();

    // Run the first check right away so the user gets a baseline immediately.
    // If the per-host limit is reached, the scheduled check picks it up later.
    try {
      await this.#checkMonitor(monitor, "monitor");
    } catch (err) {
      if (!(err instanceof LimitError)) throw err;
    }
    return this.state.monitors.find((m) => m.id === monitor.id) ?? monitor;
  }

  @callable()
  async removeMonitor(monitorId: string): Promise<boolean> {
    const before = this.state.monitors.length;
    this.#dropMonitors([monitorId]);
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
    await this.#checkMonitor(monitor, "manual");
    return this.state.monitors.find((m) => m.id === monitorId) ?? null;
  }

  #checksInFlight = new Map<string, Promise<void>>();

  /**
   * Probes a monitor and applies the result. If a check of the same monitor is
   * already running, this waits for that one, so a double-click or a click
   * during a scheduled check can't count one blip twice.
   */
  #checkMonitor(monitor: Monitor, source: "monitor" | "manual", scheduled = false): Promise<void> {
    const running = this.#checksInFlight.get(monitor.id);
    if (running) return running;
    const check = (async () => {
      const result = await this.probe(monitor.url, { scheduled });
      this.recordCheck(monitor.url, result, source);
      await this.#applyMonitorResult(monitor.id, result);
    })().finally(() => this.#checksInFlight.delete(monitor.id));
    this.#checksInFlight.set(monitor.id, check);
    return check;
  }

  /** Scheduled callback: runs every 60s while at least one monitor exists. */
  async runMonitorChecks() {
    const now = Date.now();
    const live = this.state.monitors.filter((m) => m.expiresAt > now);
    if (live.length !== this.state.monitors.length) {
      const expired = this.state.monitors.filter((m) => m.expiresAt <= now);
      this.#dropMonitors(expired.map((m) => m.id));
      this.#alert({
        type: "alert",
        level: "info",
        title: `Stopped watching ${expired.length} expired monitor(s)`,
        detail: expired.map((m) => m.url).join(", ")
      });
    }

    const due = live.filter((m) => isDue(m, now));
    await Promise.all(
      due.map((m) =>
        this.#checkMonitor(m, "monitor", true).catch((err) => {
          // Our own limit: try again next round. The panel marks the monitor as overdue.
          if (!(err instanceof LimitError)) console.error(`check of ${m.url} failed`, err);
        })
      )
    );

    await this.#reconcileInvestigations();
    // Outages that had to wait for a free investigation slot.
    for (const m of this.state.monitors) {
      if (m.investigationPending && m.lastStatus === "down") await this.#investigateOutage(m.id);
    }

    this.#pruneChecks();
    await this.#syncMonitorSchedule();
  }

  async #applyMonitorResult(monitorId: string, result: HttpCheckResult) {
    // Re-read state: the monitor may have been removed while we were probing.
    const monitor = this.state.monitors.find((m) => m.id === monitorId);
    if (!monitor) return;

    // The rules live in monitoring.ts (applyCheck), where they are unit tested.
    const { monitor: next, event } = applyCheck(monitor, result);
    this.#setMonitors(this.state.monitors.map((m) => (m.id === monitorId ? next : m)));
    const isOpen = (i: Incident) => i.url === monitor.url && (i.status === "investigating" || i.status === "analyzed");
    if (next.lastStatus === "up" && event?.kind !== "recovered") {
      // An outage that ended in rate limiting, then a failure, never got its "recovered" event.
      for (const i of this.state.incidents.filter((i) => isOpen(i) && i.source === "monitor")) {
        this.#patchIncident(i.id, { status: "resolved", resolvedAt: Date.now() });
      }
    }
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
      const downMinutes =
        event.downSince === null ? undefined : Math.max(1, Math.round((event.upAt - event.downSince) / MINUTE));
      for (const i of this.state.incidents.filter(isOpen)) {
        // Only an incident from this outage gets its duration.
        const during = event.downSince !== null && i.openedAt >= event.downSince;
        this.#patchIncident(i.id, {
          status: "resolved",
          resolvedAt: Date.now(),
          ...(during && downMinutes ? { downMinutes } : {})
        });
      }
      this.#alert({
        type: "alert",
        level: "success",
        title: `${monitor.url} recovered`,
        detail: downMinutes
          ? `It was down for about ${downMinutes} min (now HTTP ${result.status}, ${result.latencyMs} ms).`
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
    const now = Date.now();
    const action = outageAction(this.state.incidents, monitor.url, monitor.downSince ?? now, now);
    this.#patchMonitor(monitorId, { investigationPending: action === "wait" || action === "cooldown" });
    if (action !== "start") return action;

    const reason = monitor.lastError ?? `HTTP ${monitor.lastHttpStatus}`;
    try {
      this.#requireSlot(); // before counting against the daily limit
      const [owner] = this.sql<{ visitor: string }>`SELECT visitor FROM monitor_owners WHERE monitor_id = ${monitorId}`;
      const key = owner ? `ip:${owner.visitor}` : `monitor:${monitorId}`;
      if (!(await allow(this.env, "autoInvestigation", key)).ok) {
        this.#patchMonitor(monitorId, { investigationPending: true });
        return "limited";
      }
      await this.#openInvestigation(
        monitor.url,
        `Monitor saw ${monitor.consecutiveFailures} consecutive failed checks (${reason}).`,
        "monitor",
        owner?.visitor ?? null
      );
      return "start";
    } catch (err) {
      if (err instanceof NoSlotError) {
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

  #dropMonitors(ids: string[]) {
    this.#setMonitors(this.state.monitors.filter((m) => !ids.includes(m.id)));
    this.#ensureTables();
    for (const id of ids) this.sql`DELETE FROM monitor_owners WHERE monitor_id = ${id}`;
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
    const target = userTarget(rawUrl);
    if (!target.ok) throw new Error(target.reason);
    const url = target.url.toString();

    // A slot may be held by an investigation that died without saying so.
    await this.#reconcileInvestigations();
    this.#requireSlot();
    const ip = this.#callerIp();
    const limited = ip ? await allow(this.env, "investigation", `ip:${ip}`) : null;
    if (limited && !limited.ok) {
      throw new LimitError(
        `You've started ${LIMITS.investigationsPerMinute} investigations in the last minute. Try again in ${limited.retryAfterSeconds} s.`
      );
    }
    // Only this agent opens incidents as "monitor", whatever a client sends.
    return this.#openInvestigation(url, symptom, source === "chat" ? "chat" : "ui", ip);
  }

  #requireSlot() {
    const running = this.state.incidents.filter((i) => i.status === "investigating").length;
    if (running >= LIMITS.maxConcurrentInvestigations) {
      throw new NoSlotError(`${running} investigations are already running. Wait for one to finish first.`);
    }
  }

  async #openInvestigation(
    url: string,
    symptom: string,
    source: Incident["source"],
    visitor: string | null
  ): Promise<Incident> {
    this.#requireSlot();
    // Saved with the incident before the workflow exists, so that a restart in
    // between leaves an incident whose workflow can be looked up.
    const workflowId = `wf_${crypto.randomUUID()}`;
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
      workflowId,
      progress: { step: "queued", message: "Starting workflow", percent: 0.02 }
    };
    this.#upsertIncident(incident);

    try {
      const params: InvestigationParams = { incidentId: incident.id, url, symptom: incident.symptom, visitor };
      await this.runWorkflow(WORKFLOW, params, { id: workflowId, metadata: { incidentId: incident.id } });
      await this.#scheduleInvestigationCheck();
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

  async #scheduleInvestigationCheck() {
    await this.schedule(LIMITS.investigationStaleMinutes * 60 + 5, "checkInvestigations");
  }

  /** Scheduled callback: catches investigations that ended without reporting back. */
  async checkInvestigations() {
    await this.#reconcileInvestigations();
    if (this.state.incidents.some((i) => i.status === "investigating")) await this.#scheduleInvestigationCheck();
  }

  /**
   * Asks Workflows about each investigation that has run too long, and closes
   * the ones that are over. Without this, a lost workflow would hold one of
   * the session's slots forever.
   */
  async #reconcileInvestigations() {
    const age = (i: Incident) => Date.now() - i.openedAt;
    const stale = this.state.incidents.filter(
      (i) => i.status === "investigating" && age(i) > LIMITS.investigationStaleMinutes * MINUTE
    );
    for (const i of stale) {
      let running = false;
      try {
        const { status } = i.workflowId ? await this.getWorkflowStatus(WORKFLOW, i.workflowId) : { status: "unknown" };
        running = ["queued", "running", "waiting", "paused", "waitingForPause"].includes(status);
      } catch (err) {
        // Only "no such workflow" is an answer. Anything else may be a passing problem.
        running = !/not.?found|does not exist/i.test(String(err));
      }
      if (running && age(i) < LIMITS.investigationMaxMinutes * MINUTE) continue;
      if (running) await this.#stopWorkflow(i);
      if (this.state.incidents.find((x) => x.id === i.id)?.status !== "investigating") continue;
      this.#failInvestigation(i.id, "the workflow stopped without sending a report");
    }
  }

  async #stopWorkflow(incident: Incident) {
    if (!incident.workflowId) return;
    await this.terminateWorkflow(incident.workflowId).catch((err: unknown) =>
      console.warn(`couldn't stop the workflow of ${incident.id}`, err)
    );
  }

  #failInvestigation(incidentId: string, reason: string) {
    const incident = this.state.incidents.find((i) => i.id === incidentId);
    if (incident?.status !== "investigating") return;
    this.#patchIncident(incidentId, {
      status: "failed",
      headline: `Investigation failed: ${reason.slice(0, 200)}`,
      progress: null
    });
    this.#alert({ type: "alert", level: "warning", title: `Investigation ${incidentId} failed`, detail: reason });
    // If a monitor asked for it and the endpoint is still down, try again
    // next round. outageAction gives up after a few failures.
    const monitor = this.state.monitors.find((m) => m.url === incident.url);
    if (incident.source === "monitor" && monitor?.lastStatus === "down") {
      this.#patchMonitor(monitor.id, { investigationPending: true });
    }
  }

  /** Called by IncidentWorkflow over RPC when the report is ready. */
  completeInvestigation(incidentId: string, report: Omit<IncidentReport, "createdAt">) {
    this.#ensureTables();
    const incident = this.state.incidents.find((i) => i.id === incidentId);
    if (!incident) return; // dropped from the list, so nobody could open the report
    const createdAt = Date.now();
    this.sql`INSERT OR REPLACE INTO incident_reports
      (incident_id, severity, category, headline, report, generated_by, created_at)
      VALUES (${incidentId}, ${report.severity ?? "none"}, ${report.category}, ${report.headline},
              ${report.reportMarkdown}, ${report.generatedBy}, ${createdAt})`;

    this.#patchIncident(incidentId, {
      status: incident.status === "resolved" ? "resolved" : "analyzed",
      severity: report.severity,
      headline: report.headline,
      progress: null
    });
    this.#alert({
      type: "alert",
      level: report.severity === "sev1" ? "critical" : report.severity === "sev2" ? "warning" : "info",
      title: `Investigation ${incidentId} finished${report.severity ? `: ${report.severity.toUpperCase()}` : ""}`,
      detail: report.headline
    });
  }

  @callable()
  getIncidentReport(incidentId: string): IncidentReport | null {
    this.#ensureTables();
    const [row] = this.sql<{
      incident_id: string;
      severity: NonNullable<IncidentReport["severity"]> | "none";
      category: string;
      headline: string;
      report: string;
      generated_by: IncidentReport["generatedBy"];
      created_at: number;
    }>`SELECT * FROM incident_reports WHERE incident_id = ${incidentId}`;
    if (!row) return null;
    return {
      incidentId: row.incident_id,
      severity: row.severity === "none" ? null : row.severity,
      category: row.category,
      headline: row.headline,
      reportMarkdown: row.report,
      generatedBy: row.generated_by,
      createdAt: row.created_at
    };
  }

  @callable()
  async resolveIncident(incidentId: string): Promise<boolean> {
    const incident = this.state.incidents.find((i) => i.id === incidentId);
    if (!incident) return false;
    if (incident.status === "investigating") {
      // A normal run finishes long before this, so it must be stuck.
      if (Date.now() - incident.openedAt < LIMITS.investigationStaleMinutes * MINUTE) return false;
      await this.#stopWorkflow(incident);
    }
    this.#patchIncident(incidentId, { status: "resolved", resolvedAt: Date.now(), progress: null });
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
    if (incident) this.#failInvestigation(incident.id, error);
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
      this.#ensureTables();
      this.sql`DELETE FROM incident_reports WHERE incident_id = ${incidents[idx].id}`;
      if (incidents[idx].workflowId) this.deleteWorkflow(incidents[idx].workflowId!);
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
