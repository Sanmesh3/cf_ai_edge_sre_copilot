import { routeAgentRequest } from "agents";
import { LIMITS } from "../shared/types";
import { allow, clientIp } from "./ratelimit";

export { SreAgent } from "./agent";
export { RateLimiter } from "./ratelimit";
export { IncidentWorkflow } from "./workflow";

const STT_MODEL = "@cf/openai/whisper-large-v3-turbo";

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    // Health endpoint that reports which Cloudflare colo served the request.
    if (url.pathname === "/healthz") {
      return Response.json({
        ok: true,
        colo: (request.cf?.colo as string | undefined) ?? null,
        time: new Date().toISOString()
      });
    }

    if (url.pathname === "/api/transcribe") return transcribe(request, env);

    // /agents/sre-agent/<session-id> -> the SreAgent Durable Object
    return (
      (await routeAgentRequest(request, env)) ??
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;

/**
 * Voice input: the browser records a short clip and posts it here, and
 * Whisper on Workers AI turns it into text. This works in every browser that
 * can record audio, unlike the Web Speech API, which depends on the browser
 * vendor's own speech service.
 */
async function transcribe(request: Request, env: Env): Promise<Response> {
  const fail = (status: number, error: string, headers?: HeadersInit) =>
    Response.json({ error }, { status, headers });

  if (request.method !== "POST") return fail(405, "Use POST.");
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return fail(403, "Only this app's own page can send audio here.");
  }
  const limited = await allow(env, "ai", `ip:${clientIp(request)}`);
  if (!limited.ok) {
    return fail(
      429,
      `Too many requests: voice and chat share a limit of ${LIMITS.aiCallsPerMinute} a minute per visitor. Try again in ${limited.retryAfterSeconds} s.`,
      { "retry-after": String(limited.retryAfterSeconds) }
    );
  }
  if (Number(request.headers.get("content-length") ?? 0) > LIMITS.maxAudioBytes) {
    return fail(413, "That recording is too long. Keep voice questions under 30 seconds.");
  }
  const audio = new Uint8Array(await request.arrayBuffer());
  if (audio.byteLength === 0) return fail(400, "No audio was received.");
  if (audio.byteLength > LIMITS.maxAudioBytes) {
    return fail(413, "That recording is too long. Keep voice questions under 30 seconds.");
  }

  const lang = new URL(request.url).searchParams.get("lang");
  try {
    const out = await env.AI.run(STT_MODEL, {
      audio: toBase64(audio),
      vad_filter: true,
      // Spelling hints for the words this app hears most.
      initial_prompt: "Is cloudflare.com up? Check DNS, HTTP, NXDOMAIN, latency, p95 and uptime.",
      ...(lang && /^[a-z]{2}$/.test(lang) ? { language: lang } : {})
    });
    return Response.json({ text: (out.text ?? "").trim() });
  } catch (err) {
    console.error("transcription failed", err);
    return fail(502, "Transcription failed. Try again, or type your question.");
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
