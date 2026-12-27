import { useEffect, useState, type FormEvent } from "react";
import type { CheckRow } from "../../server/stats";
import type { AgentState, Incident, IncidentReport, Monitor } from "../../shared/types";
import { LIMITS } from "../../shared/types";
import { ago, cx, hostOf, useNow } from "../lib";
import { Markdown } from "./Markdown";

export interface OpsActions {
  addMonitor(url: string, intervalMinutes: number): Promise<unknown>;
  removeMonitor(id: string): Promise<unknown>;
  checkNow(id: string): Promise<unknown>;
  investigate(url: string, symptom: string): Promise<unknown>;
  resolveIncident(id: string): Promise<unknown>;
  getReport(id: string): Promise<IncidentReport | null>;
  getRecentChecks(url: string): Promise<CheckRow[]>;
}

const STATUS_STYLE: Record<Monitor["lastStatus"], string> = {
  up: "bg-emerald-500",
  degraded: "bg-amber-400",
  down: "bg-red-500",
  limited: "bg-violet-400",
  pending: "bg-zinc-500 animate-pulse"
};

const SEV_STYLE: Record<string, string> = {
  sev1: "bg-red-500/15 text-red-300 ring-red-500/30",
  sev2: "bg-amber-500/15 text-amber-300 ring-amber-500/30",
  sev3: "bg-sky-500/15 text-sky-300 ring-sky-500/30"
};

