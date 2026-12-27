import { Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { CheckRow } from "../../server/stats";
import type { AgentState, Incident, IncidentReport, Monitor, Severity } from "../../shared/types";
import { isOverdue } from "../../shared/monitor";
import { LIMITS } from "../../shared/types";
import { ago, cx, hostOf, useNow } from "../lib";
import { Markdown } from "./Markdown";
import { StripChart } from "./StripChart";
import { Button, Colo, Dot, type Tone } from "./ui";

export interface OpsActions {
  addMonitor(url: string, intervalMinutes: number): Promise<unknown>;
  removeMonitor(id: string): Promise<unknown>;
  checkNow(id: string): Promise<unknown>;
  investigate(url: string, symptom: string): Promise<unknown>;
  resolveIncident(id: string): Promise<unknown>;
  getReport(id: string): Promise<IncidentReport | null>;
  getRecentChecks(url: string): Promise<CheckRow[]>;
}

/** A monitor's state in a word. "degraded" covers two cases that need different fixes. */
export function monitorStatus(m: Monitor, now: number): { word: string; tone: Tone } {
  // An old "Up" isn't a current one.
  if (isOverdue(m, now)) return { word: "Not checked recently", tone: "neutral" };
  switch (m.lastStatus) {
    case "up":
      return { word: "Up", tone: "ok" };
    case "down":
      return { word: "Down", tone: "bad" };
    case "limited":
      return { word: "Up, rate limited", tone: "neutral" };
    case "pending":
      return { word: "First check", tone: "neutral" };
    case "degraded":
      return m.lastError || (m.lastHttpStatus !== null && m.lastHttpStatus >= 400)
        ? { word: "Rejecting requests", tone: "warn" }
        : { word: "Slow", tone: "warn" };
  }
}

const INCIDENT_STATUS: Record<Incident["status"], string> = {
  investigating: "Investigating",
  analyzed: "Report ready",
  resolved: "Resolved",
  failed: "Failed"
};

const SEV_TEXT: Record<Severity, string> = { sev1: "text-bad", sev2: "text-warn", sev3: "text-ink-2" };

export function OpsPanel({
  state,
  visible,
  actions,
  onError
}: {
  state: AgentState | undefined;
  visible: boolean;
  actions: OpsActions;
  onError: (message: string) => void;
}) {
  const now = useNow();
  const [reportFor, setReportFor] = useState<Incident | null>(null);
  const monitors = state?.monitors ?? [];
  const incidents = state?.incidents ?? [];

  const run = (p: Promise<unknown>) => p.catch((e: Error) => onError(e.message));

  return (
    <aside
      aria-label="Monitors and incidents"
      className={cx(
        "min-h-0 w-full flex-col gap-10 overflow-y-auto bg-deep px-4 py-6 sm:px-6 lg:flex lg:w-[400px] lg:shrink-0 lg:border-l lg:border-line",
        visible ? "flex" : "hidden"
      )}
    >
      <section>
        <PanelHeader title="Watched endpoints" count={`${monitors.length} of ${LIMITS.maxMonitors}`} />
        <AddMonitor disabled={monitors.length >= LIMITS.maxMonitors} onAdd={(u, i) => run(actions.addMonitor(u, i))} />
        {monitors.length === 0 ? (
          <Empty>Add a URL to check it on a schedule. Two failures in a row open an incident. Alerts show in this page, so keep it open.</Empty>
        ) : (
          <ul className="mt-2 divide-y divide-line">
            {monitors.map((m) => (
              <MonitorRow key={m.id} monitor={m} now={now} actions={actions} run={run} />
            ))}
          </ul>
        )}
      </section>

      <section>
        <PanelHeader title="Incidents" count={String(incidents.length)} />
        {incidents.length === 0 ? (
          <Empty>None in this session. Investigations show their progress and report here.</Empty>
        ) : (
          <ul className="divide-y divide-line">
            {incidents.map((i) => (
              <IncidentRow
                key={i.id}
                incident={i}
                now={now}
                onOpen={() => setReportFor(i)}
                onResolve={() => run(actions.resolveIncident(i.id))}
              />
            ))}
          </ul>
        )}
      </section>

      <HowItWorks />

      {reportFor && <ReportDialog incident={reportFor} load={actions.getReport} onClose={() => setReportFor(null)} />}
    </aside>
  );
}

function PanelHeader({ title, count }: { title: string; count: string }) {
  return (
    <div className="mb-3 flex items-baseline justify-between">
      <h2 className="text-[15px] leading-6 font-medium text-ink">{title}</h2>
      <span className="font-mono text-xs text-ink-3">{count}</span>
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="mt-3 text-[13px] leading-5 text-ink-3">{children}</p>;
}

function AddMonitor({ disabled, onAdd }: { disabled: boolean; onAdd: (url: string, interval: number) => void }) {
  const [url, setUrl] = useState("");
  const [interval, setIntervalMinutes] = useState(5);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    onAdd(url.trim(), interval);
    setUrl("");
  };
  const field =
    "h-10 rounded-lg border border-line bg-card text-base text-ink transition-colors hover:border-line-strong disabled:opacity-40 sm:text-[13px]";
  return (
    <form onSubmit={submit} className="flex gap-2">
      <input
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        disabled={disabled}
        aria-label="URL to watch"
        placeholder={disabled ? "Remove one to add another" : "example.com/health"}
        className={cx(field, "min-w-0 flex-1 px-3 placeholder:text-ink-3")}
      />
      <select
        value={interval}
        onChange={(e) => setIntervalMinutes(Number(e.target.value))}
        disabled={disabled}
        className={cx(field, "px-2")}
        aria-label="Check interval"
      >
        {[1, 2, 5, 15, 30, 60].map((n) => (
          <option key={n} value={n}>
            {n} min
          </option>
        ))}
      </select>
      <Button type="submit" disabled={disabled || !url.trim()} className="h-10">
        Watch
      </Button>
    </form>
  );
}

function MonitorRow({
  monitor: m,
  now,
  actions,
  run
}: {
  monitor: Monitor;
  now: number;
  actions: OpsActions;
  run: (p: Promise<unknown>) => void;
}) {
  const [history, setHistory] = useState<CheckRow[]>([]);
  useEffect(() => {
    let live = true;
    actions
      .getRecentChecks(m.url)
      .then((rows) => live && setHistory(rows))
      .catch(() => {});
    return () => {
      live = false;
    };
    // Refetch whenever a new check lands.
  }, [m.url, m.lastCheckedAt]);

  const { word, tone } = monitorStatus(m, now);
  const overdue = isOverdue(m, now);
  const waiting = m.lastStatus === "limited" && m.backoffUntil && m.backoffUntil > now;

  return (
    <li className="py-4">
      <div className="flex items-baseline justify-between gap-4">
        <span className="truncate text-[15px] leading-6 text-ink" title={m.url}>
          {hostOf(m.url)}
        </span>
        <span className="shrink-0 font-mono text-[15px] leading-6 text-ink">
          {m.lastHttpStatus !== null && m.lastLatencyMs !== null ? `${m.lastLatencyMs} ms` : "–"}
        </span>
      </div>
      <div className="mt-1 flex items-center gap-2 text-[13px] leading-5 text-ink-2">
        <Dot tone={tone} />
        <span className={cx("truncate", tone === "bad" && "text-bad")}>
          {word}
          {!overdue && m.lastHttpStatus !== null && m.lastStatus !== "up" ? `, HTTP ${m.lastHttpStatus}` : ""}
        </span>
        <span className="ml-auto shrink-0 text-ink-3">{ago(m.lastCheckedAt, now)}</span>
        {m.lastColo && <Colo code={m.lastColo} />}
      </div>
      {m.lastError && <p className="mt-1 text-[13px] leading-5 break-words text-ink-2">{m.lastError}</p>}
      {overdue && (
        <p className="mt-1 text-[13px] leading-5 text-ink-2">
          Many visitors are checking this host, so this app is holding off. It tries again every minute
        </p>
      )}
      {waiting && (
        <p className="mt-1 text-[13px] leading-5 text-ink-2">
          Checking less often. Next in {Math.max(1, Math.round((m.backoffUntil! - now) / 60_000))} min
        </p>
      )}
      <StripChart rows={history} />
      <div className="mt-2 -ml-3 flex items-center">
        <Button quiet onClick={() => run(actions.checkNow(m.id))}>
          Check now
        </Button>
        <Button quiet onClick={() => run(actions.investigate(m.url, "Manual investigation from the monitor panel"))}>
          Investigate
        </Button>
        <span className="ml-auto text-[13px] text-ink-3">Every {m.intervalMinutes} min</span>
        <Button
          quiet
          onClick={() => run(actions.removeMonitor(m.id))}
          aria-label={`Stop watching ${hostOf(m.url)}`}
          title="Stop watching"
          className="-mr-2 ml-1 px-2"
        >
          <Trash2 size={16} strokeWidth={1.5} aria-hidden />
        </Button>
      </div>
    </li>
  );
}

function IncidentRow({
  incident: i,
  now,
  onOpen,
  onResolve
}: {
  incident: Incident;
  now: number;
  onOpen: () => void;
  onResolve: () => void;
}) {
  const hasReport = i.status === "analyzed" || (i.status === "resolved" && i.headline);
  const stuck = i.status === "investigating" && now - i.openedAt > LIMITS.investigationStaleMinutes * 60_000;
  return (
    <li className="py-4 first:pt-1">
      <div className="flex items-baseline justify-between gap-4">
        <span className="truncate text-[15px] leading-6 text-ink" title={i.url}>
          {hostOf(i.url)}
        </span>
        {i.severity && (
          <span className={cx("shrink-0 font-mono text-[13px]", i.status === "resolved" ? "text-ink-3" : SEV_TEXT[i.severity])}>
            {i.severity.toUpperCase()}
          </span>
        )}
      </div>
      <p className="mt-1 line-clamp-2 text-[13px] leading-5 text-ink-2">{i.headline ?? i.symptom}</p>
      {i.status === "investigating" && i.progress && (
        <div className="mt-3">
          <div className="h-0.5 overflow-hidden bg-raised">
            <div
              className="h-full origin-left bg-accent transition-transform duration-500"
              style={{ transform: `scaleX(${i.progress.percent})` }}
            />
          </div>
          <p role="status" className="mt-2 text-[13px] leading-5 text-ink-2">
            {i.progress.message}
          </p>
        </div>
      )}
      <p className="mt-2 text-[13px] leading-5 text-ink-3">
        <span className={cx(i.status === "failed" && "text-bad")}>{INCIDENT_STATUS[i.status]}</span>
        {i.source === "monitor" ? ", opened by a monitor " : ", opened "}
        {ago(i.openedAt, now)}
        {i.downMinutes ? `, down for ${i.downMinutes} min` : ""}
        <span className="float-right font-mono text-xs leading-5">{i.id}</span>
      </p>
      {(hasReport || stuck) && (
        <div className="mt-2 flex gap-1">
          {hasReport && <Button onClick={onOpen}>View report</Button>}
          {(i.status === "analyzed" || stuck) && (
            <Button quiet onClick={onResolve}>
              {stuck ? "Close" : "Resolve"}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

function ReportDialog({
  incident,
  load,
  onClose
}: {
  incident: Incident;
  load: (id: string) => Promise<IncidentReport | null>;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [report, setReport] = useState<IncidentReport | null | undefined>(undefined);
  useEffect(() => {
    load(incident.id)
      .then(setReport)
      .catch(() => setReport(null));
  }, [incident.id]);
  // A native modal dialog keeps focus inside, closes on Escape and gives focus back.
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      aria-labelledby="report-title"
      className="enter m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-2xl border border-line bg-card text-ink-2"
    >
      <div className="p-6 sm:p-8">
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap gap-x-3 font-mono text-[13px] leading-5 text-ink-3">
              {report?.severity && <span className={SEV_TEXT[report.severity]}>{report.severity.toUpperCase()}</span>}
              <span>{incident.id}</span>
              <span className="break-all">{hostOf(incident.url)}</span>
            </p>
            <h3 id="report-title" className="mt-2 text-xl leading-7 font-medium break-words text-ink">
              {report?.headline ?? incident.headline ?? "Investigation report"}
            </h3>
          </div>
          <Button quiet onClick={onClose} aria-label="Close" className="-mt-1 -mr-2 px-2">
            <X size={16} strokeWidth={1.5} aria-hidden />
          </Button>
        </div>
        <div className="mt-6 border-t border-line pt-6 text-[15px]">
          {report === undefined && <p>Loading the report</p>}
          {report === null && <p>No report is stored for this incident</p>}
          {report && (
            <>
              <Markdown>{report.reportMarkdown}</Markdown>
              <p className="mt-8 border-t border-line pt-4 text-[13px] leading-5 text-ink-3">
                {report.generatedBy === "llm"
                  ? "Written by Llama 3.3 from the evidence the checks collected"
                  : "Written by the triage rules, because the model was unavailable"}
                , {new Date(report.createdAt).toLocaleString()}
              </p>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}

function HowItWorks() {
  return (
    <details className="mt-auto border-t border-line pt-4 text-[13px] leading-5 text-ink-2">
      <summary className="cursor-pointer text-ink-2 transition-colors hover:text-ink">How this works</summary>
      <dl className="mt-3 grid grid-cols-[96px_minmax(0,1fr)] gap-x-4 gap-y-3">
        <dt className="text-ink">Chat</dt>
        <dd>Llama 3.3 70B on Workers AI picks the checks and explains the results. Whisper transcribes voice.</dd>
        <dt className="text-ink">Memory</dt>
        <dd>Your session is a Durable Object. Chat, monitors, incidents and check history stay in it until a week after your last visit.</dd>
        <dt className="text-ink">Monitors</dt>
        <dd>
          A scheduler runs every minute, for up to 24 hours. Two failures in a row open an incident. A 4xx or a rate limit means the site is
          up, so it doesn't count as a failure.
        </dd>
        <dt className="text-ink">Reports</dt>
        <dd>
          A Cloudflare Workflow collects DNS, three spaced HTTP probes, the edge trace and the recent baseline. Rules set
          the severity, then the model writes the report.
        </dd>
      </dl>
    </details>
  );
}
