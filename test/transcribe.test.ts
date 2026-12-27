import { afterEach, describe, expect, it, vi } from "vitest";
import { allow } from "../src/server/ratelimit";
import { STT_MODEL, toBase64, transcribe } from "../src/server/transcribe";
import { LIMITS } from "../src/shared/types";
import { limiterNamespace } from "./helpers";

const APP = "https://copilot.example.workers.dev";
const CLIP = new Uint8Array([26, 69, 223, 163, 1, 0, 0, 0]);

type Run = (model: string, input: Record<string, unknown>) => Promise<{ text?: string }>;

function setup(run: Run = async () => ({ text: "  Is google.com up?  " })) {
  const ai = vi.fn(run);
  const env = { AI: { run: ai }, RATE_LIMITER: limiterNamespace().ns } as unknown as Env;
  return { env, ai };
}

function post(
  body: BodyInit | null = CLIP,
  { origin = APP as string | null, ip = "203.0.113.7", query = "?lang=en", headers = {} as Record<string, string> } = {}
) {
  return new Request(`${APP}/api/transcribe${query}`, {
    method: "POST",
    headers: {
      "content-type": "audio/webm",
      "cf-connecting-ip": ip,
      ...(origin ? { origin } : {}),
      ...headers
    },
    body
  });
}

afterEach(() => vi.restoreAllMocks());

describe("POST /api/transcribe", () => {
  it("sends the clip to Whisper and returns the trimmed text", async () => {
    const { env, ai } = setup();
    const res = await transcribe(post(), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "Is google.com up?" });
    expect(ai).toHaveBeenCalledWith(STT_MODEL, {
      audio: Buffer.from(CLIP).toString("base64"),
      vad_filter: true,
      initial_prompt: expect.stringContaining("cloudflare.com"),
      language: "en"
    });
  });

  it("only passes a two-letter language code on to Whisper", async () => {
    const { env, ai } = setup();
    await transcribe(post(CLIP, { query: "?lang=english" }), env);
    await transcribe(post(CLIP, { query: "" }), env);
    for (const [, input] of ai.mock.calls) expect(input).not.toHaveProperty("language");
  });

  it("refuses requests with no Origin header, such as plain curl", async () => {
    const { env, ai } = setup();
    expect((await transcribe(post(CLIP, { origin: null }), env)).status).toBe(403);
    expect(ai).not.toHaveBeenCalled();
  });

  it("refuses audio posted from another site's page", async () => {
    const { env, ai } = setup();
    const res = await transcribe(post(CLIP, { origin: "https://elsewhere.example" }), env);
    expect(res.status).toBe(403);
    expect(ai).not.toHaveBeenCalled();
  });

  it("refuses an opaque origin (the string \"null\") instead of crashing", async () => {
    const { env, ai } = setup();
    const res = await transcribe(post(CLIP, { origin: "null" }), env);
    expect(res.status).toBe(403);
    expect(ai).not.toHaveBeenCalled();
  });

  it("only accepts POST", async () => {
    const { env } = setup();
    const res = await transcribe(new Request(`${APP}/api/transcribe`), env);
    expect(res.status).toBe(405);
  });

  it("rejects an empty clip", async () => {
    const { env, ai } = setup();
    const res = await transcribe(post(new Uint8Array(0)), env);
    expect(res.status).toBe(400);
    expect(ai).not.toHaveBeenCalled();
  });

  it("rejects an oversized clip, by its declared or its real size", async () => {
    const { env, ai } = setup();
    const declared = post(CLIP, { headers: { "content-length": String(LIMITS.maxAudioBytes + 1) } });
    expect((await transcribe(declared, env)).status).toBe(413);
    const real = post(new Uint8Array(LIMITS.maxAudioBytes + 1));
    expect((await transcribe(real, env)).status).toBe(413);

    // With no declared size, reading stops at the cap instead of taking it all in.
    let sent = 0;
    const endless = new ReadableStream({
      pull(c) {
        sent += 100_000;
        c.enqueue(new Uint8Array(100_000));
      }
    });
    const init = { method: "POST", headers: { origin: APP }, body: endless, duplex: "half" };
    expect((await transcribe(new Request(`${APP}/api/transcribe`, init), env)).status).toBe(413);
    expect(sent).toBeLessThan(LIMITS.maxAudioBytes + 400_000);
    expect(ai).not.toHaveBeenCalled();
  });

  it("limits each visitor, and shares that limit with chat", async () => {
    const { env, ai } = setup();
    for (let i = 0; i < LIMITS.aiCallsPerMinute; i++) {
      expect((await transcribe(post(), env)).status).toBe(200);
    }
    const res = await transcribe(post(), env);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await res.json()) as { error: string }).error).toContain(`${LIMITS.aiCallsPerMinute} model calls a minute`);
    expect(ai).toHaveBeenCalledTimes(LIMITS.aiCallsPerMinute);

    // Chat checks the same "ai" key for this IP, so it is limited too...
    expect((await allow(env, "ai", "ip:203.0.113.7")).ok).toBe(false);
    // ...while other visitors are not.
    expect((await transcribe(post(CLIP, { ip: "203.0.113.8" }), env)).status).toBe(200);
  });

  it("answers 502 with a plain message when Whisper fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = setup(async () => {
      throw new Error("AiError: 3010: Invalid or incomplete input");
    });
    const res = await transcribe(post(), env);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/type your question/);
  });

  it("says when voice is back if the account's daily quota is used up", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = setup(async () => {
      throw new Error("AiError: you have used up your daily free allocation of 10,000 neurons, please upgrade");
    });
    const res = await transcribe(post(), env);
    expect(res.status).toBe(429);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain("back at 00:00 UTC");
    expect(error).not.toMatch(/neurons|upgrade/);
  });

  it("returns empty text when Whisper heard no words", async () => {
    const { env } = setup(async () => ({}));
    expect(await (await transcribe(post(), env)).json()).toEqual({ text: "" });
  });
});

describe("toBase64", () => {
  it("encodes clips longer than one 32 KB slice", () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 31) % 256);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });
});
