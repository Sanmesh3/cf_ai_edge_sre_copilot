// Live network diagnostics that run inside the Worker, on Cloudflare's edge.
//
// Every probe returns a result object, never throws for network failures,
// so the LLM, the scheduler, and the workflow all see the failure as data.

import { ProbeLimitError } from "./ratelimit";
import { normalizeTarget } from "./validate";

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
const defaultFetch: Fetcher = (input, init) => fetch(input, init);

const USER_AGENT = "cf-ai-edge-sre-copilot/0.1 (+health-check)";

// ---------------------------------------------------------------------------
// DNS over HTTPS (1.1.1.1)
// ---------------------------------------------------------------------------

export const DNS_RECORD_TYPES = ["A", "AAAA", "CNAME", "MX", "NS", "TXT", "CAA", "HTTPS"] as const;
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];

const RCODES: Record<number, string> = {
  0: "NOERROR",
  1: "FORMERR",
  2: "SERVFAIL",
  3: "NXDOMAIN",
  4: "NOTIMP",
  5: "REFUSED"
};

const TYPE_NAMES: Record<number, string> = {
  1: "A",
  2: "NS",
  5: "CNAME",
  6: "SOA",
  15: "MX",
  16: "TXT",
  28: "AAAA",
  65: "HTTPS",
  257: "CAA"
};

export interface DnsAnswer {
  name: string;
  type: string;
  ttl: number;
  data: string;
}

export interface DnsResult {
  hostname: string;
  recordType: DnsRecordType;
  resolver: "1.1.1.1";
  rcode: string;
  /** True when the resolver validated the answer with DNSSEC. */
  dnssecValidated: boolean;
  answers: DnsAnswer[];
  latencyMs: number;
  error?: string;
}

interface DohJson {
  Status: number;
  AD?: boolean;
  Answer?: { name: string; type: number; TTL: number; data: string }[];
  Comment?: string | string[];
}

export function parseDohResponse(
  json: DohJson,
  hostname: string,
  recordType: DnsRecordType,
  latencyMs: number
): DnsResult {
  return {
    hostname,
    recordType,
    resolver: "1.1.1.1",
    rcode: RCODES[json.Status] ?? `RCODE_${json.Status}`,
    dnssecValidated: json.AD === true,
    answers: (json.Answer ?? []).map((a) => ({
      name: a.name.replace(/\.$/, ""),
      type: TYPE_NAMES[a.type] ?? String(a.type),
      ttl: a.TTL,
      data: a.data
    })),
    latencyMs
  };
}

