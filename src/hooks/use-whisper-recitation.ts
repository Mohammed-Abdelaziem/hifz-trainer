"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { tokenizeTranscript } from "@/lib/tasmee";

const emptySubscribe = () => () => {};

const SPEECH_RMS_THRESHOLD = 0.011;
const DIP_RMS_THRESHOLD = 0.018;
const MIN_SPEECH_BEFORE_SILENCE_MS = 1400;
const SILENCE_FLUSH_MS = 650;
const SOFT_SEGMENT_MS = 3500;
const MAX_SEGMENT_MS = 8000;
const DIP_MIN_MS = 200;
const MIN_BLOB_BYTES = 1200;
const VOICE_BITRATE_BPS = 32_000;
const RATE_LIMIT_RETRY_MS = 3000;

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
  /** Returns recently matched Quranic words (never upcoming words) as Whisper context. */
  getContext?: () => string;
}

/**
 * Low-latency, universal voice recitation hook using standard MediaRecorder +
 * Web Audio VAD + POST /api/tasmee/transcribe (Groq/OpenAI Whisper).
 *
 * Key optimizations:
 *  - Zero-gap handoff: starts the next MediaRecorder BEFORE stopping the old
 *    one so no syllables are dropped between chunks.
 *  - 16 kbps Opus (~4 KB per 2s clip) for minimal upload latency.
 *  - Sequence-numbered commit queue so parallel uploads always apply tokens in
 *    exact spoken order (never causing out-of-order false mistakes).
 *  - Manual `flushNow()` for instant check on Spacebar / button tap.
 */
