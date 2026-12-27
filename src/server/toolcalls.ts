// Llama 3.3 on Workers AI sometimes writes its tool calls into the reply as
// JSON text instead of making them, for example:
//
//   ["{\"type\": \"function\", \"name\": \"dns_lookup\", \"parameters\": {...}}", "..."]
//
// The visitor would see that JSON and no check would run. This middleware
// holds back a reply that starts like one, and turns it into real tool calls.
//
// It also sends earlier calls back one at a time. Some Workers AI backends
// refuse a history where one turn made several calls ("This model only
// supports single tool-calls at once!"), even though the model makes them.

import type { LanguageModelMiddleware } from "ai";

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>;
type StreamResult = Awaited<ReturnType<WrapStream>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

export interface WrittenCall {
  toolName: string;
  /** Arguments as JSON text. The tool's own schema validates them. */
  input: string;
}

/** Whether a reply that begins like this could still turn out to be a written tool call. */
export function mayBeToolCall(text: string): boolean {
  const t = text.trimStart();
  return t === "" || /^(\[\s*(["'{[]|$)|\{|<\||`{1,2}$|```)/.test(t) || t === "<";
}

/** Top-level {...} blocks, or null if there is anything else but list punctuation around them. */
function objectsIn(text: string): string[] | null {
  const found: string[] = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (depth > 0 && inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (depth > 0 && c === '"') inString = true;
    else if (c === "{") {
      if (depth++ === 0) start = i;
    } else if (c === "}" && depth > 0) {
      if (--depth === 0) found.push(text.slice(start, i + 1));
    } else if (depth === 0 && !/[\s[\]"',;]/.test(c)) return null;
  }
  return depth === 0 && found.length > 0 ? found : null;
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toCalls(value: unknown, tools: Set<string>): WrittenCall[] | null {
  if (typeof value === "string") return toCalls(readJson(value), tools);
  if (Array.isArray(value)) {
    const each = value.map((v) => toCalls(v, tools));
    return each.length > 0 && each.every((c) => c !== null) ? each.flat() : null;
  }
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  if (typeof o.function === "object" && o.function !== null) return toCalls(o.function, tools);
  if (typeof o.name !== "string" || !tools.has(o.name)) return null;
  const raw = o.parameters ?? o.arguments ?? {};
  const args = typeof raw === "string" ? readJson(raw) : raw;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return null;
  return [{ toolName: o.name, input: JSON.stringify(args) }];
}

/** The tool calls a reply consists of, or null if it is anything else. */
export function parseWrittenCalls(text: string, toolNames: string[]): WrittenCall[] | null {
  const tools = new Set(toolNames);
  const body = text
    .trim()
    .replace(/^<\|python_tag\|>/, "")
    .replace(/^```(?:json)?\s*|\s*```$/g, "")
    .replace(/<\|\w+\|>$/, "")
    .trim();
  const whole = toCalls(readJson(body), tools);
  if (whole) return whole;
  // Not valid JSON as a whole: several objects in a row, or quotes left unescaped.
  for (const candidate of [body, body.replace(/\\"/g, '"')]) {
    const objects = objectsIn(candidate);
    const calls = objects && toCalls(objects, tools);
    if (calls) return calls;
  }
  return null;
}

/** Shown when a written call is cut off or malformed, in place of its raw JSON. */
export class BrokenToolCallError extends Error {
  name = "BrokenToolCallError";
  constructor() {
    super("The model garbled its request for a check, so nothing ran. Try again.");
  }
}

function repair(toolNames: string[]): TransformStream<StreamPart, StreamPart> {
  // The text block being held back, while it could still be a tool call.
  let held: { parts: StreamPart[]; text: string } | null = null;
  let converted = false;
  type Out = TransformStreamDefaultController<StreamPart>;

  const settle = (out: Out) => {
    if (!held) return;
    const { parts, text } = held;
    held = null;
    const calls = parseWrittenCalls(text, toolNames);
    if (calls) {
      converted = true;
      for (const c of calls) out.enqueue({ type: "tool-call", toolCallId: `call_${crypto.randomUUID()}`, ...c });
    } else if (/\bname\\?"\s*:/.test(text) && toolNames.some((n) => text.includes(n))) {
      out.enqueue({ type: "error", error: new BrokenToolCallError() });
    } else {
      for (const p of parts) out.enqueue(p);
    }
  };

  return new TransformStream<StreamPart, StreamPart>({
    transform(part, out) {
      if (part.type === "text-start") {
        settle(out);
        held = { parts: [part], text: "" };
      } else if (part.type === "text-delta" && held) {
        held.parts.push(part);
        held.text += part.delta;
        if (!mayBeToolCall(held.text)) {
          for (const p of held.parts) out.enqueue(p);
          held = null;
        }
      } else if (part.type === "text-end" && held) {
        held.parts.push(part);
        settle(out);
      } else if (part.type === "finish") {
        settle(out);
        out.enqueue(converted ? { ...part, finishReason: { ...part.finishReason, unified: "tool-calls" } } : part);
      } else out.enqueue(part);
    },
    flush: settle
  });
}

type Prompt = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"]["prompt"];

/** Rewrites a turn with several tool calls as several turns, each a call followed by its result. */
export function oneCallPerTurn(prompt: Prompt): Prompt {
  const out: Prompt = [];
  for (let i = 0; i < prompt.length; i++) {
    const turn = prompt[i];
    const calls = turn.role === "assistant" ? turn.content.filter((c) => c.type === "tool-call") : [];
    if (turn.role !== "assistant" || calls.length < 2) {
      out.push(turn);
      continue;
    }
    const results: Extract<Prompt[number], { role: "tool" }>["content"] = [];
    while (prompt[i + 1]?.role === "tool") {
      const next = prompt[++i];
      if (next.role === "tool") results.push(...next.content);
    }
    const rest = turn.content.filter((c) => c.type !== "tool-call");
    calls.forEach((call, n) => {
      out.push({ ...turn, content: n === 0 ? [...rest, call] : [call] });
      const mine = results.filter((x) => x.type === "tool-result" && x.toolCallId === call.toolCallId);
      if (mine.length) out.push({ role: "tool", content: mine });
    });
  }
  return out;
}

export const llamaToolCalls: LanguageModelMiddleware = {
  specificationVersion: "v4",
  transformParams: async ({ params }) => ({ ...params, prompt: oneCallPerTurn(params.prompt) }),
  wrapStream: async ({ doStream, params }) => {
    const result = await doStream();
    const names = (params.tools ?? []).map((t) => t.name);
    return names.length ? { ...result, stream: result.stream.pipeThrough(repair(names)) } : result;
  }
};
