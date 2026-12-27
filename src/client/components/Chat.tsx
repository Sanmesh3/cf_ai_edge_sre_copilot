import { isToolUIPart, type UIMessage } from "ai";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { cx, nearBottom } from "../lib";
import { Markdown } from "./Markdown";
import { ToolCard } from "./ToolCard";
import { useVoice } from "./useVoice";

const EXAMPLES = [
  "Is cloudflare.com healthy right now? Check DNS and HTTP.",
  "Compare the A and AAAA records for github.com and tell me if it's behind Cloudflare.",
  "Watch https://example.com every 2 minutes.",
  "Investigate shop.example.invalid: customers say the site is down."
];

interface Props {
  messages: UIMessage[];
  busy: boolean;
  error: string | null;
  onSend: (text: string) => void;
  onRetry: () => void;
  onStop: () => void;
}

export function Chat({ messages, busy, error, onSend: sendMessage, onRetry, onStop }: Props) {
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
  // still streaming, it waits in the input box instead.
  const voice = useVoice((text) => {
    if (busy) setInput(text);
    else onSend(text);
  });

  useEffect(() => {
    const el = scrollRef.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [messages, busy, error]);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const text = input.trim();
    if (!text || busy) return;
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
    <section className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={(e) => (following.current = nearBottom(e.currentTarget))}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6"
      >
        {messages.length === 0 ? (
          <EmptyState onPick={(t) => onSend(t)} />
        ) : (
          <div className="mx-auto flex max-w-3xl flex-col gap-5">
            {messages.map((m) => (
              <Message key={m.id} message={m} />
            ))}
            {busy && messages.at(-1)?.role === "user" && (
              <div className="flex items-center gap-2 text-sm text-zinc-500">
                <span className="size-1.5 animate-ping rounded-full bg-orange-400" />
                Thinking…
              </div>
            )}
            {error && !busy && (
              <div className="flex items-start gap-3 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                <span className="mt-0.5">⚠</span>
                <p className="min-w-0 flex-1 break-words">{error}</p>
                <button
                  onClick={onRetry}
                  className="shrink-0 rounded-md border border-red-400/40 px-2.5 py-1 text-xs text-red-100 hover:bg-red-500/20"
                >
                  Retry
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <form onSubmit={submit} className="border-t border-zinc-800 bg-zinc-950/80 px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-xl border border-zinc-800 bg-zinc-900 p-2 focus-within:border-zinc-600">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            rows={1}
            placeholder={
              voice.state === "recording"
                ? "Listening… pause or tap the mic to finish"
                : voice.state === "transcribing"
                  ? "Transcribing…"
                  : "Ask about a host…"
            }
            className="max-h-40 min-h-9 min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-base sm:text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
          />
          {voice.supported && (
            <button
              type="button"
              onClick={voice.state === "recording" ? voice.stop : () => void voice.start()}
              disabled={voice.state === "transcribing"}
              title={voice.state === "recording" ? "Finish speaking" : "Speak your question"}
              aria-label={voice.state === "recording" ? "Finish speaking" : "Speak your question"}
              className={cx(
                "flex size-9 shrink-0 items-center justify-center rounded-lg border transition disabled:opacity-60",
                voice.state === "recording"
                  ? "animate-pulse border-red-500/60 bg-red-500/15 text-red-300"
                  : voice.state === "transcribing"
                    ? "border-zinc-700 text-zinc-500"
                    : "border-zinc-700 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200"
              )}
            >
              {voice.state === "transcribing" ? (
                <span className="size-3.5 animate-spin rounded-full border-2 border-zinc-500 border-t-transparent" />
              ) : (
                <MicIcon />
              )}
            </button>
          )}
          {busy ? (
            <button
              type="button"
              onClick={onStop}
              className="h-9 rounded-lg border border-zinc-700 px-3 text-sm text-zinc-300 hover:border-zinc-500"
            >
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              className="h-9 rounded-lg bg-orange-500 px-4 text-sm font-medium text-zinc-950 transition hover:bg-orange-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Send
            </button>
          )}
        </div>
        {voice.error && (
          <p className="mx-auto mt-1 max-w-3xl text-xs text-red-400">Voice: {voice.error}</p>
        )}
      </form>
    </section>
  );
}

function Message({ message }: { message: UIMessage }) {
  if (message.role === "user") {
    const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-zinc-800 px-4 py-2.5 text-sm whitespace-pre-wrap text-zinc-100">
          {text}
        </div>
      </div>
    );
  }

  return (
    <div className="flex gap-3">
      <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-orange-500/15 text-orange-300">
        <PulseIcon />
      </div>
      <div className="min-w-0 flex-1 text-sm text-zinc-200">
        {message.parts.map((part, i) => {
          if (isToolUIPart(part)) return <ToolCard key={i} part={part} />;
          if (part.type === "text" && part.text.trim()) return <Markdown key={i}>{part.text}</Markdown>;
          return null;
        })}
      </div>
    </div>
  );
}

function EmptyState({ onPick }: { onPick: (text: string) => void }) {
  return (
    <div className="mx-auto flex max-w-2xl flex-col items-center pt-10 text-center sm:pt-16">
      <div className="mb-4 flex size-12 items-center justify-center rounded-2xl bg-orange-500/15 text-orange-300">
        <PulseIcon size={26} />
      </div>
      <h2 className="text-xl font-semibold text-zinc-100">What are we debugging today?</h2>
      <p className="mt-2 max-w-md text-sm text-zinc-400">
        I run live DNS and HTTP checks from Cloudflare's network, watch your endpoints, and investigate
        outages with a durable workflow that writes the report for you.
      </p>
      <div className="mt-8 grid w-full gap-2 sm:grid-cols-2">
        {EXAMPLES.map((ex) => (
          <button
            key={ex}
            onClick={() => onPick(ex)}
            className="rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3 text-left text-sm text-zinc-300 transition hover:border-zinc-600 hover:bg-zinc-900"
          >
            {ex}
          </button>
        ))}
      </div>
    </div>
  );
}

export function PulseIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2 13h4l2.5-7 4 14 3-9 1.5 3H22" />
    </svg>
  );
}

function MicIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0M12 17v5" />
    </svg>
  );
}
