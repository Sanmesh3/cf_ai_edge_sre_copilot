// Deterministic triage over the evidence an investigation collects.
//
// The workflow runs these rules before asking the LLM to write the report.
// That gives the model a grounded starting point, and it keeps the report
// useful if Workers AI is unavailable.

import type { Severity } from "../shared/types";
import type { DnsResult, HttpCheckResult, TraceResult } from "./diagnostics";
import type { CheckSummary } from "./stats";

export interface Evidence {
  url: string;
  hostname: string;
  symptom: string;
  dns: { a: DnsResult; aaaa: DnsResult; cname: DnsResult };
  probes: HttpCheckResult[];
  trace: TraceResult;
  baseline: CheckSummary | null;
}

export type FindingCategory =
  | "dns"
  | "connectivity"
  | "origin-error"
  | "http-5xx"
  | "http-4xx"
  | "flapping"
  | "latency"
  | "rate-limited"
  | "inconclusive"
  | "healthy";

export interface Finding {
  severity: Severity;
  category: FindingCategory;
  headline: string;
  signals: string[];
  nextSteps: string[];
}

/** What each Cloudflare 52x status means. */
export const CLOUDFLARE_5XX: Record<number, string> = {
  520: "the origin returned an empty, unknown, or unexpected response",
  521: "the origin web server refused the connection (it is down or blocking Cloudflare IPs)",
  522: "the TCP connection to the origin timed out",
  523: "the origin is unreachable (bad DNS or routing at the origin)",
  524: "the origin accepted the connection but took longer than 100s to respond",
  525: "the SSL handshake between Cloudflare and the origin failed",
  526: "the origin presented an invalid SSL certificate",
  530: "Cloudflare couldn't resolve the origin (often a 1xxx error such as 1016)"
};

const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};

