// Rate limits, counted exactly by a small Durable Object.
//
//   host           key: target hostname. Caps how often the whole app, across
//                  every session, probes one site, so the demo can't be used
//                  to hammer someone else's server.
//   site           key: registrable domain. The same, across all of a site's
//                  subdomains, so a wildcard name can't multiply the limit.
//   probe          key: visitor. Checks one visitor asks for, on any host.
//   ai             key: visitor. Every Workers AI call: each step of a chat
//                  reply, and each voice transcription.
//   aiVisitorDaily key: visitor and UTC date. One visitor's share of aiDaily,
//                  reports of their investigations included.
//   aiDaily        key: the UTC date, which is when Workers AI's own quota resets. Every Workers AI call by anyone, reports included.
//   investigation  key: visitor. Investigations started by hand or in chat.
//   monitor        key: visitor. New monitors.
//   autoInvestigation  key: the visitor who added the monitor.
//
// A visitor is an IPv4 address or an IPv6 /64, which is what one person has.
//
// Each (rule, key) pair gets its own RateLimiter instance, which keeps a
// sliding-window log of recent hits. Because a Durable Object is a single
// instance worldwide, the count is exact and global.
//
// I first used the Workers Rate Limiting binding. It's fast, but its counts
// are approximate and kept per Cloudflare location, and in production it let
// more than 100 requests from one IP through a limit of 15 a minute over a
// few minutes. A per-host limit is meant to be global anyway, which is what
// Cloudflare's docs suggest Durable Objects for.

import { DurableObject } from "cloudflare:workers";
import { getDomain } from "tldts";
import { LIMITS } from "../shared/types";
import { slidingWindow, type LimitResult } from "./monitoring";

export type { LimitResult };

const DAY = 86_400;

interface Rule {
  limit: number;
  periodSeconds: number;
  /** Part of the limit kept for scheduled monitor checks. */
  reserved?: number;
}

export const RULES = {
  host: { limit: LIMITS.probesPerHostPerMinute, periodSeconds: 60, reserved: LIMITS.reservedForMonitorsPerHost },
  site: { limit: LIMITS.probesPerSitePerMinute, periodSeconds: 60, reserved: LIMITS.reservedForMonitorsPerSite },
  probe: { limit: LIMITS.probesPerVisitorPerMinute, periodSeconds: 60 },
  ai: { limit: LIMITS.aiCallsPerMinute, periodSeconds: 60 },
  aiVisitorDaily: { limit: LIMITS.aiCallsPerVisitorPerDay, periodSeconds: DAY },
  aiDaily: { limit: LIMITS.aiCallsPerDay, periodSeconds: DAY },
  investigation: { limit: LIMITS.investigationsPerMinute, periodSeconds: 60 },
  monitor: { limit: LIMITS.newMonitorsPerDay, periodSeconds: DAY },
  autoInvestigation: { limit: LIMITS.autoInvestigationsPerDay, periodSeconds: DAY }
} satisfies Record<string, Rule>;

/** What a rule allows. Only scheduled checks can use the reserved part. */
export function limitFor(rule: RuleName, scheduled = false): number {
  const { limit, reserved = 0 }: Rule = RULES[rule];
  return scheduled ? limit : limit - reserved;
}

export type RuleName = keyof typeof RULES;

export class RateLimiter extends DurableObject<Env> {
  #hits: number[] | null = null;

