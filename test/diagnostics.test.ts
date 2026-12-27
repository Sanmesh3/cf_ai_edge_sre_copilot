import { describe, expect, it, vi } from "vitest";
import { classify, verdict } from "../src/server/monitoring";
import {
  coloFromRay,
  dnsLookup,
  edgeTrace,
  httpCheck,
  parseDohResponse,
  parseRetryAfter,
  parseTrace
} from "../src/server/diagnostics";
import { ProbeLimitError } from "../src/server/ratelimit";

/** A fetch stub that serves responses from a URL -> Response map. */
function fakeFetch(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetcher = async (url: string) => {
    calls.push(url);
    const handler = routes[url];
    if (!handler) throw new Error(`connect ECONNREFUSED (${url})`);
    return handler();
  };
  return { fetcher, calls };
}

describe("DNS over HTTPS", () => {
  it("parses answers, rcode, and DNSSEC flag", () => {
    const r = parseDohResponse(
      {
        Status: 0,
        AD: true,
        Answer: [
          { name: "www.example.com.", type: 5, TTL: 300, data: "example.com." },
          { name: "example.com.", type: 1, TTL: 60, data: "93.184.215.14" }
        ]
      },
      "www.example.com",
      "A",
      12
    );
    expect(r.rcode).toBe("NOERROR");
    expect(r.dnssecValidated).toBe(true);
    expect(r.answers).toEqual([
      { name: "www.example.com", type: "CNAME", ttl: 300, data: "example.com." },
      { name: "example.com", type: "A", ttl: 60, data: "93.184.215.14" }
    ]);
  });

  it("maps NXDOMAIN", () => {
    expect(parseDohResponse({ Status: 3 }, "nope.invalid", "A", 5).rcode).toBe("NXDOMAIN");
  });

  it("queries 1.1.1.1 and reports resolver failures as data", async () => {
    const { fetcher, calls } = fakeFetch({
      "https://cloudflare-dns.com/dns-query?name=example.com&type=AAAA": () =>
        new Response("oops", { status: 502 })
    });
    const r = await dnsLookup("example.com", "AAAA", fetcher);
    expect(calls).toHaveLength(1);
    expect(r.rcode).toBe("ERROR");
    expect(r.error).toContain("502");
  });
});

describe("httpCheck", () => {
  it("asks the guard before every request, redirect hops included", async () => {
    const { fetcher, calls } = fakeFetch({
      "https://a.example.com/": () => new Response(null, { status: 302, headers: { location: "https://b.example.com/" } }),
      "https://b.example.com/": () => new Response("ok")
    });
    const hosts: string[] = [];
    await httpCheck("https://a.example.com/", { fetcher, guard: async (h) => void hosts.push(h) });
    expect(hosts).toEqual(["a.example.com", "b.example.com"]);

    calls.length = 0;
    const guard = async (h: string) => {
      if (h === "b.example.com") throw new ProbeLimitError(h, 9);
    };
    await expect(httpCheck("https://a.example.com/", { fetcher, guard })).rejects.toBeInstanceOf(ProbeLimitError);
    expect(calls).toEqual(["https://a.example.com/"]);
  });

  it("refuses a disallowed target without fetching it", async () => {
    const { fetcher, calls } = fakeFetch({});
    for (const url of ["http://localhost:8080/", "http://10.0.0.1/", "https://example.com:5198/"]) {
      const r = await httpCheck(url, { fetcher });
      expect(r).toMatchObject({ ok: false, status: null, error: expect.stringContaining("not allowed") });
    }
    expect(calls).toEqual([]);
  });

  it("follows redirects and extracts colo from cf-ray", async () => {
    const { fetcher } = fakeFetch({
      "https://example.com/": () =>
        new Response(null, { status: 301, headers: { location: "https://www.example.com/" } }),
      "https://www.example.com/": () =>
        new Response("ok", {
          status: 200,
          headers: { "cf-ray": "8f1c2a3b4d5e6f70-SJC", server: "cloudflare", "cf-cache-status": "HIT" }
        })
    });
    const r = await httpCheck("https://example.com/", { fetcher });
    expect(r.ok).toBe(true);
    expect(r.status).toBe(200);
    expect(r.finalUrl).toBe("https://www.example.com/");
    expect(r.redirects).toEqual([{ url: "https://example.com/", status: 301 }]);
    expect(r.colo).toBe("SJC");
    expect(r.headers.server).toBeUndefined();
    expect(r.headers["cf-cache-status"]).toBe("HIT");
  });

  it("refuses redirects to private targets", async () => {
    const { fetcher } = fakeFetch({
      "https://example.com/": () =>
        new Response(null, { status: 302, headers: { location: "http://localhost/admin" } })
    });
    const r = await httpCheck("https://example.com/", { fetcher });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("disallowed target");
  });

  it("stops redirect loops", async () => {
    const { fetcher } = fakeFetch({
      "https://example.com/": () =>
        new Response(null, { status: 302, headers: { location: "https://example.com/" } })
    });
    const r = await httpCheck("https://example.com/", { fetcher, maxRedirects: 3 });
    expect(r.error).toContain("Too many redirects");
    // The server answered every request, so a loop isn't an outage.
    expect(r).toMatchObject({ status: 302, reachable: true });
    expect(classify(r)).toBe("degraded");
    expect(verdict(r)).toMatch(/^REACHABLE/);
  });

  it("times the site's requests only, not the rate limiter between them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const guard = async () => void vi.setSystemTime(Date.now() + 900);
      const fetcher = async (_url: string, init?: RequestInit) => {
        vi.setSystemTime(Date.now() + 50);
        expect(init?.cache).toBe("no-store"); // a cached copy would hide an outage
        return new Response("ok");
      };
      expect((await httpCheck("https://example.com/", { fetcher, guard })).latencyMs).toBe(50);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns network errors as results instead of throwing", async () => {
    const { fetcher } = fakeFetch({});
    const r = await httpCheck("https://down.example.com/", { fetcher });
    expect(r.ok).toBe(false);
    expect(r.status).toBeNull();
    expect(r.error).toContain("ECONNREFUSED");
  });

  it("treats 5xx as not ok", async () => {
    const { fetcher } = fakeFetch({
      "https://example.com/": () => new Response("bad gateway", { status: 522 })
    });
    const r = await httpCheck("https://example.com/", { fetcher });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(522);
    expect(r.reachable).toBe(true);
    expect(r.throttled).toBe(false);
  });

  it("marks 429 as reachable and throttled, with Retry-After", async () => {
    const { fetcher } = fakeFetch({
      "https://example.com/": () => new Response(null, { status: 429, headers: { "retry-after": "120" } })
    });
    const r = await httpCheck("https://example.com/", { fetcher });
    expect(r).toMatchObject({ ok: false, reachable: true, throttled: true, retryAfterSeconds: 120 });
  });

  it("treats a Cloudflare bot challenge as throttled, but a plain 403 as a real answer", async () => {
    const { fetcher } = fakeFetch({
      "https://a.example.com/": () => new Response(null, { status: 403, headers: { "cf-mitigated": "challenge" } }),
      "https://b.example.com/": () => new Response(null, { status: 403 })
    });
    expect((await httpCheck("https://a.example.com/", { fetcher })).throttled).toBe(true);
    expect((await httpCheck("https://b.example.com/", { fetcher })).throttled).toBe(false);
  });

  it("marks network failures as unreachable", async () => {
    const { fetcher } = fakeFetch({});
    const r = await httpCheck("https://down.example.com/", { fetcher });
    expect(r).toMatchObject({ reachable: false, throttled: false, status: null });
  });
});

