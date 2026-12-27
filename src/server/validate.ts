// Input validation for anything the LLM or the user asks us to probe.
//
// The agent makes outbound requests to user-supplied targets, so we keep the
// surface small: public hostnames only, http(s) only, standard ports, no
// credentials in URLs, and no IP literals (Workers refuse direct-IP fetches
// anyway, and blocking them here gives a clearer error).

import { LIMITS } from "../shared/types";

export type TargetResult =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

export type HostnameResult =
  | { ok: true; hostname: string }
  | { ok: false; reason: string };

const ALLOWED_PORTS = new Set(["", "80", "443", "8080", "8443"]);
const BLOCKED_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".intranet",
  ".lan",
  ".home.arpa",
  ".corp"
];
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

export function checkHostname(raw: string): HostnameResult {
  const hostname = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!hostname) return { ok: false, reason: "Hostname is empty." };
  if (hostname.length > 253) {
    return { ok: false, reason: "Hostname is longer than 253 characters." };
  }
  if (hostname.includes(":") || hostname.startsWith("[")) {
    return { ok: false, reason: "IP addresses aren't supported. Use a hostname." };
  }
  if (IPV4.test(hostname)) {
    return { ok: false, reason: "IP addresses aren't supported. Use a hostname." };
  }
  if (hostname === "localhost" || BLOCKED_SUFFIXES.some((s) => hostname.endsWith(s))) {
    return { ok: false, reason: `${hostname} is a private or local name.` };
  }
  const labels = hostname.split(".");
  if (labels.length < 2) {
    return { ok: false, reason: `${hostname} isn't a fully qualified domain name.` };
  }
  // Punycode (xn--) labels pass this check; raw Unicode is converted by URL().
  if (!labels.every((l) => LABEL.test(l))) {
    return { ok: false, reason: `${hostname} contains invalid characters.` };
  }
  return { ok: true, hostname };
}

/** Accepts "example.com", "example.com/health" or a full http(s) URL. */
export function normalizeTarget(input: string): TargetResult {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, reason: "URL is empty." };

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, reason: `"${input}" isn't a valid URL.` };
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: `Only http and https are supported (got ${url.protocol}).` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "URLs with embedded credentials aren't allowed." };
  }
  if (!ALLOWED_PORTS.has(url.port)) {
    return { ok: false, reason: `Port ${url.port} isn't allowed. Use 80, 443, 8080 or 8443.` };
  }

  const host = checkHostname(url.hostname);
  if (!host.ok) return host;

  url.hash = "";
  return { ok: true, url };
}

/** normalizeTarget for a URL someone typed: these are stored and shown to the model, so cap the length. */
export function userTarget(input: string): TargetResult {
  if (input.trim().length > LIMITS.maxUrlChars) {
    return { ok: false, reason: `That URL is longer than ${LIMITS.maxUrlChars} characters.` };
  }
  return normalizeTarget(input);
}

/**
 * Pulls a hostname out of either a bare hostname or a URL. Both go through the
 * URL parser, which expands IP shorthand such as "127.1" so it gets refused.
 */
export function hostnameFrom(input: string): HostnameResult {
  const target = userTarget(input);
  return target.ok ? checkHostname(target.url.hostname) : target;
}
