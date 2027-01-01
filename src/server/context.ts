// Keeps what the chat sends to the model inside Llama 3.3's 24k-token window.

import { pruneMessages, type ModelMessage, type UIMessage } from "ai";
import { LIMITS } from "../shared/types";

/** About 12k tokens at 3 characters each. The rest is for the prompt, tools and new results. */
export const CONTEXT_CHARS = 36_000;

const cutLongText = (m: UIMessage): UIMessage => ({
  ...m,
  parts: m.parts.map((p) =>
    p.type === "text" && p.text.length > LIMITS.maxMessageChars
      ? { ...p, text: `${p.text.slice(0, LIMITS.maxMessageChars)}\n[The app cut this message here because it was too long.]` }
      : p
  )
});

/**
 * The newest messages that fit both limits, starting at a user message. One
 * huge message is cut instead of failing every turn it stays in the history.
 */
export function fitContext(messages: UIMessage[], maxMessages: number, maxChars = CONTEXT_CHARS): UIMessage[] {
  const kept: UIMessage[] = [];
  let size = 0;
  for (const m of messages.slice(-maxMessages).map(cutLongText).reverse()) {
    size += JSON.stringify(m.parts).length;
    // The latest user message always goes, whatever came after it.
    if (size > maxChars && kept.some((k) => k.role === "user")) break;
    kept.unshift(m);
  }
  const firstUser = kept.findIndex((m) => m.role === "user");
  return firstUser > 0 ? kept.slice(firstUser) : kept;
}

/**
 * Drops tool calls and results from before the previous question. The previous
 * turn keeps its results, so a follow-up like "why LAX?" can be answered from
 * them instead of by running the same checks again.
 */
export function pruneOldToolResults(messages: ModelMessage[]): ModelMessage[] {
  const users = messages.flatMap((m, i) => (m.role === "user" ? [i] : []));
  const keep = messages.length - (users.at(-2) ?? 0);
  return pruneMessages({ messages, toolCalls: `before-last-${keep}-messages` });
}
