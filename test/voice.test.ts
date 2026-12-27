import { describe, expect, it } from "vitest";
import {
  appendTranscript,
  MAX_MS,
  micError,
  NO_SPEECH_MS,
  pickMimeType,
  rms,
  SILENCE_MS,
  SPEECH_RMS,
  stopReason
} from "../src/client/components/voice";

describe("stopReason", () => {
  const listening = (now: number, lastSpeechAt: number | null) => ({
    now,
    startedAt: 0,
    heardSpeech: lastSpeechAt !== null,
    lastSpeechAt: lastSpeechAt ?? 0
  });

  it("keeps listening while someone is talking", () => {
    expect(stopReason(listening(500, null))).toBeNull();
    expect(stopReason(listening(12_000, 11_900))).toBeNull();
  });
  it("stops after a pause once speech was heard", () => {
    expect(stopReason(listening(3_000 + SILENCE_MS, 3_000))).toBeNull();
    expect(stopReason(listening(3_001 + SILENCE_MS, 3_000))).toBe("pause");
  });
  it("gives up when nobody speaks", () => {
    expect(stopReason(listening(NO_SPEECH_MS, null))).toBeNull();
    expect(stopReason(listening(NO_SPEECH_MS + 1, null))).toBe("no-speech");
  });
  it("caps a recording even if the speaker never pauses", () => {
    expect(stopReason(listening(MAX_MS + 1, MAX_MS))).toBe("max-length");
  });
});

describe("rms", () => {
  it("measures loudness", () => {
    expect(rms(new Float32Array(2048))).toBe(0);
    expect(rms([])).toBe(0);
    expect(rms([0.5, -0.5, 0.5, -0.5])).toBeCloseTo(0.5);
    const sine = Float32Array.from({ length: 4800 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48_000));
    expect(rms(sine)).toBeCloseTo(Math.SQRT1_2, 2);
  });
  it("treats room noise as silence and quiet speech as speech", () => {
    const noise = Float32Array.from({ length: 2048 }, (_, i) => (i % 2 ? 0.005 : -0.005));
    const quietSpeech = Float32Array.from({ length: 2048 }, (_, i) => 0.05 * Math.sin(i / 10));
    expect(rms(noise)).toBeLessThan(SPEECH_RMS);
    expect(rms(quietSpeech)).toBeGreaterThan(SPEECH_RMS);
  });
});

describe("pickMimeType", () => {
  it("prefers webm/opus, and falls back to mp4 for Safari", () => {
    expect(pickMimeType(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickMimeType((t) => t === "audio/mp4")).toBe("audio/mp4");
    expect(pickMimeType(() => false)).toBeUndefined();
  });
});

describe("micError", () => {
  const dom = (name: string, message = "") => new DOMException(message, name);

  it("points to macOS privacy settings when the OS blocks the browser", () => {
    const msg = micError(dom("NotAllowedError", "Permission denied by system"));
    expect(msg).toContain("System Settings › Privacy & Security › Microphone");
    expect(msg).toContain("quit and reopen");
  });
  it("points to the address bar when the site is blocked", () => {
    expect(micError(dom("NotAllowedError", "Permission denied"))).toContain("address bar");
    expect(micError(dom("SecurityError"))).toContain("address bar");
  });
  it("explains a missing or busy microphone", () => {
    expect(micError(dom("NotFoundError"))).toBe("No microphone was found.");
    expect(micError(dom("NotReadableError", "Could not start audio source"))).toContain("in use");
  });
  it("falls back to the browser's own message", () => {
    expect(micError(new Error("boom"))).toBe("Couldn't start the microphone: boom");
    expect(micError("weird")).toBe("Couldn't start the microphone.");
  });
});

describe("appendTranscript", () => {
  it("keeps what the user already typed", () => {
    expect(appendTranscript("", "is it up")).toBe("is it up");
    expect(appendTranscript("check example.com ", "is it up")).toBe("check example.com is it up");
  });
});
