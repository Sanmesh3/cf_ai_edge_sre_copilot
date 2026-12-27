import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allow, clientIp, DailyBudgetError, guardHost, guardModelCall, limitFor, ProbeLimitError, RULES, visitorKey } from "../src/server/ratelimit";
import { LIMITS } from "../src/shared/types";
import { limiterNamespace, memoryStorage, newLimiter } from "./helpers";

const T0 = 1_700_000_000_000;
const at = (ms: number) => vi.setSystemTime(T0 + ms);

beforeEach(() => {
  vi.useFakeTimers();
  at(0);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RateLimiter Durable Object", () => {
  it("allows exactly the limit, then says when to retry", async () => {
    const limiter = newLimiter();
    for (let i = 0; i < 15; i++) {
      at(i * 1000);
      expect((await limiter.hit(15, 60)).ok).toBe(true);
    }
    at(15_000);
    // The first hit (t=0) leaves the window at t=60s.
    expect(await limiter.hit(15, 60)).toEqual({ ok: false, retryAfterSeconds: 45 });
  });

  it("lets a client back in once its old hits age out", async () => {
    const limiter = newLimiter();
    for (let i = 0; i < 3; i++) await limiter.hit(3, 60);
    expect((await limiter.hit(3, 60)).ok).toBe(false);
    at(60_000);
    expect((await limiter.hit(3, 60)).ok).toBe(true);
  });

  it("keeps its count across a restart, because the hits are in storage", async () => {
    const store = memoryStorage();
    const first = newLimiter(store);
    for (let i = 0; i < 10; i++) await first.hit(15, 60);

    const restarted = newLimiter(store); // same storage, empty memory
    const results = [];
    for (let i = 0; i < 6; i++) results.push((await restarted.hit(15, 60)).ok);
    expect(results).toEqual([true, true, true, true, true, false]);
  });

  it("doesn't store rejected attempts", async () => {
    const store = memoryStorage();
    const limiter = newLimiter(store);
    for (let i = 0; i < 7; i++) await limiter.hit(2, 60);
    expect(store.data.get("hits")).toHaveLength(2);
  });

  it("sets an alarm for when every hit has expired, which clears storage", async () => {
    const store = memoryStorage();
    const limiter = newLimiter(store);
    await limiter.hit(2, 60);
    expect(store.alarm()).toBe(T0 + 60_000);
    at(10_000);
    await limiter.hit(2, 60);
    expect(store.alarm()).toBe(T0 + 70_000);

    at(70_000);
    await limiter.alarm();
    expect(store.data.size).toBe(0);
    expect((await limiter.hit(2, 60)).ok).toBe(true);
  });
});

describe("allow", () => {
  it("counts each rule and key separately", async () => {
    const { ns, objects } = limiterNamespace();
    const env = { RATE_LIMITER: ns } as Env;
    for (let i = 0; i < LIMITS.investigationsPerMinute; i++) {
      expect((await allow(env, "investigation", "ip:198.51.100.1")).ok).toBe(true);
    }
    expect((await allow(env, "investigation", "ip:198.51.100.1")).ok).toBe(false);
    expect((await allow(env, "investigation", "ip:198.51.100.2")).ok).toBe(true);
    expect((await allow(env, "ai", "ip:198.51.100.1")).ok).toBe(true);
    expect([...objects.keys()]).toEqual([
      "investigation:ip:198.51.100.1",
      "investigation:ip:198.51.100.2",
      "ai:ip:198.51.100.1"
    ]);
  });

  it("applies each rule's own limit", async () => {
    const env = { RATE_LIMITER: limiterNamespace().ns } as Env;
    for (const rule of Object.keys(RULES) as (keyof typeof RULES)[]) {
      const limit = limitFor(rule);
      const oks = [];
      for (let i = 0; i <= limit; i++) oks.push((await allow(env, rule, "k")).ok);
      expect(oks.filter(Boolean)).toHaveLength(limit);
      expect(oks.at(-1)).toBe(false);
    }
  });

  it("lets the request through if the limiter itself fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      idFromName: () => ({}),
      get: () => ({
        hit: async () => {
          throw new Error("Durable Object reset");
        }
      })
    } as unknown as Env["RATE_LIMITER"];
    expect(await allow({ RATE_LIMITER: broken } as Env, "host", "example.com")).toEqual({
      ok: true,
      retryAfterSeconds: 0
    });
    expect(error).toHaveBeenCalledOnce();
  });
});

