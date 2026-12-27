import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { ChevronRight } from "lucide-react";
import { cx, hostOf } from "../lib";
import { Colo, Dot, type Tone } from "./ui";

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
  return hostOf(String(input.url ?? input.hostname ?? input.incidentId ?? ""));
}

interface Reading {
  text: string;
  tone: Tone;
  /** Data center the reading was taken from. */
  colo?: string;
}

function describeOutput(name: string, o: Json): Reading {
  if (name === "edge_trace" && o.proxied === "unknown") {
    return { text: `Couldn't tell if it's behind Cloudflare: ${o.error}`, tone: "neutral" };
  }
  if (typeof o.error === "string") return { text: o.error, tone: "bad" };
  switch (name) {
    case "dns_lookup": {
      const n = Array.isArray(o.answers) ? o.answers.length : 0;
      return { text: `${o.rcode}, ${n} answer${n === 1 ? "" : "s"}`, tone: o.rcode === "NOERROR" ? "ok" : "bad" };
    }
    case "http_check":
      return {
        text: `HTTP ${o.status}${o.rateLimited ? ", rate limited" : ""}, ${o.latencyMs} ms`,
        tone: o.ok ? "ok" : o.rateLimited ? "neutral" : Number(o.status) < 500 ? "warn" : "bad",
        ...(o.probedFrom ? { colo: String(o.probedFrom) } : {})
      };
    case "edge_trace":
      return o.proxied
        ? { text: "Behind Cloudflare", tone: "ok", ...(o.colo ? { colo: String(o.colo) } : {}) }
        : { text: "Not behind Cloudflare", tone: "neutral" };
    case "watch_endpoint":
      return { text: `Watching every ${o.intervalMinutes} min`, tone: "ok" };
    case "check_history":
      return o.checks
        ? { text: `${o.uptimePct ?? "–"}% up, p95 ${o.p95LatencyMs ?? "–"} ms, ${o.checks} checks`, tone: "neutral" }
        : { text: "No history yet", tone: "neutral" };
    case "start_investigation":
      return { text: `${o.incidentId} started`, tone: "ok" };
    default:
      return { text: "Done", tone: "neutral" };
  }
}

/** The checks behind an answer, as one readout. Each row opens to show the raw result. */
export function Readout({ parts }: { parts: Part[] }) {
  return (
    <div className="my-3 divide-y divide-line overflow-hidden rounded-xl border border-line bg-card first:mt-0">
      {parts.map((part, i) => (
        <Row key={i} part={part} />
      ))}
    </div>
  );
}

function Row({ part }: { part: Part }) {
  if (!isToolUIPart(part)) return null;
  const name = getToolName(part);
  const input = (part as { input?: Json }).input;
  const running = part.state === "input-streaming" || part.state === "input-available";
  const errored = part.state === "output-error";
  const output = part.state === "output-available" ? ((part as { output?: Json }).output ?? {}) : null;
  const reading: Reading = output
    ? describeOutput(name, output)
    : errored
      ? { text: "Failed", tone: "bad" }
      : { text: "Running", tone: "neutral" };

  return (
    <details className="group text-[13px] leading-5">
      <summary className="grid min-h-10 cursor-pointer list-none grid-cols-[8px_auto_minmax(0,1fr)_16px] items-center gap-x-3 px-4 py-2 transition-colors select-none -outline-offset-2 hover:bg-raised sm:grid-cols-[8px_128px_minmax(0,1fr)_minmax(0,auto)_16px]">
        <Dot tone={reading.tone} className={cx(running && "animate-pulse")} />
        <span className="whitespace-nowrap text-ink">{LABELS[name] ?? name}</span>
        <span className="col-start-2 col-end-4 row-start-2 truncate font-mono text-xs leading-5 text-ink-3 sm:col-auto sm:row-auto">
          {describeInput(name, input)}
        </span>
        <span className="col-start-3 row-start-1 flex min-w-0 items-center justify-end gap-2 sm:col-auto sm:row-auto">
          <span className={cx("truncate", reading.tone === "bad" ? "text-bad" : "text-ink-2")} title={reading.text}>
            {reading.text}
          </span>
          {reading.colo && <Colo code={reading.colo} />}
        </span>
        <ChevronRight
          size={16}
          strokeWidth={1.5}
          aria-hidden
          className="col-start-4 row-start-1 text-ink-3 transition-transform group-open:rotate-90 sm:col-auto sm:row-auto"
        />
      </summary>
      <pre className="max-h-72 overflow-auto border-t border-line bg-deep px-4 py-3 font-mono text-xs leading-5 text-ink-2">
        {errored
          ? (part as { errorText?: string }).errorText
          : JSON.stringify(output ?? input ?? {}, null, 2)}
      </pre>
    </details>
  );
}
