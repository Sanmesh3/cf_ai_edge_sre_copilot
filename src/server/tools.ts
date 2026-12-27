// Tools the LLM can call. Each one returns compact JSON. Llama 3.3's context
// is 24k tokens, so we leave out raw bodies and keep only what triage needs.

import { tool } from "ai";
import { z } from "zod";
import { LIMITS } from "../shared/types";
import type { SreAgent } from "./agent";
import { DNS_RECORD_TYPES, dnsLookup, type DnsRecordType } from "./diagnostics";
import { verdict } from "./monitoring";
import { ProbeLimitError } from "./ratelimit";
import { hostnameFrom, normalizeTarget } from "./validate";

/**
 * Text from the checked site (TXT records, headers) goes to the model, so keep
 * it short and on one line. Prompts tell the model to treat it as data only.
 */
export function untrusted(text: string, max = 300): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max)}… (truncated)` : line;
}

export function createTools(agent: SreAgent) {
  return {
    dns_lookup: tool({
      description:
        "Resolve DNS records for a hostname via Cloudflare's 1.1.1.1 resolver (DNS over HTTPS). Returns the rcode (NOERROR, NXDOMAIN, SERVFAIL...), answers with TTLs, and whether DNSSEC validated.",
      // recordType is a plain string, normalized here, because Llama sometimes
      // sends lowercase types ("aaaa") that a strict enum would reject.
      inputSchema: z.object({
        hostname: z.string().describe("Hostname to resolve, e.g. api.example.com"),
        recordType: z
          .string()
          .optional()
          .describe(`One of ${DNS_RECORD_TYPES.join(", ")}. Defaults to A.`)
      }),
      execute: async ({ hostname, recordType }) => {
        const host = hostnameFrom(hostname);
        if (!host.ok) return { error: host.reason };
        const type = (recordType ?? "A").trim().toUpperCase() as DnsRecordType;
        if (!DNS_RECORD_TYPES.includes(type)) {
          return { error: `Unsupported record type "${recordType}". Use one of ${DNS_RECORD_TYPES.join(", ")}.` };
        }
        const result = await dnsLookup(host.hostname, type);
        return {
          hostname: result.hostname,
          type: result.recordType,
          rcode: result.rcode,
          dnssecValidated: result.dnssecValidated,
          answers: result.answers.slice(0, 15).map((a) => ({ ...a, data: untrusted(a.data) })),
          resolverLatencyMs: result.latencyMs,
          ...(result.error ? { error: result.error } : {})
        };
      }
    }),

    http_check: tool({
      description:
        "Send an HTTP GET to a URL from Cloudflare's network and report the status code, latency, redirect chain and key headers. Start your answer from the verdict field. probedFrom is the Cloudflare data center that ran the check. This check can't tell whether the site is behind Cloudflare; use edge_trace for that.",
      inputSchema: z.object({
        url: z.string().describe("URL or hostname, e.g. https://example.com/health")
      }),
      execute: async ({ url }) => {
        const target = normalizeTarget(url);
        if (!target.ok) return { error: target.reason };
        let result;
        try {
          result = await agent.probe(target.url.toString(), { reuseRecent: true });
        } catch (err) {
          if (err instanceof ProbeLimitError) return { error: err.message };
          throw err;
        }
        if (!result.reused) agent.recordCheck(target.url.toString(), result, "chat");
        // Cloudflare adds cf-cache-status to every Worker subrequest, so it would mislead here.
        const { "cf-cache-status": _cache, ...headers } = result.headers;
        return {
          verdict: verdict(result),
          url: result.url,
          finalUrl: result.finalUrl,
          ok: result.ok,
          status: result.status,
          latencyMs: result.latencyMs,
          redirects: result.redirects,
          ...(result.colo ? { probedFrom: result.colo } : {}),
          ...(result.throttled ? { rateLimited: true } : {}),
          ...(result.retryAfterSeconds !== null ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
          headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, untrusted(v)])),
          ...(result.error ? { error: result.error } : {})
        };
      }
    }),

    edge_trace: tool({
      description:
        "Check whether a hostname is proxied through Cloudflare by reading /cdn-cgi/trace. Returns the serving colo, HTTP version, and TLS version when proxied. proxied is \"unknown\" when the trace failed.",
      inputSchema: z.object({
        hostname: z.string().describe("Hostname, e.g. www.example.com")
      }),
      execute: async ({ hostname }) => {
        const host = hostnameFrom(hostname);
        if (!host.ok) return { error: host.reason };
        try {
          const trace = await agent.trace(host.hostname);
          return { ...trace, proxied: trace.proxied ?? "unknown" };
        } catch (err) {
          if (err instanceof ProbeLimitError) return { error: err.message };
          throw err;
        }
      }
    }),

    watch_endpoint: tool({
      description: `Start monitoring a URL with recurring HTTP checks. The user gets an alert after ${LIMITS.failuresBeforeIncident} consecutive failures, and an investigation starts automatically. Monitors expire after ${LIMITS.monitorTtlHours} hours. Max ${LIMITS.maxMonitors} monitors.`,
      inputSchema: z.object({
        url: z.string().describe("URL to monitor"),
        // coerce: the model sometimes sends numbers as strings ("2").
        // Out-of-range values are clamped in addMonitor.
        intervalMinutes: z.coerce
          .number()
          .optional()
          .describe(`Minutes between checks. Defaults to ${LIMITS.defaultIntervalMinutes}.`)
      }),
      execute: async ({ url, intervalMinutes }) => {
        try {
          const monitor = await agent.addMonitor(url, intervalMinutes);
          return {
            watching: monitor.url,
            intervalMinutes: monitor.intervalMinutes,
            expiresIn: `${LIMITS.monitorTtlHours} hours`,
            firstCheck: {
              status: monitor.lastHttpStatus,
              latencyMs: monitor.lastLatencyMs,
              result: monitor.lastStatus
            }
          };
        } catch (err) {
          return { error: (err as Error).message };
        }
      }
    }),

    unwatch_endpoint: tool({
      description: "Stop monitoring a URL. Removes only an exact match, and lists the options if the name is ambiguous.",
      inputSchema: z.object({ url: z.string().describe("URL to stop monitoring") }),
      execute: ({ url }) => agent.removeMonitorByUrl(url)
    }),

    check_history: tool({
      description:
        "Get uptime and latency stats (p50, p95, failures, colos) for a URL from the stored check history.",
      inputSchema: z.object({
        url: z.string().describe("URL to summarize"),
        hours: z.coerce
          .number()
          .optional()
          .describe("Lookback window in hours, 1 to 168. Defaults to 24.")
      }),
      execute: async ({ url, hours }) => {
        const target = normalizeTarget(url);
        if (!target.ok) return { error: target.reason };
        const window = Math.min(168, Math.max(1, Math.round(hours ?? 24)));
        const summary = agent.getCheckSummary(target.url.toString(), window);
        if (summary.checks === 0) {
          return { url: target.url.toString(), note: "No checks recorded for this URL yet." };
        }
        // Report the span the data actually covers. Given the lookback window,
        // the model claimed "up for 24 hours" on two checks a minute apart.
        const { windowHours: _w, observedMinutes, ...stats } = summary;
        const span = observedMinutes < 1 ? "less than a minute" : `${observedMinutes} minutes`;
        return {
          url: target.url.toString(),
          coverage: `${summary.checks} checks over ${span}`,
          ...stats
        };
      }
    }),

    start_investigation: tool({
      description:
        "Open an incident and start a durable background investigation: DNS resolution, repeated HTTP probes, a Cloudflare edge trace, a comparison against history, and an LLM-written report. Use this for outages or when the user asks for a full investigation or postmortem.",
      inputSchema: z.object({
        url: z.string().describe("Affected URL"),
        symptom: z.string().describe("What the user reported, in one sentence")
      }),
      execute: async ({ url, symptom }) => {
        try {
          const incident = await agent.startInvestigation(url, symptom, "chat");
          return {
            incidentId: incident.id,
            status: incident.status,
            note: "The investigation is running in a Cloudflare Workflow. Progress appears in the Incidents panel, and the report will be available when it finishes."
          };
        } catch (err) {
          return { error: (err as Error).message };
        }
      }
    }),

    get_incident_report: tool({
      description: "Fetch the finished investigation report for an incident ID.",
      inputSchema: z.object({ incidentId: z.string() }),
      execute: async ({ incidentId }) => {
        const report = agent.getIncidentReport(incidentId);
        if (report) return report;
        const incident = agent.state.incidents.find((i) => i.id === incidentId);
        if (!incident) return { error: `No incident ${incidentId}.` };
        return { incidentId, status: incident.status, progress: incident.progress, note: "Report not ready yet." };
      }
    })
  };
}
