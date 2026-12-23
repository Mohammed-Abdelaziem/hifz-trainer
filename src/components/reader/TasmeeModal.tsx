"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  HelpCircle,
  Loader2,
  Mic,
  MicOff,
  RotateCcw,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type { Ayah } from "@/types/quran";
import {
  applySpokenTokens,
  buildTasmeeWords,
  createTasmeeState,
  dismissMissedWord,
  gradeTasmeeSession,
  revealHintWord,
  type TasmeeState,
} from "@/lib/tasmee";
import { firstPrompt } from "@/lib/recall";
import { playCorrectionChime, useSpeechRecitation } from "@/hooks/use-speech-recitation";
import { useWhisperRecitation } from "@/hooks/use-whisper-recitation";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

interface TasmeeModalProps {
  ayahs: Ayah[];
  surahName: string;
  focusVerseKey: string;
  isGuest?: boolean;
  onClose: () => void;
  onResult: (message: string) => void;
  onProgressChange?: () => void;
}

const HESITATION_MS = 4500;

/**
 * Voice-checked recitation mode (Tasmee'): hides the chosen ayahs, listens to
 * the user recite aloud via Web Speech API (ar-SA), reveals matched words live,
 * stops with a correction when a word is wrong or skipped, prompts on silence,
 * and auto-grades each ayah into the SRS ledger.
 */