export function triage(e: Evidence): Finding {
  const signals: string[] = [];
  const { a, aaaa, cname } = e.dns;
  const addresses = [...a.answers, ...aaaa.answers].filter(
    (x) => x.type === "A" || x.type === "AAAA"
  );

  signals.push(
    `DNS (1.1.1.1): A=${a.rcode}/${a.answers.filter((x) => x.type === "A").length} records, ` +
      `AAAA=${aaaa.rcode}/${aaaa.answers.filter((x) => x.type === "AAAA").length} records` +
      (a.dnssecValidated ? ", DNSSEC validated" : "")
  );
  const cnames = cname.answers.filter((x) => x.type === "CNAME").map((x) => x.data);
  if (cnames.length) signals.push(`CNAME chain: ${cnames.join(" -> ")}`);
  if (e.trace.proxied) {
    signals.push(
      `Proxied by Cloudflare (trace colo ${e.trace.colo}, ${e.trace.httpVersion ?? "?"}, ${e.trace.tlsVersion ?? "?"})`
    );
  } else if (e.trace.proxied === null) {
    signals.push(`Cloudflare proxying unknown (${e.trace.error ?? "the edge trace failed"})`);
  }

  // 1. DNS failures. Nothing else matters if the name doesn't resolve.
  if (a.rcode === "NXDOMAIN") {
    return {
      severity: "sev1",
      category: "dns",
      headline: `${e.hostname} does not exist in DNS (NXDOMAIN)`,
      signals,
      nextSteps: [
        "Check the domain's registration and expiry at the registrar.",
        "Confirm the record exists in the authoritative zone and hasn't been deleted.",
        "Check NS delegation at the parent zone (`dig NS <domain> +trace`)."
      ]
    };
  }
  if (a.rcode === "SERVFAIL") {
    return {
      severity: "sev1",
      category: "dns",
      headline: `DNS resolution for ${e.hostname} is failing (SERVFAIL)`,
      signals,
      nextSteps: [
        "SERVFAIL from a validating resolver often means broken DNSSEC: check DS and DNSKEY records.",
        "Make sure every authoritative nameserver responds (`dig @ns1... <host>`).",
        "Compare with an unvalidated query (`dig +cd`) to isolate DNSSEC."
      ]
    };
  }
  if (addresses.length === 0 && !a.error) {
    return {
      severity: "sev1",
      category: "dns",
      headline: `${e.hostname} resolves but has no A or AAAA records`,
      signals,
      nextSteps: [
        "Add the missing A/AAAA (or CNAME) record.",
        "If you just changed records, wait for TTLs on the old answers to expire."
      ]
    };
  }

  // 2. HTTP probes.
  const statuses = e.probes.map((p) => p.status ?? "error").join(", ");
  signals.push(`HTTP probes (${e.probes.length}): ${statuses}`);
  const colos = [...new Set(e.probes.map((p) => p.colo).filter(Boolean))];
  if (colos.length) signals.push(`Probed from colo(s): ${colos.join(", ")}`);

  // A rate-limited probe (HTTP 429 or a bot challenge) proves the server
  // answered, but says nothing about its health. Judge the rest without it.
  const throttled = e.probes.filter((p) => p.throttled);
  const probes = e.probes.filter((p) => !p.throttled);
  if (throttled.length) {
    const wait = throttled.find((p) => p.retryAfterSeconds !== null)?.retryAfterSeconds;
    signals.push(
      `${throttled.length} of ${e.probes.length} probes were rate-limited (HTTP ${throttled[0].status})` +
        (wait != null ? `, Retry-After ${wait} s` : "")
    );
  }
  if (throttled.length > 0 && probes.length === 0) {
    return {
      severity: "sev3",
      category: "rate-limited",
      headline: `${e.hostname} is reachable but rate-limits automated probes (HTTP ${throttled[0].status})`,
      signals,
      nextSteps: [
        "The server answered every probe, so it is up. It refused automated requests from Cloudflare's network, which large sites often do to cloud IP ranges.",
        "Confirm from a normal browser or another network that real users get through.",
        "If this is your site and real users also see 429s, review your rate limiting and bot rules."
      ]
    };
  }
  if (e.probes.length === 0) {
    return {
      severity: "sev3",
      category: "inconclusive",
      headline: `No HTTP probes ran against ${e.hostname}`,
      signals: [...signals, "This app's per-host check limit was reached, so it sent no HTTP probes"],
      nextSteps: [
        "DNS answered. Run the investigation again in a minute, once the per-host limit resets.",
        "Check the site from a browser in the meantime."
      ]
    };
  }
  const failed = probes.filter((p) => !p.ok);
  const errored = probes.filter((p) => p.status === null);

  if (failed.length === probes.length && probes.length > 0) {
    if (errored.length === probes.length) {
      return {
        severity: "sev1",
        category: "connectivity",
        headline: `${e.hostname} is unreachable: ${errored[0].error ?? "connection failed"}`,
        signals,
        nextSteps: [
          "Check that the origin is listening on 443/80 and that firewalls allow inbound traffic.",
          "Verify the TLS certificate is valid for this hostname.",
          "Check the origin host's load balancer and health."
        ]
      };
    }
    const first = probes.find((p) => p.status !== null)!;
    const code = first.status!;
    if (CLOUDFLARE_5XX[code]) {
      signals.push(`HTTP ${code}: ${CLOUDFLARE_5XX[code]}`);
      return {
        severity: "sev1",
        category: "origin-error",
        headline: `Cloudflare can't get a good response from the origin (HTTP ${code})`,
        signals,
        nextSteps: [
          `HTTP ${code} means ${CLOUDFLARE_5XX[code]}.`,
          "Check origin server health and logs, and confirm it allows Cloudflare's IP ranges.",
          "Hit the origin directly (bypassing the proxy) to confirm."
        ]
      };
    }
    if (code >= 500) {
      return {
        severity: "sev1",
        category: "http-5xx",
        headline: `${e.hostname} is returning HTTP ${code} on every probe`,
        signals,
        nextSteps: [
          "Check application logs and error rates for the failing service.",
          "Look for a recent deploy or config change and consider rolling back.",
          "Check upstream dependencies (database, cache, third-party APIs)."
        ]
      };
    }
    return {
      severity: "sev3",
      category: "http-4xx",
      headline: `${e.hostname} answers but returns HTTP ${code}`,
      signals,
      nextSteps: [
        "A 4xx usually points to the request, not the service: check the path, auth, and WAF or bot rules.",
        "If this endpoint used to return 200, check recent routing or access-policy changes."
      ]
    };
  }

  if (failed.length > 0) {
    return {
      severity: "sev2",
      category: "flapping",
      headline: `${e.hostname} is flapping: ${failed.length} of ${probes.length} probes failed`,
      signals,
      nextSteps: [
        "Intermittent failures often mean one unhealthy backend behind a load balancer: check per-instance health.",
        "Check for resource exhaustion (connections, memory, rate limits) on the origin.",
        "Keep watching the endpoint to measure the failure rate over time."
      ]
    };
  }

  // 3. Latency compared with the endpoint's own history.
  const med = median(probes.map((p) => p.latencyMs));
  if (med !== null) signals.push(`Median probe latency ${med} ms`);
  const base = e.baseline;
  if (base?.p50LatencyMs != null && base.checks >= 5) {
    signals.push(
      `Baseline (${base.checks} checks over ${base.observedMinutes} min): p50 ${base.p50LatencyMs} ms, p95 ${base.p95LatencyMs} ms, uptime ${base.uptimePct}%`
    );
  }
  const slowVsBaseline =
    med !== null && base?.p50LatencyMs != null && base.checks >= 5 && med > base.p50LatencyMs * 3 && med > 300;
  if (slowVsBaseline || (med !== null && med > 2000)) {
    return {
      severity: "sev3",
      category: "latency",
      headline: `${e.hostname} is up but slow (median ${med} ms)`,
      signals,
      nextSteps: [
        "Check cache hit ratio (cf-cache-status) and origin response time.",
        "Look for slow queries or saturated workers on the origin.",
        "Compare latency across colos to see whether it's regional."
      ]
    };
  }

  return {
    severity: "sev3",
    category: "healthy",
    headline: `${e.hostname} looks healthy from the edge right now`,
    signals,
    nextSteps: [
      "The reported symptom didn't reproduce from Cloudflare's network. It may be regional, client-side, or intermittent.",
      "Watch the endpoint for a while to catch intermittent failures.",
      "Ask affected users for a cf-ray ID, a timestamp, and their location."
    ]
  };
}

