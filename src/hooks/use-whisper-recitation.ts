"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { tokenizeTranscript } from "@/lib/tasmee";

const emptySubscribe = () => () => {};

const SPEECH_RMS_THRESHOLD = 0.012;
const DIP_RMS_THRESHOLD = 0.022;
const SILENCE_FLUSH_MS = 450;
const SOFT_SEGMENT_MS = 1800;
const MAX_SEGMENT_MS = 2800;
const MIN_BLOB_BYTES = 500;
const VOICE_BITRATE_BPS = 24_000;

function supportsMediaRecorder(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof MediaRecorder !== "undefined"
  );
}

function pickMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return "";
}

interface UseWhisperRecitationOptions {
  onFinalTokens: (tokens: string[], raw: string) => void;
}

/**
 * Universal voice recitation hook using standard MediaRecorder + Web Audio
 * Voice Activity Detection (VAD) + POST /api/tasmee/transcribe (Groq/OpenAI
 * Whisper). Works in every browser (Brave, Firefox, Safari, Chrome, Edge,
 * mobile) without depending on Google's Web Speech API.
 */
export function useWhisperRecitation({ onFinalTokens }: UseWhisperRecitationOptions) {
  const isSupported = useSyncExternalStore(emptySubscribe, supportsMediaRecorder, () => false);

  const [isListening, setIsListening] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onFinalRef = useRef(onFinalTokens);
  useEffect(() => {
    onFinalRef.current = onFinalTokens;
  }, [onFinalTokens]);

  const activeRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingUploadsRef = useRef(0);

  const uploadClip = useCallback(async (blob: Blob) => {
    if (blob.size < MIN_BLOB_BYTES) return;
    pendingUploadsRef.current += 1;
    setIsTranscribing(true);
    try {
      const form = new FormData();
      form.append("audio", blob, "recitation.webm");
      const res = await fetch("/api/tasmee/transcribe", {
        method: "POST",
        body: form,
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? `Transcription failed (${res.status})`);
        return;
      }
      const data = (await res.json()) as { text?: string };
      const raw = (data.text ?? "").trim();
      if (!raw) return;
      const tokens = tokenizeTranscript(raw);
      if (tokens.length > 0) {
        onFinalRef.current(tokens, raw);
      }
    } catch {
      setError("Could not reach transcription service — check your connection.");
    } finally {
      pendingUploadsRef.current = Math.max(0, pendingUploadsRef.current - 1);
      if (pendingUploadsRef.current === 0) {
        setIsTranscribing(false);
      }
    }
  }, []);

  const stop = useCallback(() => {
    activeRef.current = false;
    setIsListening(false);
    setIsSpeaking(false);
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        // Already stopped
      }
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
    }
    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (ctx) {
      void ctx.close().catch(() => {});
    }
  }, []);

  const start = useCallback(async () => {
    if (!supportsMediaRecorder()) {
      setError("Microphone recording is not supported in this browser.");
      return;
    }
    stop();
    setError(null);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError("Microphone access was denied. Allow mic permissions in your browser and try again.");
      return;
    }

    activeRef.current = true;
    streamRef.current = stream;
    setIsListening(true);

    const mimeType = pickMimeType();
    let segmentStartedAt = Date.now();
    let lastVoiceAt = 0;
    let heardSpeech = false;

    // Set up Web Audio analyser for silence-based phrase splitting
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    let analyser: AnalyserNode | null = null;
    let samples: Float32Array<ArrayBuffer> | null = null;
    if (AudioCtx) {
      try {
        const ctx = new AudioCtx();
        audioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        samples = new Float32Array(analyser.fftSize);
      } catch {
        analyser = null;
      }
    }

    const startSegment = () => {
      if (!activeRef.current || !streamRef.current) return;
      const chunks: Blob[] = [];
      let rec: MediaRecorder;
      try {
        rec = mimeType
          ? new MediaRecorder(streamRef.current, {
              mimeType,
              audioBitsPerSecond: VOICE_BITRATE_BPS,
            })
          : new MediaRecorder(streamRef.current, { audioBitsPerSecond: VOICE_BITRATE_BPS });
      } catch {
        rec = new MediaRecorder(streamRef.current);
      }
      recorderRef.current = rec;
      segmentStartedAt = Date.now();
      heardSpeech = false;
      lastVoiceAt = 0;

      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      rec.onstop = () => {
        const shouldUpload = heardSpeech && chunks.length > 0;
        const blob = shouldUpload
          ? new Blob(chunks, { type: rec.mimeType || mimeType || "audio/webm" })
          : null;
        if (activeRef.current) {
          startSegment();
        }
        if (blob) {
          void uploadClip(blob);
        }
      };

      rec.start();
    };

    startSegment();

    let lastSpeakingState = false;
    let lastDipAt = 0;

    const tick = () => {
      if (!activeRef.current) return;
      const now = Date.now();
      let rms = 0;

      if (analyser && samples) {
        analyser.getFloatTimeDomainData(samples);
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) {
          sumSq += samples[i] * samples[i];
        }
        rms = Math.sqrt(sumSq / samples.length);
        const speakingNow = rms >= SPEECH_RMS_THRESHOLD;
        if (speakingNow) {
          heardSpeech = true;
          lastVoiceAt = now;
        }
        if (rms < DIP_RMS_THRESHOLD) {
          if (lastDipAt === 0) lastDipAt = now;
        } else {
          lastDipAt = 0;
        }
        if (speakingNow !== lastSpeakingState) {
          lastSpeakingState = speakingNow;
          setIsSpeaking(speakingNow);
        }
      } else {
        // Without analyser, flush on fixed intervals assuming speech
        heardSpeech = true;
      }

      const elapsed = now - segmentStartedAt;
      const silentFor = lastVoiceAt > 0 ? now - lastVoiceAt : 0;
      const briefDip = lastDipAt > 0 && now - lastDipAt >= 140;
      const shouldFlush =
        (heardSpeech && lastVoiceAt > 0 && silentFor >= SILENCE_FLUSH_MS) ||
        (heardSpeech && elapsed >= SOFT_SEGMENT_MS && briefDip) ||
        (heardSpeech && elapsed >= MAX_SEGMENT_MS);

      if (shouldFlush && recorderRef.current && recorderRef.current.state === "recording") {
        recorderRef.current.stop();
      } else if (!heardSpeech && elapsed >= MAX_SEGMENT_MS && recorderRef.current?.state === "recording") {
        // Reset silent segment so buffer never grows unbounded
        recorderRef.current.stop();
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [stop, uploadClip]);

  useEffect(() => {
    return () => {
      stop();
    };
  }, [stop]);

  return {
    isSupported,
    isListening,
    isTranscribing,
    isSpeaking,
    error,
    start,
    stop,
  };
}
