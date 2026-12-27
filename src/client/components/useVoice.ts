// Voice input: record a short clip in the browser, then transcribe it with
// Whisper on Workers AI (POST /api/transcribe). Recording stops on its own
// after a pause in speech, or when the mic button is clicked again.
//
// This replaced the Web Speech API, which hands audio to the browser vendor's
// speech service. That service failed on some desktop setups and doesn't
// exist in Firefox. MediaRecorder works in every current browser.

import { useCallback, useEffect, useRef, useState } from "react";
import { micError, pickMimeType, rms, SPEECH_RMS, stopReason } from "./voice";

export type VoiceState = "idle" | "recording" | "transcribing";

export function useVoice(onText: (text: string) => void) {
  const [state, setState] = useState<VoiceState>("idle");
  const [error, setError] = useState<string | null>(null);
  const cbRef = useRef(onText);
  cbRef.current = onText;
  const stopRef = useRef<(() => void) | null>(null);
  // Set before the permission prompt, so a second click can't start a second recorder.
  const startingRef = useRef(false);
  const unmounted = useRef(false);

  const supported =
    typeof window !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== "undefined";

  const stop = useCallback(() => stopRef.current?.(), []);

  const start = useCallback(async () => {
    if (stopRef.current || startingRef.current) return;
    startingRef.current = true;
    setError(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 }
      });
    } catch (err) {
      setError(micError(err));
      return;
    } finally {
      startingRef.current = false;
    }
    // The session was closed while the prompt was open. Release the microphone.
    if (unmounted.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    const mimeType = pickMimeType((t) => MediaRecorder.isTypeSupported(t));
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
      const now = Date.now();
      if (rms(samples) > SPEECH_RMS) {
        heardSpeech = true;
        lastSpeechAt = now;
      }
      if (stopReason({ now, startedAt, heardSpeech, lastSpeechAt })) finish();
    }, 100);

    function finish() {
      if (recorder.state !== "inactive") recorder.stop();
    }

    recorder.onstop = async () => {
      window.clearInterval(timer);
      stream.getTracks().forEach((t) => t.stop());
      void audioCtx.close();
      stopRef.current = null;
      if (unmounted.current) return; // nowhere to send it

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
        if (!unmounted.current) cbRef.current(data.text);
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

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      stopRef.current?.();
    };
  }, []);

  return { supported, state, error, start, stop };
}
