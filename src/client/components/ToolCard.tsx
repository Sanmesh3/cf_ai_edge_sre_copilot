import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { cx } from "../lib";

type Part = UIMessage["parts"][number];
type Json = Record<string, unknown>;

const LABELS: Record<string, string> = {
  dns_lookup: "DNS lookup",
  http_check: "HTTP check",
  edge_trace: "Edge trace",
  watch_endpoint: "Watch endpoint",
  unwatch_endpoint: "Stop watching",
  check_history: "Check history",
  start_investigation: "Start investigation",
  get_incident_report: "Incident report"
};

function describeInput(name: string, input: Json | undefined): string {
  if (!input) return "";
  if (name === "dns_lookup") return `${input.hostname ?? ""} ${input.recordType ?? "A"}`;
  return String(input.url ?? input.hostname ?? input.incidentId ?? "");
}

function describeOutput(name: string, o: Json): { text: string; tone: "ok" | "bad" | "neutral" } {
  if (name === "edge_trace" && o.proxied === "unknown") {
    return { text: `Couldn't tell if it's behind Cloudflare: ${o.error}`, tone: "neutral" };
  }
  if (typeof o.error === "string") return { text: o.error, tone: "bad" };
  switch (name) {
    case "dns_lookup": {
      const n = Array.isArray(o.answers) ? o.answers.length : 0;
      return { text: `${o.rcode} · ${n} answer${n === 1 ? "" : "s"}`, tone: o.rcode === "NOERROR" ? "ok" : "bad" };
    }
    case "http_check":
      return {
        text: `HTTP ${o.status}${o.rateLimited ? " · rate-limited" : ""} · ${o.latencyMs} ms${o.probedFrom ? ` · from ${o.probedFrom}` : ""}`,
        tone: o.ok ? "ok" : o.rateLimited ? "neutral" : "bad"
      };
    case "edge_trace":
      return o.proxied
        ? { text: `Proxied by Cloudflare · ${o.colo} · ${o.tlsVersion ?? ""}`, tone: "ok" }
        : { text: "Not proxied by Cloudflare", tone: "neutral" };
    case "watch_endpoint":
      return { text: `Watching every ${o.intervalMinutes} min`, tone: "ok" };
    case "check_history":
      return o.checks
        ? { text: `${o.uptimePct}% uptime · p95 ${o.p95LatencyMs ?? "–"} ms · ${o.checks} checks`, tone: "neutral" }
        : { text: "No history yet", tone: "neutral" };
    case "start_investigation":
      return { text: `${o.incidentId} · workflow started`, tone: "ok" };
    default:
      return { text: "Done", tone: "neutral" };
  }
}

export function ToolCard({ part }: { part: Part }) {
  if (!isToolUIPart(part)) return null;
  const name = getToolName(part);
  const input = (part as { input?: Json }).input;
  const running = part.state === "input-streaming" || part.state === "input-available";
  const errored = part.state === "output-error";
  const output = part.state === "output-available" ? ((part as { output?: Json }).output ?? {}) : null;
  const summary = output ? describeOutput(name, output) : null;

  return (
    <details className="group my-1.5 rounded-lg border border-zinc-800 bg-zinc-900/60 text-xs">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 select-none">
        <span
          className={cx(
            "inline-block size-2 shrink-0 rounded-full",
            running && "animate-pulse bg-amber-400",
            errored && "bg-red-500",
            summary?.tone === "ok" && "bg-emerald-500",
            summary?.tone === "bad" && "bg-red-500",
            summary?.tone === "neutral" && "bg-zinc-500"
          )}
        />
        <span className="shrink-0 font-medium whitespace-nowrap text-zinc-200">
          {LABELS[name] ?? name}
        </span>
        <code className="min-w-0 shrink-[3] truncate text-zinc-400">{describeInput(name, input)}</code>
        <span
          className={cx(
            "ml-auto min-w-0 truncate pl-2",
            summary?.tone === "bad" || errored ? "text-red-400" : "text-zinc-400"
          )}
        >
          {running ? "running…" : errored ? "failed" : summary?.text}
        </span>
        <span className="shrink-0 text-zinc-600 transition group-open:rotate-90">›</span>
      </summary>
      <pre className="max-h-72 overflow-auto border-t border-zinc-800 px-3 py-2 text-[11px] leading-relaxed text-zinc-400">
        {errored
          ? (part as { errorText?: string }).errorText
          : JSON.stringify(output ?? input ?? {}, null, 2)}
      </pre>
    </details>
  );
}