describe("Retry-After", () => {
  it("parses seconds and HTTP dates, and caps at an hour", () => {
    const now = Date.parse("2026-12-21T12:00:00Z");
    expect(parseRetryAfter("30", now)).toBe(30);
    expect(parseRetryAfter("Mon, 21 Dec 2026 12:02:00 GMT", now)).toBe(120);
    expect(parseRetryAfter("86400", now)).toBe(3600);
    expect(parseRetryAfter("soon", now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });
});

describe("edge trace", () => {
  it("parses /cdn-cgi/trace output", () => {
    const kv = parseTrace("fl=12f\nh=example.com\ncolo=AMS\nhttp=http/2\ntls=TLSv1.3\nloc=NL\n");
    expect(kv).toMatchObject({ colo: "AMS", http: "http/2", tls: "TLSv1.3", loc: "NL" });
  });

  it("detects proxied and non-proxied hosts", async () => {
    const { fetcher } = fakeFetch({
      "https://proxied.example.com/cdn-cgi/trace": () => new Response("colo=LHR\ntls=TLSv1.3\nhttp=http/2\n"),
      "https://direct.example.com/cdn-cgi/trace": () => new Response("not found", { status: 404 })
    });
    expect(await edgeTrace("proxied.example.com", fetcher)).toMatchObject({ proxied: true, colo: "LHR" });
    expect(await edgeTrace("direct.example.com", fetcher)).toMatchObject({ proxied: false, colo: null });
  });

  it("says unknown, not unproxied, when the trace is refused or fails", async () => {
    const { fetcher } = fakeFetch({
      "https://blocked.example.com/cdn-cgi/trace": () => new Response("no", { status: 403 }),
      "https://broken.example.com/cdn-cgi/trace": () => new Response("no", { status: 522 })
    });
    for (const host of ["blocked.example.com", "broken.example.com", "unreachable.example.com"]) {
      expect(await edgeTrace(host, fetcher)).toMatchObject({ proxied: null, error: expect.any(String) });
    }
  });

  it("parses colo codes from ray IDs", () => {
    expect(coloFromRay("8f1c2a3b4d5e6f70-FRA")).toBe("FRA");
    expect(coloFromRay("garbage")).toBeNull();
    expect(coloFromRay(null)).toBeNull();
  });
});
