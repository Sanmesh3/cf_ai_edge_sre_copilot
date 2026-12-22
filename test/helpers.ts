// Shared fixtures for the unit tests.

import type { HttpCheckResult } from "../src/server/diagnostics";
import { RateLimiter } from "../src/server/ratelimit";
import type { Monitor } from "../src/shared/types";

/** One HTTP check result. A 429 counts as throttled, like httpCheck does. */
export const checkResult = (status: number | null, extra: Partial<HttpCheckResult> = {}): HttpCheckResult => ({
  url: "https://www.google.com/",
  finalUrl: "https://www.google.com/",
  ok: status !== null && status >= 200 && status < 400,
  status,
  latencyMs: 80,
  redirects: [],
  headers: {},
  cfRay: null,
  colo: "LAX",
  reachable: status !== null,
  throttled: status === 429,
  retryAfterSeconds: null,
  checkedAt: 0,
  ...extra
});

export const monitorFixture = (extra: Partial<Monitor> = {}): Monitor => ({
  id: "m1",
  url: "https://www.google.com/",
  intervalMinutes: 5,
  createdAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER,
  lastCheckedAt: null,
  lastStatus: "pending",
  lastHttpStatus: null,
  lastLatencyMs: null,
  lastColo: null,
  lastError: null,
  consecutiveFailures: 0,
  limitedStreak: 0,
  backoffUntil: null,
  ...extra
});

/** The parts of Durable Object storage the RateLimiter uses, kept in memory. */
export function memoryStorage() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    data,
    alarm: () => alarm,
    storage: {
      async get<T>(key: string) {
        return structuredClone(data.get(key)) as T | undefined;
      },
      async put(key: string, value: unknown) {
        data.set(key, structuredClone(value));
      },
      async setAlarm(time: number) {
        alarm = time;
      },
      async deleteAll() {
        data.clear();
      }
    }
  };
}

export type MemoryStorage = ReturnType<typeof memoryStorage>;

/** The real RateLimiter class over in-memory storage. */
export function newLimiter(store: MemoryStorage = memoryStorage()) {
  return new RateLimiter({ storage: store.storage } as unknown as DurableObjectState, {} as Env);
}

/**
 * A stand-in for the RATE_LIMITER namespace binding: one real RateLimiter
 * per name, as idFromName + get would give in production.
 */
export function limiterNamespace() {
  const objects = new Map<string, { limiter: RateLimiter; store: MemoryStorage }>();
  const ns = {
    idFromName: (name: string) => ({ name }),
    get: ({ name }: { name: string }) => {
      let entry = objects.get(name);
      if (!entry) {
        const store = memoryStorage();
        entry = { limiter: newLimiter(store), store };
        objects.set(name, entry);
      }
      return entry.limiter;
    }
  };
  return { ns: ns as unknown as Env["RATE_LIMITER"], objects };
}
