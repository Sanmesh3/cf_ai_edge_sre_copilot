// Types shared by the Worker and the React client. The client receives
// `AgentState` over the agent's WebSocket whenever the server calls setState.

// "limited": the host answered but rate-limited the probe (HTTP 429 or a bot
// challenge). It is up, but the check measured nothing, so it never counts as a failure.
export type MonitorStatus = "pending" | "up" | "degraded" | "down" | "limited";

export interface Monitor {
  id: string;
  url: string;
  intervalMinutes: number;
  createdAt: number;
  /** Monitors expire so abandoned demo sessions stop generating traffic. */
  expiresAt: number;
  lastCheckedAt: number | null;
  lastStatus: MonitorStatus;
  lastHttpStatus: number | null;
  lastLatencyMs: number | null;
  lastColo: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  /** When the current run of failed checks began. Null while the host answers. */
  downSince?: number | null;
  /** The last failure that counted. Failures seconds apart are one blip, not two. */
  lastFailureAt?: number | null;
  /** When a host that was down first answered again, if only with a 429. Its downtime ends here. */
  answeredAt?: number | null;
  /** The outage still needs an investigation that couldn't start yet. Retried every minute. */
  investigationPending?: boolean;
  /** Rate-limited checks in a row. Each one doubles the wait before the next check. */
  limitedStreak?: number;
  /** While a host is rate-limiting us, don't check it again before this time. */
  backoffUntil?: number | null;
}

export type Severity = "sev1" | "sev2" | "sev3";

export type IncidentStatus =
  | "investigating" // workflow running
  | "analyzed" // workflow finished, report available
  | "resolved" // monitor recovered (or user closed it)
  | "failed"; // workflow errored

export interface InvestigationProgress {
  step: string;
  message: string;
  percent: number;
}

export interface Incident {
  id: string;
  url: string;
  symptom: string;
  source: "chat" | "monitor" | "ui";
  status: IncidentStatus;
  /** Null until the report is ready, and when the finding isn't an incident (healthy, for example). */
  severity: Severity | null;
  headline: string | null;
  openedAt: number;
  resolvedAt: number | null;
  /** How long the endpoint was down, once a monitor saw it recover. */
  downMinutes?: number;
  workflowId: string | null;
  progress: InvestigationProgress | null;
}

export interface AgentState {
  monitors: Monitor[];
  incidents: Incident[];
}

export interface IncidentReport {
  incidentId: string;
  severity: Severity | null;
  category: string;
  headline: string;
  reportMarkdown: string;
  generatedBy: "llm" | "rules";
  createdAt: number;
}

/** Messages the agent pushes to clients outside the chat stream. */
export type AlertMessage = {
  type: "alert";
  level: "info" | "warning" | "critical" | "success";
  title: string;
  detail?: string;
};

export const LIMITS = {
  maxMonitors: 5,
  minIntervalMinutes: 1,
  maxIntervalMinutes: 60,
  defaultIntervalMinutes: 5,
  monitorTtlHours: 24,
  failuresBeforeIncident: 2,
  maxIncidents: 20,
  maxConcurrentInvestigations: 2,
  /** An investigation normally takes about a minute. After this long, ask Workflows what happened to it. */
  investigationStaleMinutes: 5,
  /** After this long an investigation is stopped, whatever its workflow says. */
  investigationMaxMinutes: 30,
  /** An endpoint that keeps failing and recovering is investigated once per this period. */
  investigationCooldownMinutes: 30,
  /** Failed attempts to investigate one outage before giving up on it. */
  maxInvestigationAttempts: 2,
  checkRetentionDays: 7,
  /** A session nobody opens for this long is deleted, along with everything in it. */
  sessionIdleDays: 7,
  maxUrlChars: 500,
  maxMessageChars: 8000,
  /** A chat check reuses a result for the same URL from the last few seconds. */
  checkCacheSeconds: 15,
  /** Voice recordings are capped client-side at 30 s; this is the server-side guard. */
  maxAudioBytes: 750_000,
  // Rate limits, enforced exactly by the RateLimiter Durable Object (ratelimit.ts).
  probesPerHostPerMinute: 30,
  /** The part of the host limit only scheduled checks can use, so visitors can't starve monitors. */
  reservedForMonitorsPerHost: 10,
  probesPerSitePerMinute: 60,
  reservedForMonitorsPerSite: 20,
  probesPerVisitorPerMinute: 30,
  aiCallsPerMinute: 30,
  /**
   * For the whole app. Workers AI's free plan gives 10,000 neurons per UTC day,
   * and a typical call here uses about 100 (3,000 tokens in, 100 out).
   */
  aiCallsPerDay: 90,
  /** One visitor's share of that, so nobody can use up the day for everyone else. */
  aiCallsPerVisitorPerDay: 30,
  investigationsPerMinute: 5,
  newMonitorsPerDay: 30,
  autoInvestigationsPerDay: 20
} as const;

export const MODEL_ID = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
