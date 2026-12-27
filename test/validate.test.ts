import { describe, expect, it } from "vitest";
import { checkHostname, hostnameFrom, normalizeTarget } from "../src/server/validate";

describe("normalizeTarget", () => {
  it("adds https:// to bare hostnames", () => {
    const r = normalizeTarget("example.com");
    expect(r.ok && r.url.toString()).toBe("https://example.com/");
  });

  it("keeps paths and drops fragments", () => {
    const r = normalizeTarget("http://api.example.com/health?x=1#frag");
    expect(r.ok && r.url.toString()).toBe("http://api.example.com/health?x=1");
  });

  it.each([
    ["ftp://example.com", "Only http and https"],
    ["https://user:pw@example.com", "credentials"],
    ["https://example.com:22", "Port 22"],
    ["https://127.0.0.1", "IP addresses"],
    ["https://[::1]/", "IP addresses"],
    ["http://localhost:8080", "private or local"],
    ["https://printer.local", "private or local"],
    ["https://db.internal", "private or local"],
    ["https://intranet", "fully qualified"],
    ["", "empty"]
  ])("rejects %s", (input, reason) => {
    const r = normalizeTarget(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(reason);
  });

  it("allows the alternate HTTPS port", () => {
    expect(normalizeTarget("https://example.com:8443/").ok).toBe(true);
  });
});

describe("checkHostname / hostnameFrom", () => {
  it("normalizes case and trailing dots", () => {
    const r = checkHostname("WWW.Example.COM.");
    expect(r.ok && r.hostname).toBe("www.example.com");
  });

  it("rejects labels with leading hyphens", () => {
    expect(checkHostname("-bad.example.com").ok).toBe(false);
  });

  it.each(["127.1", "10.1", "0x7f.1", "127.0.0.1", "2130706433"])("refuses %s, an IP address in disguise", (ip) => {
    expect(hostnameFrom(ip).ok).toBe(false);
  });

  it("extracts the hostname from a URL", () => {
    const r = hostnameFrom("https://api.example.com/v1/health");
    expect(r.ok && r.hostname).toBe("api.example.com");
  });
});
