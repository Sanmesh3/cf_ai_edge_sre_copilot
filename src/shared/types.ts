// Types shared by the Worker and the React client. The client receives
// `AgentState` over the agent's WebSocket whenever the server calls setState.

export type MonitorStatus = "pending" | "up" | "degraded" | "down";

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
  severity: Severity | null;
  headline: string | null;
  openedAt: number;
  resolvedAt: number | null;
  workflowId: string | null;
  progress: InvestigationProgress | null;
}

export interface AgentState {
  monitors: Monitor[];
  incidents: Incident[];
}

export interface IncidentReport {
  incidentId: string;
  severity: Severity;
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
  checkRetentionDays: 7
} as const;

export const MODEL_ID = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
