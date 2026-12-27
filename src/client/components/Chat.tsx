import { isToolUIPart, type UIMessage } from "ai";
import { ArrowRight, ArrowUp, Mic, Square } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { cx, nearBottom } from "../lib";
import { Markdown } from "./Markdown";
import { Readout } from "./Readout";
import { Button } from "./ui";
import { useVoice } from "./useVoice";
import { appendTranscript } from "./voice";
import { LIMITS } from "../../shared/types";

const EXAMPLES = [
  { does: "Check a host", ask: "Is cloudflare.com healthy right now? Check DNS and HTTP." },
  {
    does: "Read its DNS",
    ask: "Compare the A and AAAA records for github.com and tell me if it's behind Cloudflare."
  },
  { does: "Keep watch", ask: "Watch https://example.com every 2 minutes." },
  { does: "Investigate an outage", ask: "Investigate shop.example.invalid: customers say the site is down." }
];

interface Props {
  messages: UIMessage[];
  /** False while the small-screen layout shows the monitors instead. */
  visible: boolean;
  busy: boolean;
  error: string | null;
  onSend: (text: string) => void;
  onRetry: () => void;
  onStop: () => void;
}

export function Chat({ messages, visible, busy, error, onSend: sendMessage, onRetry, onStop }: Props) {
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  // Follow new text only while the reader is at the bottom. Scrolling up to
  // read stops it, and scrolling back down or sending a message resumes it.
  const following = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const onSend = (text: string) => {
    following.current = true;
    sendMessage(text);
  };
  // A transcript is sent right away, like a voice assistant. If a reply is
  // still streaming, or a draft is waiting, it joins the input box instead.
  const voice = useVoice((text) => {
    if (busy || input.trim()) setInput((draft) => appendTranscript(draft, text));
    else onSend(text);
  });

  useEffect(() => {
    const el = scrollRef.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [messages, busy, error, visible]);

  const tooLong = input.trim().length - LIMITS.maxMessageChars;

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = input.trim();
    if (!text || busy || tooLong > 0) return;
    onSend(text);
    setInput("");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <section aria-label="Chat" className={cx("min-h-0 min-w-0 flex-1 flex-col lg:flex", visible ? "flex" : "hidden")}>
      <div
        ref={scrollRef}
        onScroll={(e) => (following.current = nearBottom(e.currentTarget))}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-8 sm:px-8"
      >
        {messages.length === 0 ? (
          <EmptyState onPick={(t) => onSend(t)} />
        ) : (
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
            {messages.map((m) => (
              <Message key={m.id} message={m} />
            ))}
            {busy && messages.at(-1)?.role === "user" && (
              <p role="status" className="text-sm text-ink-3">
                Choosing checks
              </p>
            )}
            {error && !busy && (
              <div role="alert" className="flex items-center gap-4 rounded-xl border border-line bg-card px-4 py-3 text-sm">
                <p className="min-w-0 flex-1 break-words text-bad">{error}</p>
                <Button onClick={onRetry}>Retry</Button>
              </div>
            )}
          </div>
        )}
      </div>

      <form onSubmit={submit} className="px-4 pb-4 sm:px-8 sm:pb-6">
        <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-line bg-card p-2 transition-colors focus-within:border-line-strong">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            rows={1}
            aria-label="Ask about a host"
            placeholder={
              voice.state === "recording"
                ? "Listening. Pause or tap the mic to finish"
                : voice.state === "transcribing"
                  ? "Transcribing"
                  : "Ask about a host"
            }
            className="field-sizing-content max-h-40 min-h-10 min-w-0 flex-1 resize-none bg-transparent px-3 py-2 text-base leading-6 text-ink outline-none placeholder:text-ink-3 sm:text-[15px]"
          />
          {voice.supported && (
            <button
              type="button"
              onClick={voice.state === "recording" ? voice.stop : () => void voice.start()}
              disabled={voice.state === "transcribing"}
              title={voice.state === "recording" ? "Finish speaking" : "Speak your question"}
              aria-label={voice.state === "recording" ? "Finish speaking" : "Speak your question"}
              className={cx(
                "flex size-10 shrink-0 items-center justify-center rounded-lg transition-colors disabled:opacity-40",
                // The pulse means the microphone is live, so it stays.
                voice.state === "recording" ? "animate-pulse bg-bad text-deep" : "text-ink-2 hover:bg-raised hover:text-ink"
              )}
            >
              <Mic size={18} strokeWidth={1.5} aria-hidden />
            </button>
          )}
          {busy ? (
            <button type="button" onClick={onStop} aria-label="Stop" title="Stop" className={SEND}>
              <Square size={14} fill="currentColor" aria-hidden />
            </button>
          ) : (
            <button type="submit" disabled={!input.trim() || tooLong > 0} aria-label="Send" title="Send" className={SEND}>
              <ArrowUp size={18} strokeWidth={2} aria-hidden />
            </button>
          )}
        </div>
        {tooLong > 0 && (
          <p role="status" className="mx-auto mt-2 max-w-3xl px-3 text-[13px] text-bad">
            {`Too long to send. Cut ${tooLong.toLocaleString()} ${tooLong === 1 ? "character" : "characters"}`}
          </p>
        )}
        {voice.error && (
          <p role="alert" className="mx-auto mt-2 max-w-3xl px-3 text-[13px] text-bad">
            {voice.error}
          </p>
        )}
      </form>
    </section>
  );
}

