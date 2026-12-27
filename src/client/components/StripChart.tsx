import type { CheckRow } from "../../server/stats";
import { cx } from "../lib";

const W = 340;
const H = 40;

export interface Strip {
  /** One path per unbroken run of good checks. */
  lines: string[];
  /** Checks with no usable latency, as a position from 0 to 1. */
  marks: { at: number; tone: "bad" | "warn" | "neutral" }[];
  /** The newest check, if it has a reading: position from the top, 0 to 1. */
  latest: number | null;
  /** Highest good reading. Null when no check got one. */
  peakMs: number | null;
}

/** Latency history as a strip chart. A failed check breaks the line instead of drawing a false reading. */
export function strip(rows: CheckRow[]): Strip {
  const reading = (r: CheckRow) => (r.ok === 1 ? r.latency_ms : null);
  const readings = rows.map(reading).filter((ms): ms is number => ms !== null);
  const peakMs = readings.length ? Math.max(...readings) : null;
  const at = (i: number) => (rows.length < 2 ? 1 : i / (rows.length - 1));
  const y = (ms: number) => 0.9 - 0.8 * (ms / Math.max(1, peakMs ?? 1));

  const lines: string[] = [];
  const marks: Strip["marks"] = [];
  let run: string[] = [];
  const endRun = () => {
    // A lone reading between failures still shows, as a short dash.
    if (run.length === 1) run.push(`${Number(run[0].split(",")[0]) + 2},${run[0].split(",")[1]}`);
    if (run.length) lines.push(run.join(" "));
    run = [];
  };
  rows.forEach((r, i) => {
    const ms = reading(r);
    if (ms !== null) {
      run.push(`${(at(i) * W).toFixed(1)},${(y(ms) * H).toFixed(1)}`);
      return;
    }
    endRun();
    marks.push({ at: at(i), tone: r.throttled ? "neutral" : r.status !== null && r.status < 500 ? "warn" : "bad" });
  });
  endRun();

  const last = rows.at(-1);
  const lastMs = last ? reading(last) : null;
  return { lines, marks, latest: lastMs === null ? null : y(lastMs), peakMs };
}

const MARK = { bad: "bg-bad", warn: "bg-warn", neutral: "bg-ink-3" };

export function StripChart({ rows }: { rows: CheckRow[] }) {
  if (rows.length < 2) return null;
  const { lines, marks, latest, peakMs } = strip(rows);
  const bad = marks.filter((m) => m.tone === "bad").length;
  return (
    <figure className="mt-3">
      <div className="relative h-10 border-b border-line">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden className="absolute inset-0 size-full text-ink-2">
          {lines.map((points) => (
            <polyline
              key={points}
              points={points}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
        {marks.map((m) => (
          <span
            key={m.at}
            className={cx("absolute bottom-0 h-full w-0.5 -translate-x-1/2", MARK[m.tone])}
            style={{ left: `${m.at * 100}%` }}
          />
        ))}
        {latest !== null && (
          <span
            className="absolute right-0 size-2 translate-x-1/2 -translate-y-1/2 rounded-full bg-accent"
            style={{ top: `${latest * 100}%` }}
          />
        )}
      </div>
      <figcaption className="mt-2 flex justify-between text-xs leading-4 text-ink-3">
        <span>
          Last {rows.length} checks{bad ? `, ${bad} failed` : ""}
        </span>
        {peakMs !== null && <span className="font-mono">peak {peakMs} ms</span>}
      </figcaption>
    </figure>
  );
}