describe("clientIp", () => {
  it("reads the visitor's IP from cf-connecting-ip", () => {
    const req = new Request("https://app.example/", { headers: { "cf-connecting-ip": "2001:db8::1" } });
    expect(clientIp(req)).toBe("2001:db8:0:0::/64");
  });
  it("falls back to one shared key in local dev", () => {
    expect(clientIp(new Request("https://app.example/"))).toBe("local");
    expect(clientIp(undefined)).toBe("local");
  });
});

describe("ProbeLimitError", () => {
  it("says which host, why, and when to retry", () => {
    const err = new ProbeLimitError("google.com", 12);
    expect(err.message).toContain(`${limitFor("host")} checks to google.com`);
    expect(err.message).toContain("Try again in 12 s");
    expect(err.host).toBe("google.com");
  });
});

describe("visitorKey", () => {
  it("treats every address in an IPv6 /64 as one visitor", () => {
    const key = visitorKey("2001:db8:1:2::1");
    expect(key).toBe("2001:db8:1:2::/64");
    for (const same of ["2001:db8:1:2:ffff:1:2:3", "2001:0DB8:0001:0002::9"]) expect(visitorKey(same)).toBe(key);
    expect(visitorKey("2001:db8:1:3::1")).not.toBe(key);
  });
  it("keeps IPv4 addresses whole", () => {
    expect(visitorKey("198.51.100.1")).toBe("198.51.100.1");
    expect(visitorKey("::ffff:198.51.100.1")).toBe("198.51.100.1");
  });
});

describe("guardHost", () => {
  /** How many different hostnames get through before the limit stops them. */
  const reach = async (host: (i: number) => string) => {
    const env = { RATE_LIMITER: limiterNamespace().ns } as Env;
    for (let i = 0; i < 100; i++) {
      try {
        await guardHost(env, host(i));
      } catch {
        return i;
      }
    }
    return 100;
  };
  it("limits a whole site, so wildcard subdomains don't multiply the budget", async () => {
    expect(await reach((i) => `a${i}.victim.co.uk`)).toBe(limitFor("site"));
  });
  it("doesn't lump together separate sites on a shared platform", async () => {
    expect(await reach((i) => `user${i}.github.io`)).toBe(100);
  });
});

describe("guardModelCall", () => {
  it("stops everyone once the day's budget is used, whoever used it", async () => {
    const env = { RATE_LIMITER: limiterNamespace().ns } as Env;
    for (let i = 0; i < LIMITS.aiCallsPerDay; i++) await guardModelCall(env, `v${i}`);
    await expect(guardModelCall(env, "new")).rejects.toThrow(/back at 00:00 UTC/);
    await expect(guardModelCall(env, null)).rejects.toThrow(/back at 00:00 UTC/);
    // Cloudflare's quota resets at midnight UTC, so this one does too.
    vi.setSystemTime(Math.ceil((T0 + 1) / 86_400_000) * 86_400_000);
    await expect(guardModelCall(env, null)).resolves.toBeUndefined();
  });

  it("stops one visitor at their share of the day, and leaves the rest to others", async () => {
    const env = { RATE_LIMITER: limiterNamespace().ns } as Env;
    // Spread out, so the limit per minute isn't what stops them. Reports count too.
    for (let i = 0; i < LIMITS.aiCallsPerVisitorPerDay; i++) {
      vi.setSystemTime(T0 + i * 10_000);
      await guardModelCall(env, "v1", i % 2 === 0);
    }
    await expect(guardModelCall(env, "v1")).rejects.toThrow(/your share.*back at 00:00 UTC/);
    await expect(guardModelCall(env, "v1", true)).rejects.toThrow(/your share/);
    await expect(guardModelCall(env, "v2")).resolves.toBeUndefined();
    vi.setSystemTime(Math.ceil((T0 + 1) / 86_400_000) * 86_400_000);
    await expect(guardModelCall(env, "v1")).resolves.toBeUndefined();
  });

  it("says how long until the quota is back", () => {
    const at = (time: string) => new DailyBudgetError(Date.parse(`2026-12-27T${time}Z`));
    expect(at("08:48:00").message).toContain("in about 15 hours");
    expect(at("22:50:00").message).toContain("in about 1 hour.");
    expect(at("23:50:00").message).toContain("in less than an hour");
    expect(at("23:50:00").retryAfterSeconds).toBe(600);
  });
});
