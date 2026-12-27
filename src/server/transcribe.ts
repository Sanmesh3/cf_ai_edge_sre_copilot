// POST /api/transcribe: voice input. The browser records a short clip and
// posts it here, and Whisper on Workers AI turns it into text. This works in
// every browser that can record audio, unlike the Web Speech API, which
// depends on the browser vendor's own speech service.

import { LIMITS } from "../shared/types";
import { allow, clientIp } from "./ratelimit";

export const STT_MODEL = "@cf/openai/whisper-large-v3-turbo";

/** Spelling hints for the words this app hears most. */
const STT_PROMPT = "Is cloudflare.com up? Check DNS, HTTP, NXDOMAIN, latency, p95 and uptime.";

const TOO_LONG = "That recording is too long. Keep voice questions under 30 seconds.";

export async function transcribe(request: Request, env: Env): Promise<Response> {
  const fail = (status: number, error: string, headers?: HeadersInit) =>
    Response.json({ error }, { status, headers });

  if (request.method !== "POST") return fail(405, "Use POST.");

  // Browsers always send Origin on a cross-site POST. Refuse other sites'
  // pages so they can't spend this app's Workers AI quota. Sandboxed frames
  // send the literal string "null", which isn't a URL and is refused too.
  const origin = request.headers.get("origin");
  if (origin && (!URL.canParse(origin) || new URL(origin).host !== new URL(request.url).host)) {
    return fail(403, "Only this app's own page can send audio here.");
  }

  // Voice and chat share one per-visitor budget: each is a Workers AI call.
  const limited = await allow(env, "ai", `ip:${clientIp(request)}`);
  if (!limited.ok) {
    return fail(
      429,
      `Too many requests: voice and chat share a limit of ${LIMITS.aiCallsPerMinute} a minute per visitor. Try again in ${limited.retryAfterSeconds} s.`,
      { "retry-after": String(limited.retryAfterSeconds) }
    );
  }

  // Check the declared size before reading the body, then the real size.
  if (Number(request.headers.get("content-length") ?? 0) > LIMITS.maxAudioBytes) return fail(413, TOO_LONG);
  const audio = new Uint8Array(await request.arrayBuffer());
  if (audio.byteLength === 0) return fail(400, "No audio was received.");
  if (audio.byteLength > LIMITS.maxAudioBytes) return fail(413, TOO_LONG);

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
    return fail(502, "Transcription failed. Try again, or type your question.");
  }
}

/** Base64 in 32 KB slices: spreading a whole clip into one call overflows the stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