export async function dnsLookup(
  hostname: string,
  recordType: DnsRecordType = "A",
  fetcher: Fetcher = defaultFetch
): Promise<DnsResult> {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${recordType}`;
  const started = Date.now();
  try {
    const res = await fetcher(url, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(5000)
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return emptyDns(hostname, recordType, latencyMs, `DoH resolver returned HTTP ${res.status}`);
    }
    return parseDohResponse((await res.json()) as DohJson, hostname, recordType, latencyMs);
  } catch (err) {
    return emptyDns(hostname, recordType, Date.now() - started, errorMessage(err));
  }
}

function emptyDns(
  hostname: string,
  recordType: DnsRecordType,
  latencyMs: number,
  error: string
): DnsResult {
  return {
    hostname,
    recordType,
    resolver: "1.1.1.1",
    rcode: "ERROR",
    dnssecValidated: false,
    answers: [],
    latencyMs,
    error
  };
}

// ---------------------------------------------------------------------------
// HTTP check
// ---------------------------------------------------------------------------

export interface HttpHop {
  url: string;
  status: number;
}

export interface HttpCheckResult {
  url: string;
  finalUrl: string;
  ok: boolean;
  status: number | null;
  latencyMs: number;
  redirects: HttpHop[];
  /** A curated subset of response headers that matter for triage. */
  headers: Record<string, string>;
  cfRay: string | null;
  /**
   * IATA code of the Cloudflare data center the probe ran from, read from cf-ray.
   * A Worker's fetch() response carries Cloudflare's own cf-ray, server and
   * cf-cache-status headers even when the target isn't on Cloudflare, so this
   * says nothing about the target. edgeTrace is the check for that.
   */
  colo: string | null;
  /** The server sent an HTTP response, whatever the status. DNS, TCP and TLS all worked. */
  reachable: boolean;
  /**
   * The server refused this automated request: HTTP 429, or a bot challenge
   * (403/503 with cf-mitigated: challenge). The site is up; we just couldn't
   * measure it. Large sites often do this to requests from cloud IP ranges,
   * Cloudflare Workers included.
   */
  throttled: boolean;
  /** Seconds the server asked us to wait (Retry-After), capped at one hour. */
  retryAfterSeconds: number | null;
  checkedAt: number;
  error?: string;
}

// "server" is left out: on a Worker subrequest it always reads "cloudflare".
const INTERESTING_HEADERS = [
  "content-type",
  "cache-control",
  "cf-cache-status",
  "age",
  "via",
  "x-cache",
  "retry-after",
  "cf-mitigated",
  "strict-transport-security",
  "alt-svc"
];

/** Retry-After is either delay-seconds or an HTTP date. Returns seconds, capped at an hour. */
export function parseRetryAfter(value: string | undefined | null, now = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  let seconds: number;
  if (/^\d+$/.test(v)) seconds = Number(v);
  else {
    const at = Date.parse(v);
    if (Number.isNaN(at)) return null;
    seconds = Math.ceil((at - now) / 1000);
  }
  return Math.min(3600, Math.max(0, seconds));
}

export function isThrottled(status: number | null, headers: Record<string, string>): boolean {
  if (status === 429) return true;
  return (status === 403 || status === 503) && headers["cf-mitigated"]?.toLowerCase() === "challenge";
}

/**
 * Statuses Cloudflare's network makes up when it can't get a proper answer
 * from the server. A Worker's fetch() gets them for any host, so they only
 * mean "Cloudflare to origin" when the host is proxied by Cloudflare.
 */
export const EDGE_ERRORS: Record<number, string> = {
  520: "the server sent an empty or invalid response",
  521: "the server refused the connection",
  522: "the connection to the server timed out",
  523: "the server couldn't be reached",
  524: "the server accepted the connection but took too long to answer",
  525: "the TLS handshake with the server failed",
  526: "the server's TLS certificate is invalid or expired",
  530: "the server's address couldn't be resolved or reached"
};

/** "8f1c2a3b4d5e6f70-SJC" -> "SJC" */
export function coloFromRay(ray: string | null): string | null {
  if (!ray) return null;
  const match = /-([A-Z]{3})$/.exec(ray.trim());
  return match ? match[1] : null;
}

export async function httpCheck(
  rawUrl: string,
  opts: {
    timeoutMs?: number;
    maxRedirects?: number;
    fetcher?: Fetcher;
    /** Runs before each request, redirect hops included. Throws ProbeLimitError to stop the check. */
    guard?: (hostname: string) => Promise<void>;
  } = {}
): Promise<HttpCheckResult> {
  const { timeoutMs = 10_000, maxRedirects = 5, fetcher = defaultFetch, guard } = opts;
  const started = Date.now();
  const redirects: HttpHop[] = [];
  let current = rawUrl;
  // Only time spent on the site's own requests. The rate limiter runs between
  // them and may be on another continent.
  let latencyMs = 0;
  let colo: string | null = null;

  const fail = (error: string, status: number | null = null): HttpCheckResult => ({
    url: rawUrl,
    finalUrl: current,
    ok: false,
    status,
    latencyMs,
    redirects,
    headers: {},
    cfRay: null,
    colo,
    reachable: status !== null,
    throttled: false,
    retryAfterSeconds: null,
    checkedAt: started,
    error
  });

  // Callers validate too. Checking here as well means no path can probe a
  // private or disallowed target, wherever the URL came from.
  const target = normalizeTarget(rawUrl);
  if (!target.ok) return fail(`Target not allowed: ${target.reason}`);

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      await guard?.(new URL(current).hostname);
      const sent = Date.now();
      let res: Response;
      try {
        res = await fetcher(current, {
          method: "GET",
          redirect: "manual",
          // A cached copy would hide that the server is down.
          cache: "no-store",
          headers: { "user-agent": USER_AGENT, accept: "*/*" },
          signal: AbortSignal.timeout(timeoutMs)
        });
        // We only need status and headers. Release the body right away.
        await res.body?.cancel();
      } finally {
        latencyMs += Date.now() - sent;
      }
      const cfRay = res.headers.get("cf-ray");
      colo = coloFromRay(cfRay);

      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        redirects.push({ url: current, status: res.status });
        const next = normalizeTarget(new URL(location, current).toString());
        if (!next.ok) return fail(`Redirected to a disallowed target: ${next.reason}`, res.status);
        current = next.url.toString();
        continue;
      }

      const headers: Record<string, string> = {};
      for (const name of INTERESTING_HEADERS) {
        const value = res.headers.get(name);
        if (value) headers[name] = value.slice(0, 200);
      }
      return {
        url: rawUrl,
        finalUrl: current,
        ok: res.status >= 200 && res.status < 400,
        status: res.status,
        latencyMs,
        redirects,
        headers,
        cfRay,
        colo,
        reachable: true,
        throttled: isThrottled(res.status, headers),
        retryAfterSeconds: parseRetryAfter(headers["retry-after"]),
        checkedAt: started
      };
    }
    // The server answered every time, so report its status. It isn't down.
    return fail(`Too many redirects (more than ${maxRedirects}).`, redirects.at(-1)?.status ?? null);
  } catch (err) {
    // Our own limit says nothing about the site, so it must not look like a failed check.
    if (err instanceof ProbeLimitError) throw err;
    return fail(errorMessage(err));
  }
}

// ---------------------------------------------------------------------------
// Cloudflare edge trace (/cdn-cgi/trace)
// ---------------------------------------------------------------------------

export interface TraceResult {
  hostname: string;
  /** Whether the hostname is proxied through Cloudflare. Null when the trace couldn't tell. */
  proxied: boolean | null;
  colo: string | null;
  httpVersion: string | null;
  tlsVersion: string | null;
  location: string | null;
  error?: string;
}

export function parseTrace(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

export async function edgeTrace(
  hostname: string,
  fetcher: Fetcher = defaultFetch
): Promise<TraceResult> {
  const base: TraceResult = {
    hostname,
    proxied: false,
    colo: null,
    httpVersion: null,
    tlsVersion: null,
    location: null
  };
  try {
    const res = await fetcher(`https://${hostname}/cdn-cgi/trace`, {
      headers: { "user-agent": USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      await res.body?.cancel();
      // A 404 or a redirect comes from a server that doesn't know this path, so
      // it isn't Cloudflare. A refusal or a server error proves nothing.
      const refused = [401, 403, 429].includes(res.status) || res.status >= 500;
      return refused ? { ...base, proxied: null, error: `The trace request got HTTP ${res.status}` } : base;
    }
    const text = (await res.text()).slice(0, 2000);
    const kv = parseTrace(text);
    if (!kv.colo) return base;
    return {
      hostname,
      proxied: true,
      colo: kv.colo ?? null,
      httpVersion: kv.http ?? null,
      tlsVersion: kv.tls ?? null,
      location: kv.loc ?? null
    };
  } catch (err) {
    return { ...base, proxied: null, error: errorMessage(err) };
  }
}

// ---------------------------------------------------------------------------

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "Request timed out";
    return err.message.slice(0, 300);
  }
  return String(err).slice(0, 300);
}
