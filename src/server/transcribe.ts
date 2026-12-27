// POST /api/transcribe: voice input. The browser records a short clip and
// posts it here, and Whisper on Workers AI turns it into text. This works in
// every browser that can record audio, unlike the Web Speech API, which
// depends on the browser vendor's own speech service.

import { LIMITS } from "../shared/types";
import { clientIp, DailyBudgetError, guardModelCall, isQuotaError, LimitError } from "./ratelimit";

export const STT_MODEL = "@cf/openai/whisper-large-v3-turbo";

/** Spelling hints for the words this app hears most. */
const STT_PROMPT = "Is cloudflare.com up? Check DNS, HTTP, NXDOMAIN, latency, p95 and uptime.";

const TOO_LONG = "That recording is too long. Keep voice questions under 30 seconds.";

export async function transcribe(request: Request, env: Env): Promise<Response> {
  const fail = (status: number, error: string, headers?: HeadersInit) =>
    Response.json({ error }, { status, headers });
  const overLimit = (err: LimitError) => fail(429, err.message, { "retry-after": String(err.retryAfterSeconds) });

  if (request.method !== "POST") return fail(405, "Use POST.");

  // Browsers send Origin on every POST. Refuse other sites' pages, and
  // requests without one, so they can't spend this app's Workers AI quota. A
  // script can fake the header, so the limits below are what caps the cost.
  const origin = request.headers.get("origin");
  if (!origin || !URL.canParse(origin) || new URL(origin).host !== new URL(request.url).host) {
    return fail(403, "Only this app's own page can send audio here.");
  }

  // Voice and chat share one per-visitor budget: each is a Workers AI call.
  try {
    await guardModelCall(env, clientIp(request));
  } catch (err) {
    if (err instanceof LimitError) return overLimit(err);
    throw err;
  }

  // Check the declared size first, then stop reading as soon as the real size passes the cap.
  if (Number(request.headers.get("content-length") ?? 0) > LIMITS.maxAudioBytes) return fail(413, TOO_LONG);
  const audio = await readUpTo(request, LIMITS.maxAudioBytes);
  if (!audio) return fail(413, TOO_LONG);
  if (audio.byteLength === 0) return fail(400, "No audio was received.");

  const lang = new URL(request.url).searchParams.get("lang");
  try {
    const out = await env.AI.run(STT_MODEL, {
      audio: toBase64(audio),
      vad_filter: true,
      initial_prompt: STT_PROMPT,
      ...(lang && /^[a-z]{2}$/.test(lang) ? { language: lang } : {})
    });
    return Response.json({ text: (out.text ?? "").trim() });
  } catch (err) {
    console.error("transcription failed", err);
    if (isQuotaError(err)) return overLimit(new DailyBudgetError());
    return fail(502, "Transcription failed. Try again, or type your question.");
  }
}

/** The request body, or null once it turns out to be longer than `max` bytes. */
async function readUpTo(request: Request, max: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = (request.body as ReadableStream<Uint8Array> | null)?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Base64 in 32 KB slices: spreading a whole clip into one call overflows the stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
