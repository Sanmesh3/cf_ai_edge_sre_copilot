// Small pieces shared by the chat and the side panel.

import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cx } from "../lib";

export type Tone = "ok" | "warn" | "bad" | "neutral";

const DOT: Record<Tone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  neutral: "bg-ink-3"
};

/** Always sits next to a word that says the same thing, so color is never the only signal. */
export function Dot({ tone, className }: { tone: Tone; className?: string }) {
  return <span aria-hidden className={cx("size-2 shrink-0 rounded-full", DOT[tone], className)} />;
}

/**
 * The data center a measurement came from, stamped like a station code. Every
 * number in this app was measured somewhere, and this says where.
 */
export function Colo({ code, title }: { code: string; title?: string }) {
  return (
    <abbr
      title={title ?? `Measured from Cloudflare's ${code} data center`}
      className="shrink-0 rounded-sm border border-line-strong px-1 font-mono text-xs leading-4 text-ink-2 no-underline"
    >
      {code}
    </abbr>
  );
}

export function Button({
  quiet,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { quiet?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      {...props}
      className={cx(
        "inline-flex h-8 shrink-0 items-center gap-2 rounded-lg px-3 text-[13px] whitespace-nowrap transition-[color,background-color,transform] active:scale-[0.98] disabled:pointer-events-none disabled:opacity-40",
        quiet ? "text-ink-2 hover:bg-raised hover:text-ink" : "border border-line bg-raised text-ink hover:border-line-strong",
        className
      )}
    />
  );
}

export function PulseMark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2 13h4l2.5-7 4 14 3-9 1.5 3H22" />
    </svg>
  );
}
