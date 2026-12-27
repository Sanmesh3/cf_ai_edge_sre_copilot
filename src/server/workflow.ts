// IncidentWorkflow: a durable, multi-step investigation.
//
// Each step's result is persisted by Cloudflare Workflows. If the Worker is
// evicted or redeployed mid-investigation, the workflow resumes from the last
// finished step and doesn't redo probes it already ran. The step.sleep()
// calls space the HTTP probes apart so intermittent failures show up.

import { createAI } from "agents/models/ai-sdk";
import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import { generateText } from "ai";
import { MODEL_ID } from "../shared/types";
import type { SreAgent } from "./agent";
import { compactEvidence, fallbackReport, triage, type Evidence } from "./analysis";
import { dnsLookup, edgeTrace, httpCheck, type DnsResult, type HttpCheckResult, type TraceResult } from "./diagnostics";
import { REPORT_SYSTEM_PROMPT, reportUserPrompt } from "./prompts";
import { guardHost, guardModelCall, ProbeLimitError } from "./ratelimit";
import type { CheckSummary } from "./stats";

export interface InvestigationParams {
  incidentId: string;
  url: string;
  symptom: string;
  /** Whose daily AI share the report counts against (see visitorKey). Null if unknown. */
  visitor?: string | null;
}

export interface InvestigationProgress {
  incidentId: string;
  step: string;
  message: string;
  percent: number;
}

const PROBE_COUNT = 3;
const DNS_ATTEMPTS = 3;
/** The model gets this long to write a report before the rules write it instead. */
export const REPORT_TIMEOUT_MS = 60_000;

/** The resolver failed, which may be a passing problem, as opposed to answering "no such record". */
const lookupFailed = (d: DnsResult) => !!d.error || d.rcode === "SERVFAIL";