/** Plain report used when the LLM step fails. */
export function fallbackReport(e: Evidence, f: Finding): string {
  // The headline is left out on purpose: the UI shows it as the report's title.
  return [
    `**Severity:** ${f.severity.toUpperCase()} · **Category:** ${f.category}`,
    `**Reported symptom:** ${e.symptom}`,
    "",
    "### Evidence",
    ...f.signals.map((s) => `- ${s}`),
    "",
    "### Recommended next steps",
    ...f.nextSteps.map((s, i) => `${i + 1}. ${s}`),
    "",
    "_Generated by rule-based triage (the LLM was unavailable)._"
  ].join("\n");
}

/** A compact JSON view of the evidence. Llama 3.3 has a 24k-token context. */
export function compactEvidence(e: Evidence) {
  return {
    url: e.url,
    symptom: e.symptom,
    dns: {
      A: { rcode: e.dns.a.rcode, answers: e.dns.a.answers.map((x) => `${x.type} ${x.data} ttl=${x.ttl}`) },
      AAAA: { rcode: e.dns.aaaa.rcode, answers: e.dns.aaaa.answers.map((x) => `${x.type} ${x.data} ttl=${x.ttl}`) },
      CNAME: e.dns.cname.answers.filter((x) => x.type === "CNAME").map((x) => x.data),
      dnssecValidated: e.dns.a.dnssecValidated
    },
    probes: e.probes.map((p) => ({
      status: p.status,
      latencyMs: p.latencyMs,
      probedFrom: p.colo,
      redirects: p.redirects.length,
      ...(p.throttled ? { rateLimited: true, retryAfterSeconds: p.retryAfterSeconds } : {}),
      // Only meaningful when the host is behind Cloudflare; Worker subrequests always carry one.
      ...(e.trace.proxied ? { cfCacheStatus: p.headers["cf-cache-status"] ?? null } : {}),
      error: p.error ?? null
    })),
    cloudflareProxied: e.trace.proxied ?? `unknown: ${e.trace.error ?? "the edge trace failed"}`,
    traceColo: e.trace.colo,
    baseline: e.baseline
  };
}