  async hit(limit: number, periodSeconds: number): Promise<LimitResult> {
    const now = Date.now();
    const periodMs = periodSeconds * 1000;
    this.#hits ??= (await this.ctx.storage.get<number[]>("hits")) ?? [];
    const { hits, result } = slidingWindow(this.#hits, now, limit, periodMs);
    this.#hits = hits;
    if (result.ok) {
      await this.ctx.storage.put("hits", hits);
      // Fires one period after the latest hit, when every hit has expired.
      await this.ctx.storage.setAlarm(now + periodMs);
    }
    return result;
  }

  async alarm() {
    this.#hits = [];
    await this.ctx.storage.deleteAll();
  }
}

export async function allow(env: Env, rule: RuleName, key: string, scheduled = false): Promise<LimitResult> {
  const { periodSeconds } = RULES[rule];
  try {
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${rule}:${key}`));
    return await stub.hit(limitFor(rule, scheduled), periodSeconds);
  } catch (err) {
    // If the limiter itself fails, let the request through: a limiter
    // problem shouldn't take the app down.
    console.error(`rate limiter ${rule} failed`, err);
    return { ok: true, retryAfterSeconds: 0 };
  }
}

/**
 * The key a visitor's limits are counted under. An IPv6 user usually has a
 * whole /64 and can change address at will, so the /64 is the visitor.
 */
export function visitorKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const mapped = /^::ffff:(\d+(?:\.\d+){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(zeros).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export function clientIp(request: Request | undefined): string {
  return visitorKey(request?.headers.get("cf-connecting-ip") ?? "local");
}

const waitText = (seconds: number) => (seconds < 120 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`);

/** A limit of this app was reached. The message is written for the visitor. */
export class LimitError extends Error {
  name = "LimitError";
  constructor(
    message: string,
    public readonly retryAfterSeconds = 60
  ) {
    super(message);
  }
}

/** The day's Workers AI budget is used up: the visitor's share, this app's cap, or the account's own quota. */
export class DailyBudgetError extends LimitError {
  name = "DailyBudgetError";
  constructor(now = Date.now(), whose: "visitor" | "demo" = "demo") {
    const seconds = Math.ceil((DAY * 1000 - (now % (DAY * 1000))) / 1000);
    const hours = Math.round(seconds / 3600);
    const wait = hours < 1 ? "in less than an hour" : `in about ${hours} ${hours === 1 ? "hour" : "hours"}`;
    super(
      `${whose === "visitor" ? "You've used your share of this demo's free AI quota for today." : "This demo has used its free AI quota for today."} Chat and voice are back at 00:00 UTC, ${wait}. Until then, the monitors and investigations in the side panel still work.`,
      seconds
    );
  }
}

/** Whether Workers AI refused a call because the account's daily quota is used up. */
export function isQuotaError(err: unknown): boolean {
  return err instanceof Error && /daily free allocation|\bneurons\b/i.test(err.message);
}

/**
 * Counts one Workers AI call, or throws LimitError. `visitor` is null when it
 * isn't known who asked. A report is written in the background, so it only
 * counts against the daily limits, not the visitor's limit per minute.
 */
export async function guardModelCall(env: Env, visitor: string | null, background = false): Promise<void> {
  if (visitor && !background) {
    const mine = await allow(env, "ai", `ip:${visitor}`);
    if (!mine.ok) {
      throw new LimitError(
        `You've reached this demo's limit of ${LIMITS.aiCallsPerMinute} model calls a minute, which chat and voice share. A question usually takes 2 or 3. Try again in ${waitText(mine.retryAfterSeconds)}.`,
        mine.retryAfterSeconds
      );
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  if (visitor && !(await allow(env, "aiVisitorDaily", `ip:${visitor}:${today}`)).ok) {
    throw new DailyBudgetError(Date.now(), "visitor");
  }
  if (!(await allow(env, "aiDaily", today)).ok) throw new DailyBudgetError();
}

/** Counts one check a visitor asked for, on any host, or throws LimitError. */
export async function guardVisitorProbe(env: Env, visitor: string): Promise<void> {
  const { ok, retryAfterSeconds } = await allow(env, "probe", `ip:${visitor}`);
  if (!ok) {
    throw new LimitError(
      `You've run ${LIMITS.probesPerVisitorPerMinute} checks in the last minute, which is this demo's limit. Try again in ${waitText(retryAfterSeconds)}.`
    );
  }
}

/**
 * Counts one outbound request against the limits of a host and its site, or
 * throws ProbeLimitError. Called before every request to a target, redirect hops and
 * edge traces included, so no path can go around the limit.
 */
export async function guardHost(env: Env, hostname: string, scheduled = false): Promise<void> {
  const host = hostname.toLowerCase().replace(/\.$/, ""); // "a.com." is the same host as "a.com"
  const site = getDomain(host, { allowPrivateDomains: true }) ?? host;
  for (const [rule, key] of [["host", host], ["site", site]] as const) {
    const { ok, retryAfterSeconds } = await allow(env, rule, key, scheduled);
    if (!ok) throw new ProbeLimitError(key, retryAfterSeconds, limitFor(rule, scheduled));
  }
}

/** Thrown when the app's own limit for a host or its site is reached. */
export class ProbeLimitError extends LimitError {
  constructor(
    public readonly host: string,
    retryAfterSeconds: number,
    limit: number = limitFor("host")
  ) {
    super(
      `This app already sent ${limit} checks to ${host} in the last minute, so it's holding off to avoid hammering the site. Try again in ${retryAfterSeconds} s.`,
      retryAfterSeconds
    );
    this.name = "ProbeLimitError";
  }
}