const SEND =
  "flex size-10 shrink-0 items-center justify-center rounded-lg bg-ink text-deep transition-[background-color,transform] hover:bg-white active:scale-[0.98] disabled:bg-raised disabled:text-ink-3";

type Part = UIMessage["parts"][number];

/** Groups neighboring checks, so one answer shows one readout. */
export function groupParts(parts: Part[]): (Part[] | string)[] {
  const out: (Part[] | string)[] = [];
  for (const part of parts) {
    if (isToolUIPart(part)) {
      const last = out.at(-1);
      if (Array.isArray(last)) last.push(part);
      else out.push([part]);
    } else if (part.type === "text" && part.text.trim()) out.push(part.text);
  }
  return out;
}

function Message({ message }: { message: UIMessage }) {
  if (message.role === "user") {
    const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
    return (
      <p className="max-w-[85%] self-end rounded-2xl bg-raised px-4 py-3 text-[15px] leading-6 whitespace-pre-wrap text-ink">
        {text}
      </p>
    );
  }
  return (
    <div className="min-w-0 text-[15px] text-ink-2">
      {groupParts(message.parts).map((g, i) =>
        typeof g === "string" ? <Markdown key={i}>{g}</Markdown> : <Readout key={i} parts={g} />
      )}
    </div>
  );
}

function EmptyState({ onPick }: { onPick: (text: string) => void }) {
  return (
    <div className="enter mx-auto my-auto w-full max-w-3xl">
      <h2 className="max-w-xl text-[28px] leading-[1.15] font-medium text-balance text-ink sm:text-4xl">
        Find out if it's DNS, the network or the origin
      </h2>
      <p className="mt-4 max-w-xl text-[15px] leading-6 text-ink-2">
        Name a public host. The checks run live from Cloudflare's network, and each HTTP reading shows the data center
        it was taken from.
      </p>
      <ul className="mt-10 divide-y divide-line border-y border-line">
        {EXAMPLES.map((ex) => (
          <li key={ex.ask}>
            <button
              onClick={() => onPick(ex.ask)}
              className="group grid w-full grid-cols-[minmax(0,1fr)_16px] items-center gap-x-4 py-3 text-left transition-colors sm:grid-cols-[176px_minmax(0,1fr)_16px]"
            >
              <span className="text-[15px] leading-6 text-ink">{ex.does}</span>
              <span className="row-start-2 text-sm leading-6 text-ink-3 transition-colors group-hover:text-ink sm:row-auto">
                {ex.ask}
              </span>
              <ArrowRight
                size={16}
                strokeWidth={1.5}
                aria-hidden
                className="text-ink-3 transition-colors group-hover:text-ink"
              />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
