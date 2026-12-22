// Voice input: record a short clip in the browser, then transcribe it with
// Whisper on Workers AI (POST /api/transcribe). Recording stops on its own
// after a pause in speech, or when the mic button is clicked again.
//
// This replaced the Web Speech API, which hands audio to the browser vendor's
// speech service. That service failed on some desktop setups and doesn't
// exist in Firefox. MediaRecorder works in every current browser.

import { useCallback, useEffect, useRef, useState } from "react";

export type VoiceState = "idle" | "recording" | "transcribing";

const MAX_MS = 30_000; // hard cap on a recording
const SILENCE_MS = 1_500; // stop this long after speech ends
const NO_SPEECH_MS = 8_000; // give up if nobody speaks
const SPEECH_RMS = 0.015; // loudness that counts as speech

const MIME_TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"];

function pickMimeType(): string | undefined {
  return MIME_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
}

function micError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access is blocked. Allow it from the icon in the address bar. On a Mac, also check System Settings › Privacy & Security › Microphone for your browser.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found.";
  if (name === "NotReadableError" || name === "AbortError") {
    return "The microphone is in use by another app, or the operating system blocked it.";
  }
  return `Couldn't start the microphone${err instanceof Error ? `: ${err.message}` : "."}`;
}

export function useVoice(onText: (text: string) => void) {
  const [state, setState] = useState<VoiceState>("idle");
  const [error, setError] = useState<string | null>(null);
  const cbRef = useRef(onText);
  cbRef.current = onText;
  const stopRef = useRef<(() => void) | null>(null);

  const supported =
    typeof window !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== "undefined";

  const stop = useCallback(() => stopRef.current?.(), []);

  const start = useCallback(async () => {
    if (stopRef.current) return;
    setError(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 }
      });
    } catch (err) {
      setError(micError(err));
      return;
    }

    const mimeType = pickMimeType();
    const recorder = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: 32_000
    });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);

    // Watch the input level to stop after a pause, like a phone assistant.
    const audioCtx = new AudioContext();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const startedAt = Date.now();
    let heardSpeech = false;
    let lastSpeechAt = 0;
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      const now = Date.now();
      if (Math.sqrt(sum / samples.length) > SPEECH_RMS) {
        heardSpeech = true;
        lastSpeechAt = now;
      }
      const done =
        now - startedAt > MAX_MS ||
        (heardSpeech && now - lastSpeechAt > SILENCE_MS) ||
        (!heardSpeech && now - startedAt > NO_SPEECH_MS);
      if (done) finish();
    }, 100);

    function finish() {
      if (recorder.state !== "inactive") recorder.stop();
    }

    recorder.onstop = async () => {
      window.clearInterval(timer);
      stream.getTracks().forEach((t) => t.stop());
      void audioCtx.close();
      stopRef.current = null;

      if (!heardSpeech) {
        setState("idle");
        setError("Didn't hear anything. Check that the right microphone is selected and try again.");
        return;
      }
      setState("transcribing");
      try {
        const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
        const lang = (navigator.language || "en").slice(0, 2).toLowerCase();
        const res = await fetch(`/api/transcribe?lang=${encodeURIComponent(lang)}`, {
          method: "POST",
          headers: { "content-type": blob.type },
          body: blob
        });
        const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
        if (!res.ok) throw new Error(data.error ?? `Transcription failed (HTTP ${res.status}).`);
        if (!data.text) throw new Error("Couldn't make out any words. Try again a little closer to the mic.");
        cbRef.current(data.text);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setState("idle");
      }
    };

    stopRef.current = finish;
    recorder.start(250);
    setState("recording");
  }, []);

  useEffect(() => () => stopRef.current?.(), []);

  return { supported, state, error, start, stop };
}