export function OpsPanel({
  state,
  actions,
  onError
}: {
  state: AgentState | undefined;
  actions: OpsActions;
  onError: (message: string) => void;
}) {
  const now = useNow();
  const [reportFor, setReportFor] = useState<Incident | null>(null);
  const monitors = state?.monitors ?? [];
  const incidents = state?.incidents ?? [];

  const run = (p: Promise<unknown>) => p.catch((e: Error) => onError(e.message));

  return (
    <aside className="flex min-h-0 flex-col gap-6 max-h-[35dvh] shrink-0 overflow-y-auto border-t border-zinc-800 bg-zinc-950 px-4 py-5 lg:max-h-none lg:w-[400px] lg:border-t-0 lg:border-l">
      <section>
        <PanelHeader title="Watched endpoints" count={`${monitors.length}/${LIMITS.maxMonitors}`} />
        <AddMonitor disabled={monitors.length >= LIMITS.maxMonitors} onAdd={(u, i) => run(actions.addMonitor(u, i))} />
        {monitors.length === 0 ? (
          <Empty>Nothing watched yet. Add a URL above or ask in chat: “watch example.com every 5 minutes”.</Empty>
        ) : (
          <ul className="mt-3 flex flex-col gap-2">
            {monitors.map((m) => (
              <MonitorRow key={m.id} monitor={m} now={now} actions={actions} run={run} />
            ))}
          </ul>
        )}
      </section>

      <section>
        <PanelHeader title="Incidents" count={String(incidents.length)} />
        {incidents.length === 0 ? (
          <Empty>No incidents. Investigations run as durable Workflows and show their progress here.</Empty>
        ) : (
          <ul className="mt-3 flex flex-col gap-2">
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

      {reportFor && (
        <ReportModal incident={reportFor} load={actions.getReport} onClose={() => setReportFor(null)} />
      )}
    </aside>
  );
}

function PanelHeader({ title, count }: { title: string; count: string }) {
  return (
    <div className="mb-2 flex items-baseline justify-between">
      <h2 className="text-xs font-semibold tracking-wider text-zinc-400 uppercase">{title}</h2>
      <span className="text-xs text-zinc-600">{count}</span>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="mt-3 rounded-lg border border-dashed border-zinc-800 px-3 py-4 text-xs leading-relaxed text-zinc-500">{children}</p>;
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
  return (
    <form onSubmit={submit} className="flex gap-1.5">
      <input
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        disabled={disabled}
        placeholder={disabled ? "Monitor limit reached" : "api.example.com/health"}
        className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-200 placeholder:text-zinc-600 sm:text-xs focus:border-zinc-600 focus:outline-none disabled:opacity-50"
      />
      <select
        value={interval}
        onChange={(e) => setIntervalMinutes(Number(e.target.value))}
        disabled={disabled}
        className="rounded-md border border-zinc-800 bg-zinc-900 px-1.5 text-base text-zinc-300 focus:outline-none sm:text-xs"
        aria-label="Check interval"
      >
        {[1, 2, 5, 15, 30, 60].map((n) => (
          <option key={n} value={n}>
            {n}m
          </option>
        ))}
      </select>
      <button
        disabled={disabled || !url.trim()}
        className="rounded-md bg-zinc-800 px-2.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
      >
        Watch
      </button>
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

  return (
    <li className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3">
      <div className="flex items-center gap-2">
        <span className={cx("size-2 shrink-0 rounded-full", STATUS_STYLE[m.lastStatus])} />
        <span className="truncate text-sm font-medium text-zinc-200" title={m.url}>
          {hostOf(m.url)}
        </span>
        <span className="ml-auto shrink-0 text-xs text-zinc-500">every {m.intervalMinutes}m</span>
      </div>
      <div className="mt-1.5 flex items-center gap-3 text-xs text-zinc-400">
        <span>{m.lastHttpStatus ? `HTTP ${m.lastHttpStatus}` : m.lastError ? "error" : "–"}</span>
        <span>{m.lastLatencyMs !== null ? `${m.lastLatencyMs} ms` : "–"}</span>
        {m.lastColo && <span className="font-mono">{m.lastColo}</span>}
        <span className="ml-auto">{ago(m.lastCheckedAt, now)}</span>
      </div>
      {m.lastError && <p className="mt-1 truncate text-xs text-red-400" title={m.lastError}>{m.lastError}</p>}
      {m.lastStatus === "limited" && (
        <p className="mt-1 text-xs text-violet-300">
          Up, but the site is rate-limiting this monitor.
          {m.backoffUntil && m.backoffUntil > now ? ` Next check in ${Math.max(1, Math.round((m.backoffUntil - now) / 60_000))} min.` : ""}
        </p>
      )}
      <Sparkline rows={history} />
      <div className="mt-2 flex gap-1.5">
        <SmallButton onClick={() => run(actions.checkNow(m.id))}>Check now</SmallButton>
        <SmallButton onClick={() => run(actions.investigate(m.url, "Manual investigation from the monitor panel"))}>
          Investigate
        </SmallButton>
        <SmallButton onClick={() => run(actions.removeMonitor(m.id))} className="ml-auto hover:text-red-300">
          Remove
        </SmallButton>
      </div>
    </li>
  );
}

function Sparkline({ rows }: { rows: CheckRow[] }) {
  if (rows.length < 2) return null;
  const w = 340;
  const h = 28;
  const lat = rows.map((r) => r.latency_ms ?? 0);
  const max = Math.max(...lat, 1);
  const step = w / (rows.length - 1);
  const points = lat.map((v, i) => `${(i * step).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`);
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="mt-2 h-7 w-full" preserveAspectRatio="none" aria-label="Latency history">
      <polyline points={points.join(" ")} fill="none" stroke="rgb(251 146 60 / 0.8)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
      {rows.map((r, i) =>
        r.ok ? null : (
          // violet: rate-limited, amber: a 4xx (the host answered both times), red: a real failure
          <circle key={i} cx={i * step} cy={h - 4} r="2.5" fill={r.throttled ? "rgb(167 139 250)" : r.status !== null && r.status < 500 ? "rgb(251 191 36)" : "rgb(239 68 68)"} />
        )
      )}
    </svg>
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
  return (
    <li className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3">
      <div className="flex items-center gap-2">
        <span className="font-mono text-xs text-zinc-500">{i.id}</span>
        {i.severity && (
          <span className={cx("rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ring-1", SEV_STYLE[i.severity])}>
            {i.severity}
          </span>
        )}
        <span
          className={cx(
            "ml-auto text-xs",
            i.status === "investigating" && "text-amber-300",
            i.status === "analyzed" && "text-sky-300",
            i.status === "resolved" && "text-emerald-400",
            i.status === "failed" && "text-red-400"
          )}
        >
          {i.status}
        </span>
      </div>
      <p className="mt-1 truncate text-sm text-zinc-200" title={i.url}>
        {hostOf(i.url)}
      </p>
      <p className="mt-0.5 line-clamp-2 text-xs text-zinc-400">{i.headline ?? i.symptom}</p>
      {i.status === "investigating" && i.progress && (
        <div className="mt-2">
          <div className="h-1 overflow-hidden rounded-full bg-zinc-800">
            <div className="h-full rounded-full bg-amber-400 transition-all duration-500" style={{ width: `${Math.round(i.progress.percent * 100)}%` }} />
          </div>
          <p className="mt-1 text-[11px] text-zinc-500">{i.progress.message}</p>
        </div>
      )}
      <div className="mt-2 flex items-center gap-1.5">
        <span className="text-[11px] text-zinc-600">
          {i.source === "monitor" ? "auto-opened by monitor" : "opened"} {ago(i.openedAt, now)}
        </span>
        {(i.status === "analyzed" || (i.status === "resolved" && i.severity)) && (
          <SmallButton onClick={onOpen} className="ml-auto">
            View report
          </SmallButton>
        )}
        {i.status === "analyzed" && <SmallButton onClick={onResolve}>Resolve</SmallButton>}
      </div>
    </li>
  );
}

function ReportModal({
  incident,
  load,
  onClose
}: {
  incident: Incident;
  load: (id: string) => Promise<IncidentReport | null>;
  onClose: () => void;
}) {
  const [report, setReport] = useState<IncidentReport | null | undefined>(undefined);
  useEffect(() => {
    load(incident.id).then(setReport).catch(() => setReport(null));
  }, [incident.id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div
        className="max-h-[85dvh] w-full max-w-2xl overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950 p-4 sm:p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-start gap-3">
          <div className="min-w-0">
            <p className="font-mono text-xs text-zinc-500">
              {incident.id} · {hostOf(incident.url)}
            </p>
            <h3 className="mt-1 text-lg font-semibold text-zinc-100">{report?.headline ?? "Investigation report"}</h3>
          </div>
          <button onClick={onClose} className="ml-auto text-zinc-500 hover:text-zinc-200" aria-label="Close">
            ✕
          </button>
        </div>
        {report === undefined && <p className="text-sm text-zinc-500">Loading…</p>}
        {report === null && <p className="text-sm text-zinc-500">No report stored for this incident.</p>}
        {report && (
          <>
            <Markdown>{report.reportMarkdown}</Markdown>
            <p className="mt-6 border-t border-zinc-800 pt-3 text-xs text-zinc-500">
              {report.generatedBy === "llm" ? "Written by Llama 3.3 on Workers AI" : "Rule-based report (LLM unavailable)"} from
              evidence collected by IncidentWorkflow · {new Date(report.createdAt).toLocaleString()}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function SmallButton({
  children,
  onClick,
  className
}: {
  children: React.ReactNode;
  onClick: () => void;
  className?: string;
}) {
  return (
    <button
      onClick={onClick}
      className={cx(
        "rounded-md border border-zinc-800 px-2 py-1 text-[11px] text-zinc-400 transition hover:border-zinc-600 hover:text-zinc-200",
        className
      )}
    >
      {children}
    </button>
  );
}

function HowItWorks() {
  return (
    <details className="mt-auto rounded-lg border border-zinc-800 p-3 text-xs text-zinc-500">
      <summary className="cursor-pointer text-zinc-400">How this works</summary>
      <ul className="mt-2 list-disc space-y-1 pl-4 leading-relaxed">
        <li><b className="text-zinc-300">Llama 3.3 70B</b> on Workers AI picks and calls the diagnostic tools.</li>
        <li>Your session is a <b className="text-zinc-300">Durable Object</b> agent. Chat history, monitors, and incidents persist, and its SQLite stores check history.</li>
        <li>Monitors run on the agent's <b className="text-zinc-300">scheduler</b> every 60s. Two consecutive failures open an incident. A site that rate-limits the monitor (HTTP 429) counts as up, and gets checked less often.</li>
        <li>Voice questions are transcribed by <b className="text-zinc-300">Whisper</b> on Workers AI.</li>
        <li>Investigations are <b className="text-zinc-300">Workflows</b>: durable steps for DNS, spaced HTTP probes, the edge trace, a baseline comparison, and the LLM report.</li>
      </ul>
    </details>
  );
}
