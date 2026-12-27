// Rate limits, counted exactly by a small Durable Object.
//
//   host           key: target hostname. Caps how often the whole app, across
//                  every session, probes one site, so the demo can't be used
//                  to hammer someone else's server.
//   ai             key: client IP. Chat messages and voice transcriptions,
//                  which each cost a Workers AI call.
//   investigation  key: client IP. Investigation Workflows started.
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
import { LIMITS } from "../shared/types";
import { slidingWindow, type LimitResult } from "./monitoring";

export type { LimitResult };

export const RULES = {
  host: { limit: LIMITS.probesPerHostPerMinute, periodSeconds: 60 },
  ai: { limit: LIMITS.aiCallsPerMinute, periodSeconds: 60 },
  investigation: { limit: LIMITS.investigationsPerMinute, periodSeconds: 60 }
} as const;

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

export async function allow(env: Env, rule: RuleName, key: string): Promise<LimitResult> {
  const { limit, periodSeconds } = RULES[rule];
  try {
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${rule}:${key}`));
    return await stub.hit(limit, periodSeconds);
  } catch (err) {
    // If the limiter itself fails, let the request through: a limiter
    // problem shouldn't take the app down.
    console.error(`rate limiter ${rule} failed`, err);
    return { ok: true, retryAfterSeconds: 0 };
  }
}

export function clientIp(request: Request | undefined): string {
  return request?.headers.get("cf-connecting-ip") ?? "local";
}

/**
 * Counts one outbound request against a host's limit, or throws
 * ProbeLimitError. Called before every request to a target, redirect hops and
 * edge traces included, so no path can go around the limit.
 */
export async function guardHost(env: Env, hostname: string): Promise<void> {
  const host = hostname.toLowerCase().replace(/\.$/, ""); // "a.com." is the same host as "a.com"
  const { ok, retryAfterSeconds } = await allow(env, "host", host);
  if (!ok) throw new ProbeLimitError(host, retryAfterSeconds);
}

/** Thrown when the app's own per-host probe limit is reached. */
export class ProbeLimitError extends Error {
  constructor(
    public readonly host: string,
    retryAfterSeconds: number
  ) {
    super(
      `This app already sent ${LIMITS.probesPerHostPerMinute} checks to ${host} in the last minute, so it's holding off to avoid hammering the site. Try again in ${retryAfterSeconds} s.`
    );
    this.name = "ProbeLimitError";
  }
}