export function useWhisperRecitation({
  onFinalTokens,
  getContext,
}: UseWhisperRecitationOptions) {
  const isSupported = useSyncExternalStore(emptySubscribe, supportsMediaRecorder, () => false);

  const [isListening, setIsListening] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onFinalRef = useRef(onFinalTokens);
  const getContextRef = useRef(getContext);
  useEffect(() => {
    onFinalRef.current = onFinalTokens;
    getContextRef.current = getContext;
  }, [onFinalTokens, getContext]);

  const activeRef = useRef(false);
  const sessionIdRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingUploadsRef = useRef(0);
  const rotateSegmentRef = useRef<(() => void) | null>(null);

  // Ordered commit queue for concurrent chunk uploads
  const nextSeqRef = useRef(0);
  const nextCommitSeqRef = useRef(0);
  const resolvedQueueRef = useRef(new Map<number, { tokens: string[]; raw: string } | null>());

  const drainOrderedQueue = useCallback(() => {
    while (resolvedQueueRef.current.has(nextCommitSeqRef.current)) {
      const seq = nextCommitSeqRef.current;
      const entry = resolvedQueueRef.current.get(seq);
      resolvedQueueRef.current.delete(seq);
      nextCommitSeqRef.current += 1;
      if (entry && entry.tokens.length > 0) {
        onFinalRef.current(entry.tokens, entry.raw);
      }
    }
  }, []);

  const uploadClip = useCallback(
    async (blob: Blob, seq: number, sessionId: number) => {
      if (blob.size < MIN_BLOB_BYTES) {
        resolvedQueueRef.current.set(seq, null);
        drainOrderedQueue();
        return;
      }
      pendingUploadsRef.current += 1;
      setIsTranscribing(true);
      try {
        const postClip = () => {
          const form = new FormData();
          form.append("audio", blob, "recitation.webm");
          const ctx = getContextRef.current?.().trim();
          if (ctx) form.append("context", ctx);
          return fetch("/api/tasmee/transcribe", {
            method: "POST",
            body: form,
          });
        };

        let res = await postClip();
        if (sessionId !== sessionIdRef.current) return;

        // If rate-limited (429), back off briefly and retry once automatically
        // instead of dropping the recited phrase.
        if (res.status === 429) {
          await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_RETRY_MS));
          if (sessionId !== sessionIdRef.current) return;
          res = await postClip();
          if (sessionId !== sessionIdRef.current) return;
        }

        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          setError(body?.error ?? `Transcription failed (${res.status})`);
          resolvedQueueRef.current.set(seq, null);
          drainOrderedQueue();
          return;
        }
        const data = (await res.json()) as { text?: string };
        if (sessionId !== sessionIdRef.current) return;
        setError(null);
        const raw = (data.text ?? "").trim();
        const tokens = raw ? tokenizeTranscript(raw) : [];
        resolvedQueueRef.current.set(seq, tokens.length > 0 ? { tokens, raw } : null);
        drainOrderedQueue();
      } catch {
        if (sessionId === sessionIdRef.current) {
          setError("Could not reach transcription service - check your connection.");
          resolvedQueueRef.current.set(seq, null);
          drainOrderedQueue();
        }
      } finally {
        pendingUploadsRef.current = Math.max(0, pendingUploadsRef.current - 1);
        if (pendingUploadsRef.current === 0) {
          setIsTranscribing(false);
        }
      }
    },
    [drainOrderedQueue]
  );

  const stop = useCallback(() => {
    activeRef.current = false;
    sessionIdRef.current += 1;
    rotateSegmentRef.current = null;
    resolvedQueueRef.current.clear();
    nextSeqRef.current = 0;
    nextCommitSeqRef.current = 0;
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

  const flushNow = useCallback(() => {
    rotateSegmentRef.current?.();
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

    const sessionId = sessionIdRef.current;
    activeRef.current = true;
    streamRef.current = stream;
    setIsListening(true);

    const mimeType = pickMimeType();
    let segmentStartedAt = Date.now();
    let lastVoiceAt = 0;
    let heardSpeech = false;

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

    const createRecorder = (): MediaRecorder | null => {
      if (!activeRef.current || !streamRef.current) return null;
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

      // Captured per-recorder so the handoff knows whether THIS segment had speech
      let segmentHadSpeech = false;
      const markSpeech = () => {
        segmentHadSpeech = true;
      };
      (rec as MediaRecorder & { _markSpeech?: () => void })._markSpeech = markSpeech;

      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      rec.onstop = () => {
        if (sessionId !== sessionIdRef.current) return;
        if (segmentHadSpeech && chunks.length > 0) {
          const blob = new Blob(chunks, { type: rec.mimeType || mimeType || "audio/webm" });
          const seq = nextSeqRef.current++;
          void uploadClip(blob, seq, sessionId);
        }
      };

      return rec;
    };

    /**
     * Zero-gap rotation: starts the replacement MediaRecorder BEFORE stopping
     * the outgoing one so zero audio is lost across segment boundaries.
     */
    const rotateSegment = () => {
      if (!activeRef.current) return;
      const outgoing = recorderRef.current;
      const incoming = createRecorder();
      if (incoming) {
        recorderRef.current = incoming;
        segmentStartedAt = Date.now();
        heardSpeech = false;
        lastVoiceAt = 0;
        incoming.start();
      }
      if (outgoing && outgoing.state === "recording") {
        try {
          outgoing.stop();
        } catch {
          // Already stopped
        }
      }
    };

    rotateSegmentRef.current = rotateSegment;

    const first = createRecorder();
    if (first) {
      recorderRef.current = first;
      segmentStartedAt = Date.now();
      first.start();
    }

    let lastSpeakingState = false;
    let lastDipAt = 0;

    const tick = () => {
      if (!activeRef.current) return;
      const now = Date.now();

      if (analyser && samples) {
        analyser.getFloatTimeDomainData(samples);
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) {
          sumSq += samples[i] * samples[i];
        }
        const rms = Math.sqrt(sumSq / samples.length);
        const speakingNow = rms >= SPEECH_RMS_THRESHOLD;
        if (speakingNow) {
          heardSpeech = true;
          lastVoiceAt = now;
          (recorderRef.current as (MediaRecorder & { _markSpeech?: () => void }) | null)?._markSpeech?.();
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
        heardSpeech = true;
        (recorderRef.current as (MediaRecorder & { _markSpeech?: () => void }) | null)?._markSpeech?.();
      }

      const elapsed = now - segmentStartedAt;
      const silentFor = lastVoiceAt > 0 ? now - lastVoiceAt : 0;
      const briefDip = lastDipAt > 0 && now - lastDipAt >= DIP_MIN_MS;
      const shouldFlush =
        (heardSpeech &&
          lastVoiceAt > 0 &&
          silentFor >= SILENCE_FLUSH_MS &&
          elapsed >= MIN_SPEECH_BEFORE_SILENCE_MS) ||
        (heardSpeech && lastVoiceAt > 0 && silentFor >= 1100) ||
        (heardSpeech && elapsed >= SOFT_SEGMENT_MS && briefDip) ||
        (heardSpeech && elapsed >= MAX_SEGMENT_MS);

      if (shouldFlush || (!heardSpeech && elapsed >= MAX_SEGMENT_MS)) {
        rotateSegment();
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
    flushNow,
  };
}
