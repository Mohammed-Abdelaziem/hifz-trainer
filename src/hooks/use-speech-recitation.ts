"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { tokenizeTranscript } from "@/lib/tasmee";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

const emptySubscribe = () => () => {};

/** Plays a soft two-tone chime when the reciter says the wrong word. */
export function playCorrectionChime(): void {
  if (typeof window === "undefined") return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const playTone = (freq: number, start: number, dur: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.12, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + dur);
    };

    playTone(520, now, 0.12);
    playTone(390, now + 0.11, 0.16);
    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 400);
  } catch {
    // Ignore audio context restrictions
  }
}

interface UseSpeechRecitationOptions {
  lang?: string;
  onFinalTokens: (tokens: string[], raw: string) => void;
  onInterimTokens: (tokens: string[], raw: string) => void;
  onNetworkBlocked?: () => void;
}

const MAX_NETWORK_RETRIES = 2;

export function useSpeechRecitation({
  lang = "ar-SA",
  onFinalTokens,
  onInterimTokens,
  onNetworkBlocked,
}: UseSpeechRecitationOptions) {
  const isSupported = useSyncExternalStore(
    emptySubscribe,
    () => Boolean(getSpeechRecognitionCtor()),
    () => false
  );

  const [isListening, setIsListening] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const wantListeningRef = useRef(false);
  const networkRetriesRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onFinalRef = useRef(onFinalTokens);
  const onInterimRef = useRef(onInterimTokens);
  const onNetworkBlockedRef = useRef(onNetworkBlocked);

  useEffect(() => {
    onFinalRef.current = onFinalTokens;
    onInterimRef.current = onInterimTokens;
    onNetworkBlockedRef.current = onNetworkBlocked;
  }, [onFinalTokens, onInterimTokens, onNetworkBlocked]);

  const stop = useCallback(() => {
    wantListeningRef.current = false;
    networkRetriesRef.current = 0;
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setIsListening(false);
    setInterimText("");
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.stop();
      } catch {
        // Already stopped
      }
    }
  }, []);

  const start = useCallback(() => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setError("Browser Speech API is not supported here. Use AI Whisper mode or Chrome/Edge.");
      return;
    }

    stop();
    setError(null);
    wantListeningRef.current = true;
    networkRetriesRef.current = 0;

    const rec = new Ctor();
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = (event) => {
      networkRetriesRef.current = 0;
      let interimRaw = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const transcript = result[0]?.transcript ?? "";
        if (!transcript) continue;
        if (result.isFinal) {
          const tokens = tokenizeTranscript(transcript);
          if (tokens.length > 0) {
            onFinalRef.current(tokens, transcript.trim());
          }
        } else {
          interimRaw += ` ${transcript}`;
        }
      }
      const trimmedInterim = interimRaw.trim();
      setInterimText(trimmedInterim);
      if (trimmedInterim) {
        const tokens = tokenizeTranscript(trimmedInterim);
        if (tokens.length > 0) {
          onInterimRef.current(tokens, trimmedInterim);
        }
      }
    };

    rec.onerror = (event) => {
      if (event.error === "no-speech" || event.error === "aborted") {
        return;
      }
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        setError("Microphone access was denied. Allow mic permissions in your browser and try again.");
        wantListeningRef.current = false;
        setIsListening(false);
        return;
      }
      if (event.error === "network") {
        // Retry transient Chrome/Edge network hiccups before failing over
        if (networkRetriesRef.current < MAX_NETWORK_RETRIES && wantListeningRef.current) {
          networkRetriesRef.current += 1;
          return;
        }
        wantListeningRef.current = false;
        setIsListening(false);
        if (onNetworkBlockedRef.current) {
          onNetworkBlockedRef.current();
          return;
        }
        setError(
          "Your browser blocked Google's Speech API (common in Brave, Opera, or with privacy shields/VPN). Switch to AI Whisper mode or use Chrome/Edge."
        );
        return;
      }
      setError(`Voice recognition error: ${event.error}`);
    };

    rec.onend = () => {
      if (!wantListeningRef.current) {
        setIsListening(false);
        return;
      }
      // Browser stopped after a pause or transient network hiccup — resume
      const delay = networkRetriesRef.current > 0 ? 600 : 0;
      retryTimerRef.current = setTimeout(() => {
        if (!wantListeningRef.current) return;
        try {
          rec.start();
        } catch {
          wantListeningRef.current = false;
          setIsListening(false);
        }
      }, delay);
    };

    recognitionRef.current = rec;
    try {
      rec.start();
      setIsListening(true);
    } catch {
      wantListeningRef.current = false;
      setIsListening(false);
      setError("Could not start microphone — please try again.");
    }
  }, [lang, stop]);

  useEffect(() => {
    return () => {
      wantListeningRef.current = false;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          rec.abort();
        } catch {
          // Ignore cleanup errors
        }
      }
    };
  }, []);

  return {
    isSupported,
    isListening,
    interimText,
    error,
    start,
    stop,
  };
}