export function TasmeeModal({
  ayahs,
  surahName,
  focusVerseKey,
  isGuest,
  onClose,
  onResult,
  onProgressChange,
}: TasmeeModalProps) {
  const focusAyah = ayahs.find((a) => a.verse_key === focusVerseKey) ?? ayahs[0];
  const minAyah = ayahs[0]?.ayah_number ?? 1;
  const maxAyah = ayahs[ayahs.length - 1]?.ayah_number ?? 1;
  const initialFrom = focusAyah?.ayah_number ?? minAyah;
  const initialTo = Math.min(maxAyah, initialFrom + 2);

  const [fromAyah, setFromAyah] = useState(initialFrom);
  const [toAyah, setToAyah] = useState(initialTo);
  const [chimeEnabled, setChimeEnabled] = useState(true);
  const [autoPrompt, setAutoPrompt] = useState(true);
  const [checkMode, setCheckMode] = useState<"flow" | "strict">("flow");
  const [hesitationPrompt, setHesitationPrompt] = useState(false);
  const [lastHeard, setLastHeard] = useState("");
  const [saving, setSaving] = useState(false);
  const [whisperConfigured, setWhisperConfigured] = useState(false);
  const [whisperProvider, setWhisperProvider] = useState<string | null>(null);
  const [enginePref, setEnginePref] = useState<"auto" | "whisper" | "browser">("auto");
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/tasmee/transcribe")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { configured?: boolean; provider?: string | null } | null) => {
        if (!cancelled && data?.configured) {
          setWhisperConfigured(true);
          setWhisperProvider(data.provider ?? null);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const canUseWhisper = whisperConfigured && !isGuest;
  const activeEngine: "whisper" | "browser" =
    enginePref === "whisper" && canUseWhisper
      ? "whisper"
      : enginePref === "browser"
        ? "browser"
        : canUseWhisper
          ? "whisper"
          : "browser";

  const selectedAyahs = useMemo(
    () => ayahs.filter((a) => a.ayah_number >= fromAyah && a.ayah_number <= toAyah),
    [ayahs, fromAyah, toAyah]
  );

  const words = useMemo(() => buildTasmeeWords(selectedAyahs), [selectedAyahs]);
  const [state, setState] = useState<TasmeeState>(() => createTasmeeState(words.length));
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const chimeRef = useRef(chimeEnabled);
  const checkModeRef = useRef(checkMode);
  useEffect(() => {
    chimeRef.current = chimeEnabled;
    checkModeRef.current = checkMode;
  }, [chimeEnabled, checkMode]);

  const isComplete = words.length > 0 && state.cursor >= words.length;
  const currentWord = state.cursor < words.length ? words[state.cursor] : null;
  const currentAyah = currentWord
    ? selectedAyahs.find((a) => a.verse_key === currentWord.verseKey) ?? null
    : null;

  const stopMicRef = useRef<() => void>(() => {});

  const handleFinalTokens = useCallback(
    (tokens: string[], raw: string) => {
      setLastHeard(raw);
      setHesitationPrompt(false);
      setState((prev) => {
        const next = applySpokenTokens(words, prev, tokens, {
          allowStop: true,
          mode: checkModeRef.current,
        });
        if (next.lastMismatch && next.lastMismatch !== prev.lastMismatch && chimeRef.current) {
          playCorrectionChime();
        }
        if (words.length > 0 && next.cursor >= words.length) {
          queueMicrotask(() => stopMicRef.current());
        }
        return next;
      });
    },
    [words]
  );

  const handleInterimTokens = useCallback(
    (tokens: string[], raw: string) => {
      setLastHeard(raw);
      setHesitationPrompt(false);
      setState((prev) => {
        const next = applySpokenTokens(words, prev, tokens, { allowStop: false });
        if (words.length > 0 && next.cursor >= words.length) {
          queueMicrotask(() => stopMicRef.current());
        }
        return next;
      });
    },
    [words]
  );

  const startWhisperRef = useRef<() => void>(() => {});
  const canUseWhisperRef = useRef(canUseWhisper);
  useEffect(() => {
    canUseWhisperRef.current = canUseWhisper;
  }, [canUseWhisper]);

  const handleBrowserNetworkBlocked = useCallback(() => {
    if (canUseWhisperRef.current) {
      setEnginePref("whisper");
      setFallbackNotice("Browser speech was blocked - switched automatically to AI Whisper.");
      queueMicrotask(() => startWhisperRef.current());
    } else {
      setFallbackNotice(
        "Your browser blocked Google's built-in Speech API (common in Brave, Opera, or with privacy shields/VPN). Use Chrome/Edge, or add a free GROQ_API_KEY in Vercel for universal AI Whisper mode."
      );
    }
  }, []);

  const browserSpeech = useSpeechRecitation({
    lang: "ar-SA",
    onFinalTokens: handleFinalTokens,
    onInterimTokens: handleInterimTokens,
    onNetworkBlocked: handleBrowserNetworkBlocked,
  });

  const cursorRef = useRef(state.cursor);
  useEffect(() => {
    cursorRef.current = state.cursor;
  }, [state.cursor]);

  const getWhisperContext = useCallback(() => {
    const end = cursorRef.current;
    if (end <= 0) return "";
    const start = Math.max(0, end - 10);
    return words
      .slice(start, end)
      .map((w) => w.text)
      .join(" ");
  }, [words]);

  const whisperSpeech = useWhisperRecitation({
    onFinalTokens: handleFinalTokens,
    getContext: getWhisperContext,
  });

  const { stop: stopBrowser, start: startBrowser } = browserSpeech;
  const { stop: stopWhisper, start: startWhisper, flushNow: flushWhisper } = whisperSpeech;

  useEffect(() => {
    startWhisperRef.current = () => {
      void startWhisper();
    };
  }, [startWhisper]);

  const isSupported =
    activeEngine === "whisper" ? whisperSpeech.isSupported : browserSpeech.isSupported;
  const isListening = browserSpeech.isListening || whisperSpeech.isListening;
  const isTranscribing = activeEngine === "whisper" && whisperSpeech.isTranscribing;
  const isSpeaking = activeEngine === "whisper" && whisperSpeech.isSpeaking;
  const interimText = activeEngine === "browser" ? browserSpeech.interimText : "";
  const speechError =
    activeEngine === "whisper" ? whisperSpeech.error : browserSpeech.error;

  const stopMic = useCallback(() => {
    stopBrowser();
    stopWhisper();
  }, [stopBrowser, stopWhisper]);

  const startMic = useCallback(() => {
    setFallbackNotice(null);
    if (activeEngine === "whisper") {
      stopBrowser();
      void startWhisper();
    } else {
      stopWhisper();
      startBrowser();
    }
  }, [activeEngine, stopBrowser, startBrowser, stopWhisper, startWhisper]);

  useEffect(() => {
    stopMicRef.current = stopMic;
  }, [stopMic]);

  // Stop audio preview if modal unmounts
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  // Teacher hesitation prompt: if listening and silent/stalled for HESITATION_MS, show a nudge
  useEffect(() => {
    if (
      !isListening ||
      !autoPrompt ||
      isComplete ||
      state.lastMismatch ||
      isSpeaking ||
      isTranscribing ||
      speechError ||
      fallbackNotice
    ) {
      return;
    }
    const timer = setTimeout(() => {
      setHesitationPrompt(true);
    }, HESITATION_MS);
    return () => clearTimeout(timer);
  }, [
    isListening,
    autoPrompt,
    isComplete,
    state.cursor,
    state.lastMismatch,
    isSpeaking,
    isTranscribing,
    speechError,
    fallbackNotice,
  ]);

  // Close on Escape; Spacebar flushes the active Whisper chunk immediately
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        stopMic();
        onClose();
        return;
      }
      if (
        e.code === "Space" &&
        activeEngine === "whisper" &&
        isListening &&
        !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
      ) {
        e.preventDefault();
        flushWhisper();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, stopMic, activeEngine, isListening, flushWhisper]);

  const applyRange = (nextFrom: number, nextTo: number) => {
    const clampedFrom = Math.max(minAyah, Math.min(maxAyah, nextFrom));
    const clampedTo = Math.max(clampedFrom, Math.min(maxAyah, nextTo));
    stopMic();
    setFromAyah(clampedFrom);
    setToAyah(clampedTo);
    const nextWords = buildTasmeeWords(
      ayahs.filter((a) => a.ayah_number >= clampedFrom && a.ayah_number <= clampedTo)
    );
    setState(createTasmeeState(nextWords.length));
    setHesitationPrompt(false);
    setLastHeard("");
  };

  const handleReset = () => {
    stopMic();
    setState(createTasmeeState(words.length));
    setHesitationPrompt(false);
    setLastHeard("");
  };

  const handleHint = () => {
    setHesitationPrompt(false);
    setState((prev) => revealHintWord(words, prev));
  };

  const handlePlayCurrentAyah = () => {
    const url = currentAyah?.audio_url;
    if (!url) return;
    if (audioRef.current) {
      audioRef.current.pause();
    }
    const audio = new Audio(url);
    audioRef.current = audio;
    void audio.play().catch(() => {});
  };

  const ayahGrades = useMemo(
    () => (isComplete ? gradeTasmeeSession(words, state) : []),
    [isComplete, words, state]
  );

  const totalMistakes = Object.values(state.mistakesByVerse).reduce((s, n) => s + n, 0);
  const totalHints = Object.values(state.hintsByVerse).reduce((s, n) => s + n, 0);
  const matchedCount = state.statuses.filter((s) => s === "matched").length;
  const accuracyPct = words.length > 0 ? Math.round((matchedCount / words.length) * 100) : 100;

  async function handleSaveGrades() {
    if (saving || ayahGrades.length === 0) return;
    if (isGuest) {
      onResult("Recitation complete - sign in to save grades to your SRS");
      onClose();
      return;
    }
    setSaving(true);
    try {
      let ok = 0;
      for (const item of ayahGrades) {
        const res = await fetch("/api/reviews", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ verseKey: item.verseKey, grade: item.grade }),
        });
        if (res.ok) ok += 1;
      }
      if (ok === ayahGrades.length) {
        onResult(`Tasmee' saved - ${ok} ayah${ok === 1 ? "" : "s"} graded (${accuracyPct}% accuracy)`);
      } else {
        onResult(`Saved ${ok} of ${ayahGrades.length} ayahs - try again for the rest`);
      }
      if (ok > 0) onProgressChange?.();
      onClose();
    } catch {
      onResult("Could not reach the server - recitation results kept on screen");
    } finally {
      setSaving(false);
    }
  }

  // Group flattened words by ayah for clean RTL display
  const groupedByAyah = useMemo(() => {
    const map = new Map<string, { ayahNumber: number; words: typeof words }>();
    for (const w of words) {
      const existing = map.get(w.verseKey);
      if (existing) existing.words.push(w);
      else map.set(w.verseKey, { ayahNumber: w.ayahNumber, words: [w] });
    }
    return [...map.entries()];
  }, [words]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3"
      onClick={() => {
        stopMic();
        onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Recite from memory - ${surahName}`}
        className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl bg-white shadow-xl dark:bg-stone-900"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-stone-200 px-4 py-3 dark:border-stone-800">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-stone-900 dark:text-stone-100">
              <Mic className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              Recite from memory (Tasmee&apos;)
            </h2>
            <p className="text-xs text-stone-500 dark:text-stone-400">
              {surahName} · Ayah {fromAyah}
              {toAyah > fromAyah ? `–${toAyah}` : ""} · Words reveal as you recite accurately
            </p>
          </div>
          <Button
            size="icon"
            variant="ghost"
            aria-label="Close Tasmee'"
            onClick={() => {
              stopMic();
              onClose();
            }}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* Range & Teacher Settings */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-100 bg-stone-50/70 px-4 py-2.5 text-xs dark:border-stone-800 dark:bg-stone-950/40">
          <div className="flex flex-wrap items-center gap-1.5">
            <label className="text-stone-500 dark:text-stone-400">
              From
              <input
                type="number"
                min={minAyah}
                max={maxAyah}
                value={fromAyah}
                onChange={(e) => applyRange(Number(e.target.value) || minAyah, toAyah)}
                className="ml-1 w-14 rounded border border-stone-300 bg-white px-1.5 py-0.5 text-center tabular-nums dark:border-stone-700 dark:bg-stone-900"
              />
            </label>
            <label className="text-stone-500 dark:text-stone-400">
              To
              <input
                type="number"
                min={fromAyah}
                max={maxAyah}
                value={toAyah}
                onChange={(e) => applyRange(fromAyah, Number(e.target.value) || fromAyah)}
                className="ml-1 w-14 rounded border border-stone-300 bg-white px-1.5 py-0.5 text-center tabular-nums dark:border-stone-700 dark:bg-stone-900"
              />
            </label>
            <button
              type="button"
              onClick={() => applyRange(initialFrom, initialFrom)}
              className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-0.5 text-[11px] font-medium text-stone-600 hover:bg-stone-100 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300"
            >
              This ayah
            </button>
            <button
              type="button"
              onClick={() => applyRange(initialFrom, Math.min(maxAyah, initialFrom + 4))}
              className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-0.5 text-[11px] font-medium text-stone-600 hover:bg-stone-100 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300"
            >
              5 ayahs
            </button>
            <button
              type="button"
              onClick={() => applyRange(minAyah, maxAyah)}
              className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-0.5 text-[11px] font-medium text-stone-600 hover:bg-stone-100 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-300"
            >
              Full surah
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canUseWhisper && (
              <div
                className="inline-flex rounded-md border border-stone-200 bg-white p-0.5 text-[11px] dark:border-stone-700 dark:bg-stone-900"
                role="group"
                aria-label="Voice engine"
              >
                <button
                  type="button"
                  onClick={() => {
                    stopMic();
                    setEnginePref("whisper");
                    setFallbackNotice(null);
                  }}
                  className={cn(
                    "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                    activeEngine === "whisper"
                      ? "bg-emerald-600 text-white"
                      : "text-stone-500 hover:text-stone-800 dark:text-stone-400"
                  )}
                >
                  {whisperProvider === "tarteel-hf" ? "Quran AI" : "AI Whisper"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    stopMic();
                    setEnginePref("browser");
                    setFallbackNotice(null);
                  }}
                  className={cn(
                    "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                    activeEngine === "browser"
                      ? "bg-stone-800 text-white dark:bg-stone-700"
                      : "text-stone-500 hover:text-stone-800 dark:text-stone-400"
                  )}
                >
                  Browser
                </button>
              </div>
            )}
            <div
              className="inline-flex rounded-md border border-stone-200 bg-white p-0.5 text-[11px] dark:border-stone-700 dark:bg-stone-900"
              role="group"
              aria-label="Checking style"
            >
              <button
                type="button"
                onClick={() => setCheckMode("flow")}
                title="Flow mode: reveals every word you got right even if one word is misheard"
                className={cn(
                  "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                  checkMode === "flow"
                    ? "bg-amber-600 text-white"
                    : "text-stone-500 hover:text-stone-800 dark:text-stone-400"
                )}
              >
                Flow
              </button>
              <button
                type="button"
                onClick={() => setCheckMode("strict")}
                title="Strict mode: stops immediately at the first wrong word until you repeat it"
                className={cn(
                  "cursor-pointer rounded px-2 py-0.5 font-medium transition-colors",
                  checkMode === "strict"
                    ? "bg-stone-800 text-white dark:bg-stone-700"
                    : "text-stone-500 hover:text-stone-800 dark:text-stone-400"
                )}
              >
                Strict
              </button>
            </div>
            <button
              type="button"
              onClick={() => setAutoPrompt((v) => !v)}
              className={cn(
                "cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                autoPrompt
                  ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                  : "border-stone-200 text-stone-500 dark:border-stone-700"
              )}
              title="Show a gentle hint if you pause for 4–5 seconds"
            >
              Auto-prompt: {autoPrompt ? "On" : "Off"}
            </button>
            <button
              type="button"
              onClick={() => setChimeEnabled((v) => !v)}
              aria-label={chimeEnabled ? "Mute correction chime" : "Enable correction chime"}
              className="cursor-pointer rounded-md border border-stone-200 p-1 text-stone-500 hover:text-stone-800 dark:border-stone-700 dark:text-stone-400"
            >
              {chimeEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {!isSupported && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              Live voice recognition requires Chrome, Edge, or Android Chrome. You can still step
              through words manually with the <strong>Prompt me</strong> button below.
            </div>
          )}

          {fallbackNotice && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              {fallbackNotice}
            </div>
          )}

          {speechError && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
              {speechError}
            </div>
          )}

          {/* Teacher Stop / Correction Callout */}
          {state.lastMismatch && !isComplete && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50/90 p-3 dark:border-red-900/70 dark:bg-red-950/35"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-red-800 dark:text-red-300">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>
                    {state.lastMismatch.kind === "skipped"
                      ? "You skipped a word:"
                      : "Stop - try that word again:"}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {currentAyah?.audio_url && (
                    <button
                      type="button"
                      onClick={handlePlayCurrentAyah}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-red-200 bg-white px-2 py-0.5 text-[11px] font-medium text-red-700 hover:bg-red-50 dark:border-red-800 dark:bg-stone-900 dark:text-red-300"
                    >
                      <Volume2 className="h-3 w-3" /> Hear ayah
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleHint}
                    className="cursor-pointer rounded-md border border-red-200 bg-white px-2 py-0.5 text-[11px] font-medium text-red-700 hover:bg-red-50 dark:border-red-800 dark:bg-stone-900 dark:text-red-300"
                  >
                    Reveal &amp; continue
                  </button>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-baseline justify-between gap-2">
                <div className="flex items-baseline gap-2">
                  <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    Correct word:
                  </span>
                  <span
                    dir="rtl"
                    lang="ar"
                    className="font-quran text-2xl text-emerald-900 dark:text-emerald-200"
                  >
                    {state.lastMismatch.expected.text}
                  </span>
                </div>
                <span className="text-[11px] text-red-700/80 dark:text-red-300/80">
                  Heard:{" "}
                  <span dir="rtl" lang="ar" className="font-medium line-through">
                    {state.lastMismatch.spoken}
                  </span>
                </span>
              </div>
            </div>
          )}

          {/* Teacher Hesitation Nudge */}
          {hesitationPrompt &&
            currentWord &&
            !state.lastMismatch &&
            !isComplete &&
            !speechError &&
            !fallbackNotice && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/35 dark:text-amber-200">
              <span>
                Stuck? Next word starts with:{" "}
                <strong dir="rtl" lang="ar" className="font-quran mx-1 text-lg">
                  {firstPrompt(currentWord.text)}
                </strong>
              </span>
              <button
                type="button"
                onClick={handleHint}
                className="cursor-pointer rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-500"
              >
                Show full word
              </button>
            </div>
          )}

          {/* Hidden / Revealing Recitation Canvas */}
          <div className="space-y-4 rounded-xl border border-stone-200 bg-stone-50/50 p-4 dark:border-stone-800 dark:bg-stone-950/30">
            {groupedByAyah.map(([verseKey, group]) => (
              <div key={verseKey} dir="rtl" lang="ar" className="flex flex-wrap items-center gap-2">
                {group.words.map((w) => {
                  const status = state.statuses[w.index] ?? "hidden";
                  const isActive = w.index === state.cursor && !isComplete;
                  const heardWrong = state.spokenByIndex[w.index];
                  if (status === "missed") {
                    return (
                      <button
                        key={`${w.verseKey}-${w.index}`}
                        type="button"
                        onClick={() => setState((prev) => dismissMissedWord(words, prev, w.index))}
                        title="Tap if AI misheard you to mark this word as correct"
                        className="inline-flex cursor-pointer flex-col items-center rounded-lg border border-red-200 bg-red-50/90 px-2 py-0.5 transition-colors hover:bg-red-100 dark:border-red-900/70 dark:bg-red-950/40 dark:hover:bg-red-950/70"
                      >
                        {heardWrong && (
                          <span className="font-quran text-xs leading-tight text-red-600 line-through dark:text-red-400">
                            {heardWrong}
                          </span>
                        )}
                        <span className="font-quran text-2xl leading-relaxed text-emerald-800 dark:text-emerald-300">
                          {w.text}
                        </span>
                      </button>
                    );
                  }
                  return (
                    <span
                      key={`${w.verseKey}-${w.index}`}
                      className={cn(
                        "inline-flex min-h-[2.25rem] items-center rounded-lg px-2 py-0.5 font-quran text-2xl leading-relaxed transition-all",
                        status === "matched" &&
                          "bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200",
                        status === "hinted" &&
                          "bg-amber-100/80 text-amber-900 dark:bg-amber-950/50 dark:text-amber-200",
                        status === "hidden" &&
                          (isActive
                            ? "min-w-[3.25rem] justify-center border-2 border-dashed border-emerald-500/70 bg-emerald-50/50 text-transparent select-none dark:border-emerald-400/60 dark:bg-emerald-950/20"
                            : "min-w-[2.75rem] justify-center border border-stone-200 bg-stone-200/60 text-transparent select-none dark:border-stone-700 dark:bg-stone-800/70")
                      )}
                    >
                      {status === "hidden" ? "•••" : w.text}
                    </span>
                  );
                })}
                <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-stone-200/80 px-1.5 font-sans text-[10px] font-semibold tabular-nums text-stone-600 dark:bg-stone-800 dark:text-stone-400">
                  {group.ayahNumber}
                </span>
              </div>
            ))}
          </div>

          {/* Live Transcript Bar */}
          {(isListening || isTranscribing || lastHeard) && !isComplete && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-stone-200 bg-white px-3 py-2 text-xs dark:border-stone-800 dark:bg-stone-900">
              <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-stone-500 dark:text-stone-400">
                {isSpeaking && (
                  <span className="h-2 w-2 animate-ping rounded-full bg-emerald-500" />
                )}
                {isTranscribing
                  ? "Checking…"
                  : isSpeaking
                    ? "Hearing you…"
                    : isListening
                      ? activeEngine === "whisper"
                        ? "Listening (AI Whisper)…"
                        : "Listening…"
                      : "Last heard:"}
              </span>
              <span
                dir="rtl"
                lang="ar"
                className="min-w-0 flex-1 truncate text-right font-quran text-base text-stone-700 dark:text-stone-200"
              >
                {interimText || lastHeard || "Start reciting aloud…"}
              </span>
              {activeEngine === "whisper" && isListening && (
                <button
                  type="button"
                  onClick={flushWhisper}
                  title="Check what you just recited immediately (Spacebar)"
                  className="shrink-0 cursor-pointer rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                >
                  Check now
                </button>
              )}
            </div>
          )}

          {/* Completion Summary - Total Accuracy Only */}
          {isComplete && (
            <div className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 dark:border-emerald-900/60 dark:bg-emerald-950/25">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-base font-semibold text-emerald-900 dark:text-emerald-200">
                  <Check className="h-4 w-4 text-emerald-600" />
                  Total accuracy: <span className="tabular-nums">{accuracyPct}%</span>
                </div>
                <span className="text-xs text-stone-600 dark:text-stone-400">
                  {matchedCount}/{words.length} words · {totalMistakes} mistake
                  {totalMistakes === 1 ? "" : "s"} · {totalHints} hint
                  {totalHints === 1 ? "" : "s"}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button onClick={handleSaveGrades} disabled={saving} size="sm">
                  {saving ? (
                    <>
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      Saving…
                    </>
                  ) : isGuest ? (
                    "Done"
                  ) : (
                    "Save session to SRS"
                  )}
                </Button>
                <Button variant="outline" size="sm" onClick={handleReset} disabled={saving}>
                  <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                  Recite again
                </Button>
              </div>
            </div>
          )}

          {/* Reassuring AI Disclaimer */}
          <p className="rounded-lg border border-stone-200/80 bg-stone-50 px-3 py-2 text-[11px] leading-relaxed text-stone-500 dark:border-stone-800 dark:bg-stone-950/40 dark:text-stone-400">
            Note: AI speech recognition is used to follow your recitation and may occasionally
            mishear or misclassify a word - trust your memorization and stay confident. Tap any
            marked word to mark it as correct.
          </p>
        </div>

        {/* Footer Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-200 px-4 py-3 dark:border-stone-800">
          <div className="text-xs tabular-nums text-stone-500 dark:text-stone-400">
            {state.cursor} / {words.length} words
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!isComplete && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleHint}
                  disabled={words.length === 0}
                >
                  <HelpCircle className="mr-1.5 h-3.5 w-3.5" />
                  Prompt me
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={handleReset}>
                  <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                  Reset
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!isSupported || words.length === 0}
                  onClick={isListening ? stopMic : startMic}
                  className={cn(
                    isListening
                      ? "bg-red-600 text-white hover:bg-red-500"
                      : "bg-emerald-600 text-white hover:bg-emerald-500"
                  )}
                >
                  {isListening ? (
                    <>
                      <MicOff className="mr-1.5 h-3.5 w-3.5 animate-pulse" />
                      Pause mic
                    </>
                  ) : (
                    <>
                      <Mic className="mr-1.5 h-3.5 w-3.5" />
                      Start reciting
                    </>
                  )}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
