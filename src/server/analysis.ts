// Deterministic triage over the evidence an investigation collects.
//
// The workflow runs these rules before asking the LLM to write the report.
// That gives the model a grounded starting point, and it keeps the report
// useful if Workers AI is unavailable.

import type { Severity } from "../shared/types";
import { EDGE_ERRORS, type DnsResult, type HttpCheckResult, type TraceResult } from "./diagnostics";
import { isOutage } from "./monitoring";
import { untrusted } from "./prompts";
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
  | "tls"
  | "origin-error"
  | "http-5xx"
  | "http-4xx"
  | "flapping"
  | "latency"
  | "rate-limited"
  | "inconclusive"
  | "healthy";

export interface Finding {
  /** Suggested from symptoms alone. Null when there is no incident to rate. */
  severity: Severity | null;
  category: FindingCategory;
  headline: string;
  signals: string[];
  nextSteps: string[];
}

/** What each 52x status means for a site proxied by Cloudflare. EDGE_ERRORS covers the rest. */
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
  if (cnames.length) signals.push(`CNAME chain: ${cnames.map((c) => untrusted(c)).join(" -> ")}`);
  if (e.trace.proxied) {
    signals.push(
      `Proxied by Cloudflare (trace ${[e.trace.colo, e.trace.httpVersion, e.trace.tlsVersion].map((x) => untrusted(x ?? "?", 40)).join(", ")})`
    );
  } else if (e.trace.proxied === null) {
    signals.push(`Cloudflare proxying unknown (${e.trace.error ?? "the edge trace failed"})`);
  }

  // The server itself answered at least once, whatever it said. A 52x doesn't
  // count: Cloudflare's network writes those when the server gave no proper answer.
  const serverAnswered = e.probes.some((p) => p.status !== null && !EDGE_ERRORS[p.status]);

  // 1. DNS failures. If the server answered, the name does resolve, so one bad
  // lookup is only worth a note.
  if (serverAnswered) {
    if (addresses.length === 0) signals.push("DNS lookups gave no address, but the server answered over HTTP");
  } else if (a.rcode === "NXDOMAIN") {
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
  } else if (addresses.length === 0 && (a.rcode === "SERVFAIL" || aaaa.rcode === "SERVFAIL")) {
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
  } else if (addresses.length === 0 && !a.error && !aaaa.error) {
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
  if (e.probes.length === 0) {
    return {
      severity: null,
      category: "inconclusive",
      headline: `No HTTP probes ran against ${e.hostname}`,
      signals: [...signals, "This app's per-host check limit was reached, so it sent no HTTP probes"],
      nextSteps: [
        "Run the investigation again in a minute, once the per-host limit resets.",
        "Check the site from a browser in the meantime."
      ]
    };
  }
  const outcome = (p: HttpCheckResult) => (p.status === null ? (p.error ?? "no response") : `HTTP ${p.status}`);
  const total = e.probes.length;
  signals.push(`HTTP probes (${total}): ${e.probes.map((p) => p.status ?? "error").join(", ")}`);
  const colos = [...new Set(e.probes.map((p) => p.colo).filter(Boolean))];
  if (colos.length) signals.push(`Probed from colo(s): ${colos.join(", ")}`);

  // Sort the probes by what each one proves. A rate-limited probe (HTTP 429 or
  // a bot challenge) shows the server is up but says nothing about its health.
  const throttled = e.probes.filter((p) => p.throttled);
  const failed = e.probes.filter((p) => !p.throttled && isOutage(p.status));
  const rejected = e.probes.filter((p) => !p.throttled && !p.ok && !isOutage(p.status));
  const good = e.probes.filter((p) => p.ok);
  if (throttled.length) {
    const wait = throttled.find((p) => p.retryAfterSeconds !== null)?.retryAfterSeconds;
    signals.push(
      `${throttled.length} of ${total} probes were rate-limited (HTTP ${throttled[0].status})` +
        (wait != null ? `, Retry-After ${wait} s` : "")
    );
  }
  if (throttled.length === total) {
    return {
      severity: null,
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

  // Some probes failed and the server answered others, so it isn't fully down.
  if (failed.length > 0 && failed.length < total) {
    return {
      severity: "sev2",
      category: "flapping",
      headline: `${e.hostname} is flapping: ${failed.length} of ${total} probes failed (${outcome(failed[0])})`,
      signals,
      nextSteps: [
        "Intermittent failures often mean one unhealthy backend behind a load balancer: check per-instance health.",
        "Check for resource exhaustion (connections, memory, rate limits) on the origin.",
        "Keep watching the endpoint to measure the failure rate over time."
      ]
    };
  }

  if (failed.length === total) {
    const outcomes = [...new Set(failed.map(outcome))];
    const code = failed.find((p) => p.status !== null)?.status ?? null;
    if (code === null) {
      return {
        severity: "sev1",
        category: "connectivity",
        headline: `${e.hostname} is unreachable: ${outcomes[0]}`,
        signals,
        nextSteps: [
          "Check that the origin is listening on 443/80 and that firewalls allow inbound traffic.",
          "Verify the TLS certificate is valid for this hostname.",
          "Check the origin host's load balancer and health."
        ]
      };
    }
    if (EDGE_ERRORS[code] && e.trace.proxied) {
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
    if (EDGE_ERRORS[code]) {
      // Not known to be behind Cloudflare, so there may be no proxy or origin to talk about.
      signals.push(
        `HTTP ${code} was written by Cloudflare's network, where the probe ran, not by the site: ${EDGE_ERRORS[code]}`
      );
      const tls = code === 525 || code === 526;
      return {
        severity: "sev1",
        category: tls ? "tls" : "connectivity",
        headline: `${e.hostname} is unreachable: ${EDGE_ERRORS[code]}`,
        signals,
        nextSteps: tls
          ? [
              `Check the certificate's expiry, hostname and chain (\`openssl s_client -connect ${e.hostname}:443 -servername ${e.hostname}\`).`,
              "Renew or reinstall the certificate, including intermediates.",
              "Check that automatic renewal is running."
            ]
          : [
              "Check that the server is running and listening on the port in the URL.",
              "Check that firewalls allow inbound traffic.",
              "Test from another network to rule out a routing problem."
            ]
      };
    }
    return {
      severity: "sev1",
      category: "http-5xx",
      headline:
        outcomes.length === 1
          ? `${e.hostname} is returning HTTP ${code} on every probe`
          : `${e.hostname} failed every probe (${outcomes.join(", ")})`,
      signals,
      nextSteps: [
        "Check application logs and error rates for the failing service.",
        "Look for a recent deploy or config change and consider rolling back.",
        "Check upstream dependencies (database, cache, third-party APIs)."
      ]
    };
  }

  // No probe failed. The server is up, but it may refuse this request.
  if (rejected.length > 0) {
    const what = rejected[0].error ?? `HTTP ${rejected[0].status}`;
    return {
      severity: "sev3",
      category: "http-4xx",
      headline:
        rejected.length === total
          ? rejected[0].error
            ? `${e.hostname} answers, but the check stopped: ${what}`
            : `${e.hostname} answers but returns ${what}`
          : `${e.hostname} is up but rejected ${rejected.length} of ${total} probes (${what})`,
      signals,
      nextSteps: [
        "The server is up and rejected the request: check the path, auth, redirects, and WAF or bot rules.",
        "If this endpoint used to return 200, check recent routing or access-policy changes."
      ]
    };
  }

  // 3. Latency compared with the endpoint's own history.
  const med = median(good.map((p) => p.latencyMs));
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
    severity: null,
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
    `${f.severity ? `**Severity:** ${f.severity.toUpperCase()} · ` : ""}**Category:** ${f.category}`,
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
  const answers = (d: DnsResult) => d.answers.slice(0, 15).map((x) => `${x.type} ${untrusted(x.data)} ttl=${x.ttl}`);
  return {
    url: e.url,
    symptom: e.symptom,
    dns: {
      A: { rcode: e.dns.a.rcode, answers: answers(e.dns.a) },
      AAAA: { rcode: e.dns.aaaa.rcode, answers: answers(e.dns.aaaa) },
      CNAME: e.dns.cname.answers.filter((x) => x.type === "CNAME").map((x) => untrusted(x.data)),
      dnssecValidated: e.dns.a.dnssecValidated
    },
    probes: e.probes.map((p) => ({
      status: p.status,
      latencyMs: p.latencyMs,
      probedFrom: p.colo,
      redirects: p.redirects.length,
      ...(p.throttled ? { rateLimited: true, retryAfterSeconds: p.retryAfterSeconds } : {}),
      // Only meaningful when the host is behind Cloudflare; Worker subrequests always carry one.
      ...(e.trace.proxied ? { cfCacheStatus: untrusted(p.headers["cf-cache-status"] ?? "none") } : {}),
      error: p.error ?? null
    })),
    cloudflareProxied: e.trace.proxied ?? `unknown: ${e.trace.error ?? "the edge trace failed"}`,
    traceColo: e.trace.colo && untrusted(e.trace.colo, 40),
    baseline: e.baseline
  };
}
