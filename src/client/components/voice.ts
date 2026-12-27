// The parts of voice input that don't need a browser: when to stop
// recording, which audio format to ask for, and what to tell the user when
// the microphone won't start. useVoice.ts wires them to the real APIs.

export const MAX_MS = 30_000; // hard cap on a recording
export const SILENCE_MS = 1_500; // stop this long after speech ends
export const NO_SPEECH_MS = 8_000; // give up if nobody speaks
export const SPEECH_RMS = 0.015; // loudness that counts as speech

// Chrome and Firefox record webm/opus; Safari records mp4.
export const MIME_TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"];

export function pickMimeType(isSupported: (type: string) => boolean): string | undefined {
  return MIME_TYPES.find((t) => isSupported(t));
}

/** Root mean square of one frame of samples: its loudness, 0 to 1. */
export function rms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

export interface Listening {
  now: number;
  startedAt: number;
  heardSpeech: boolean;
  lastSpeechAt: number;
}

export type StopReason = "max-length" | "pause" | "no-speech";

/** Why recording should stop now, or null to keep listening. */
export function stopReason({ now, startedAt, heardSpeech, lastSpeechAt }: Listening): StopReason | null {
  if (now - startedAt > MAX_MS) return "max-length";
  if (heardSpeech && now - lastSpeechAt > SILENCE_MS) return "pause";
  if (!heardSpeech && now - startedAt > NO_SPEECH_MS) return "no-speech";
  return null;
}

export function micError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  const message = err instanceof Error ? err.message : "";
  if (name === "NotAllowedError" && /system/i.test(message)) {
    // Chrome says "Permission denied by system" when the OS blocks it.
    return "Your computer is blocking the browser from using the microphone. On a Mac, turn it on for your browser in System Settings › Privacy & Security › Microphone, then quit and reopen the browser.";
  }
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access is blocked. Allow it from the icon in the address bar. On a Mac, also check System Settings › Privacy & Security › Microphone for your browser.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found.";
  if (name === "NotReadableError" || name === "AbortError") {
    return "The microphone is in use by another app, or the operating system blocked it.";
  }
  return `Couldn't start the microphone${message ? `: ${message}` : "."}`;
}

/** Adds a transcript to what the user has already typed, instead of replacing it. */
export function appendTranscript(draft: string, transcript: string): string {
  return draft.trim() ? `${draft.trimEnd()} ${transcript}` : transcript;
}
