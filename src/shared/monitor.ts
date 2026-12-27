import type { Monitor } from "./types";

/** How late a check may be before the last status stops being trustworthy. */
const OVERDUE_GRACE_MS = 3 * 60_000;

/**
 * Whether a monitor's checks have stopped arriving, for example because other
 * visitors used up the host's shared limit. Its last status may be out of date.
 */
export function isOverdue(m: Monitor, now: number): boolean {
  const from = Math.max(m.lastCheckedAt ?? m.createdAt, m.backoffUntil ?? 0);
  return now - from > m.intervalMinutes * 60_000 + OVERDUE_GRACE_MS;
}