/** Rejects after `ms` even if the work ignores its abort signal. */
async function withDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer within ${ms / 1000} s`));
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs a check, or returns null if this app's own per-host limit stops it. */
async function unlessLimited<T>(check: () => Promise<T>): Promise<T | null> {
  try {
    return await check();
  } catch (err) {
    if (err instanceof ProbeLimitError) return null;
    throw err;
  }
}

const STEP_RETRY = {
  retries: { limit: 2, delay: "2 seconds", backoff: "exponential" },
  timeout: "1 minute"
} as const;

export class IncidentWorkflow extends AgentWorkflow<
  SreAgent,
  InvestigationParams,
  InvestigationProgress
> {
  async run(event: AgentWorkflowEvent<InvestigationParams>, step: AgentWorkflowStep) {
    const { incidentId, url, symptom, visitor = null } = event.payload;
    const hostname = new URL(url).hostname;
    const progress = (name: string, message: string, percent: number) =>
      this.reportProgress({ incidentId, step: name, message, percent });

    // 1. DNS from 1.1.1.1
    await progress("dns", "Resolving A, AAAA and CNAME via 1.1.1.1", 0.1);
    const resolve = (attempt: number) =>
      step.do(`resolve dns ${attempt}`, STEP_RETRY, async () => {
        const [a, aaaa, cname] = await Promise.all([
          dnsLookup(hostname, "A"),
          dnsLookup(hostname, "AAAA"),
          dnsLookup(hostname, "CNAME")
        ]);
        return { a, aaaa, cname };
      });
    // Lookups return failures as data, so a step retry never sees them. Ask
    // again here: one resolver hiccup must not read as a DNS outage.
    let dns = await resolve(1);
    for (let n = 2; n <= DNS_ATTEMPTS && (lookupFailed(dns.a) || lookupFailed(dns.aaaa)); n++) {
      await step.sleep(`spacing before dns lookup ${n}`, "2 seconds");
      dns = await resolve(n);
    }

    // If the name doesn't resolve, HTTP probes can only fail the same way.
    // Skip them and go straight to the report.
    const dnsDead =
      dns.a.rcode === "NXDOMAIN" || (dns.a.rcode === "SERVFAIL" && dns.aaaa.answers.length === 0);

    // 2. Repeated HTTP probes, spaced apart to catch flapping
    const probes: HttpCheckResult[] = [];
    if (dnsDead) {
      await progress("probe", `Skipping HTTP probes: DNS returned ${dns.a.rcode}`, 0.6);
    } else {
      for (let i = 1; i <= PROBE_COUNT; i++) {
        await progress("probe", `HTTP probe ${i} of ${PROBE_COUNT}`, 0.15 + i * 0.15);
        // Probes count against the app-wide per-host limit, like every other check.
        const probe = await step.do(
          `http probe ${i}`,
          STEP_RETRY,
          (): Promise<HttpCheckResult | null> =>
            unlessLimited(() =>
              httpCheck(url, { timeoutMs: 10_000, guard: (host) => guardHost(this.env, host) })
            )
        );
        if (!probe) {
          await progress("probe", `Stopped probing: this app's per-host check limit for ${hostname} is reached`, 0.6);
          break;
        }
        probes.push(probe);
        // The host asked us to slow down. More probes would only add to its load.
        if (probe.throttled) {
          await progress("probe", `${hostname} rate-limited the probe (HTTP ${probe.status}), so no more probes`, 0.6);
          break;
        }
        if (i < PROBE_COUNT) await step.sleep(`spacing before probe ${i + 1}`, "5 seconds");
      }
    }

    // 3. Is it behind Cloudflare, and which colo answers?
    await progress("trace", "Reading the Cloudflare edge trace", 0.68);
    const noTrace = (error: string): TraceResult => ({
      hostname,
      proxied: null,
      colo: null,
      httpVersion: null,
      tlsVersion: null,
      location: null,
      error
    });
    const trace = dnsDead
      ? noTrace("Skipped: the name doesn't resolve")
      : ((await step.do("edge trace", STEP_RETRY, () =>
          unlessLimited(async () => {
            await guardHost(this.env, hostname);
            return edgeTrace(hostname);
          })
        )) ?? noTrace("Skipped: this app's per-host limit was reached"));

    // 4. Baseline from the agent's SQLite history (RPC back to the Durable Object)
    await progress("baseline", "Comparing against stored check history", 0.75);
    let baseline: CheckSummary | null = null;
    try {
      baseline = await step.do("load baseline", STEP_RETRY, async (): Promise<CheckSummary | null> => {
        const summary: CheckSummary = await this.agent.getCheckSummary(url, 24);
        // RPC results carry a disposer. Copy to a plain object so the step result serializes.
        return summary.checks > 0 ? (JSON.parse(JSON.stringify(summary)) as CheckSummary) : null;
      });
    } catch (err) {
      // The baseline only adds context. Carry on without it.
      console.warn(`[${incidentId}] no baseline:`, err);
    }

    const evidence: Evidence = { url, hostname, symptom, dns, probes, trace, baseline };
    const finding = triage(evidence);

    // 5. The LLM writes the report. If it fails or hangs, we fall back to the rules.
    await progress(
      "report",
      `Writing report (${[finding.severity?.toUpperCase(), finding.category].filter(Boolean).join(", ")})`,
      0.85
    );
    const report = await step.do("write report", { timeout: "2 minutes" }, async () => {
      try {
        await guardModelCall(this.env, visitor, true);
        const ai = createAI({ binding: this.env.AI });
        const { text } = await withDeadline(REPORT_TIMEOUT_MS, (abortSignal) =>
          generateText({
            model: ai(MODEL_ID),
            system: REPORT_SYSTEM_PROMPT,
            prompt: reportUserPrompt(JSON.stringify(compactEvidence(evidence)), JSON.stringify(finding)),
            temperature: 0.2,
            maxOutputTokens: 900,
            abortSignal
          })
        );
        if (text.trim().length < 80) throw new Error("model returned an empty report");
        return { markdown: text.trim(), generatedBy: "llm" as const };
      } catch (err) {
        console.warn(`[${incidentId}] LLM report failed, using rule-based report:`, err);
        return { markdown: fallbackReport(evidence, finding), generatedBy: "rules" as const };
      }
    });

    // 6. Hand the result back to the agent (state + SQLite + client alert).
    await step.do("save report", STEP_RETRY, async () => {
      await this.agent.completeInvestigation(incidentId, {
        incidentId,
        severity: finding.severity,
        category: finding.category,
        headline: finding.headline,
        reportMarkdown: report.markdown,
        generatedBy: report.generatedBy
      });
    });

    await step.reportComplete({ incidentId, severity: finding.severity });
    return { incidentId, severity: finding.severity, headline: finding.headline };
  }
}
