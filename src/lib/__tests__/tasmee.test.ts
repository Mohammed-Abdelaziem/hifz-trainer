import { describe, expect, it } from "vitest";
import type { Ayah } from "@/types/quran";
import {
  applySpokenTokens,
  buildTasmeeWords,
  createTasmeeState,
  dismissMissedWord,
  gradeTasmeeSession,
  normalizeRecitationWord,
  revealHintWord,
  tokenizeTranscript,
  wordsMatch,
} from "../tasmee";

function makeAyah(verseKey: string, ayahNumber: number, words: string[]): Ayah {
  return {
    verse_key: verseKey,
    ayah_number: ayahNumber,
    translation: "",
    tafsir: "",
    audio_url: "",
    timings: [],
    words: words.map((text, idx) => ({
      id: `${verseKey}:${idx + 1}`,
      text_uthmani: text,
      transliteration: "",
      translation: "",
    })),
  };
}

describe("tasmee recitation engine", () => {
  it("normalizes Uthmani orthography and diacritics to match spoken STT", () => {
    expect(normalizeRecitationWord("ٱلرَّحْمَـٰنِ")).toBe("الرحمان");
    expect(normalizeRecitationWord("الرحمن")).toBe("الرحمان");
    expect(normalizeRecitationWord("ٱلْعَـٰلَمِينَ")).toBe("العالمين");
    expect(normalizeRecitationWord("ٱلصَّلَوٰةَ")).toBe("الصلاه");
    expect(wordsMatch("الرحمن", "ٱلرَّحْمَـٰنِ")).toBe(true);
    expect(wordsMatch("العالمين", "ٱلْعَـٰلَمِينَ")).toBe(true);
    expect(wordsMatch("الصلاة", "ٱلصَّلَوٰةَ")).toBe(true);
  });

  it("does not false-match distinct short Arabic particles", () => {
    expect(wordsMatch("في", "من")).toBe(false);
    expect(wordsMatch("لا", "ما")).toBe(false);
    expect(wordsMatch("من", "من")).toBe(true);
  });

  it("advances word-by-word on correct recitation and clears mismatches", () => {
    const ayahs = [
      makeAyah("1:1", 1, ["بِسْمِ", "ٱللَّهِ", "ٱلرَّحْمَـٰنِ", "ٱلرَّحِيمِ"]),
    ];
    const words = buildTasmeeWords(ayahs);
    let state = createTasmeeState(words.length);

    state = applySpokenTokens(words, state, tokenizeTranscript("بسم الله"), { allowStop: true });
    expect(state.cursor).toBe(2);
    expect(state.statuses.slice(0, 2)).toEqual(["matched", "matched"]);
    expect(state.lastMismatch).toBeNull();

    state = applySpokenTokens(words, state, tokenizeTranscript("الرحمن الرحيم"), { allowStop: true });
    expect(state.cursor).toBe(4);
    expect(state.statuses).toEqual(["matched", "matched", "matched", "matched"]);
  });

  it("stops the reciter and records a mistake when a wrong word is spoken in strict mode", () => {
    const ayahs = [
      makeAyah("1:2", 2, ["ٱلْحَمْدُ", "لِلَّهِ", "رَبِّ", "ٱلْعَـٰلَمِينَ"]),
    ];
    const words = buildTasmeeWords(ayahs);
    let state = createTasmeeState(words.length);

    state = applySpokenTokens(words, state, tokenizeTranscript("الحمد لله مالك"), {
      allowStop: true,
      mode: "strict",
    });
    expect(state.cursor).toBe(2);
    expect(state.lastMismatch?.kind).toBe("wrong");
    expect(state.lastMismatch?.expected.text).toBe("رَبِّ");
    expect(state.mistakesByVerse["1:2"]).toBe(1);

    // Repeating the right word clears the stop and continues
    state = applySpokenTokens(words, state, tokenizeTranscript("رب العالمين"), {
      allowStop: true,
      mode: "strict",
    });
    expect(state.cursor).toBe(4);
    expect(state.lastMismatch).toBeNull();
  });

  it("in flow mode aligns the whole ayah without throwing away valid words after one glitch", () => {
    const ayahs = [
      makeAyah("2:3", 3, [
        "ٱلَّذِينَ",
        "يُؤْمِنُونَ",
        "بِٱلْغَيْبِ",
        "وَيُقِيمُونَ",
        "ٱلصَّلَوٰةَ",
        "وَمِمَّا",
        "رَزَقْنَـٰهُمْ",
        "يُنفِقُونَ",
      ]),
    ];
    const words = buildTasmeeWords(ayahs);
    // Suppose Whisper garbled "بالغيب" into "كلمة" in the middle of a fluent ayah
    const state = applySpokenTokens(
      words,
      createTasmeeState(words.length),
      tokenizeTranscript("الذين يؤمنون كلمة ويقيمون الصلاة ومما رزقناهم ينفقون"),
      { allowStop: true, mode: "flow" }
    );
    expect(state.cursor).toBe(8);
    expect(state.statuses[0]).toBe("matched");
    expect(state.statuses[1]).toBe("matched");
    expect(state.statuses[2]).toBe("missed");
    expect(state.statuses[3]).toBe("matched");
    expect(state.statuses[4]).toBe("matched");
    expect(state.statuses[5]).toBe("matched");
    expect(state.statuses[6]).toBe("matched");
    expect(state.statuses[7]).toBe("matched");
    expect(state.lastMismatch?.expected.text).toBe("بِٱلْغَيْبِ");
  });

  it("matches phonetic Arabic variants like الصلات/الصلاة and المتقيين/المتقين", () => {
    expect(wordsMatch("الصلات", "ٱلصَّلَوٰةَ")).toBe(true);
    expect(wordsMatch("المتقيين", "لِلْمُتَّقِينَ".slice(1))).toBe(true);
    expect(wordsMatch("العضيم", "ٱلْعَظِيمُ")).toBe(true);
  });

  it("does not stop on interim transcripts, only reveals matches", () => {
    const ayahs = [
      makeAyah("1:2", 2, ["ٱلْحَمْدُ", "لِلَّهِ", "رَبِّ", "ٱلْعَـٰلَمِينَ"]),
    ];
    const words = buildTasmeeWords(ayahs);
    const state = applySpokenTokens(
      words,
      createTasmeeState(words.length),
      tokenizeTranscript("الحمد مالك"),
      { allowStop: false }
    );
    expect(state.cursor).toBe(1);
    expect(state.lastMismatch).toBeNull();
    expect(state.mistakesByVerse["1:2"]).toBeUndefined();
  });

  it("detects skipped words via lookahead and flags them as missed", () => {
    const ayahs = [
      makeAyah("1:2", 2, ["ٱلْحَمْدُ", "لِلَّهِ", "رَبِّ", "ٱلْعَـٰلَمِينَ"]),
    ];
    const words = buildTasmeeWords(ayahs);
    const state = applySpokenTokens(
      words,
      createTasmeeState(words.length),
      tokenizeTranscript("الحمد رب"),
      { allowStop: true }
    );
    expect(state.cursor).toBe(3);
    expect(state.statuses[0]).toBe("matched");
    expect(state.statuses[1]).toBe("missed");
    expect(state.statuses[2]).toBe("matched");
    expect(state.lastMismatch?.kind).toBe("skipped");
    expect(state.lastMismatch?.expected.text).toBe("لِلَّهِ");
  });

  it("reveals hints and grades each ayah based on mistakes and hints", () => {
    const ayahs = [
      makeAyah("1:1", 1, ["بِسْمِ", "ٱللَّهِ", "ٱلرَّحْمَـٰنِ", "ٱلرَّحِيمِ"]),
      makeAyah("1:2", 2, ["ٱلْحَمْدُ", "لِلَّهِ", "رَبِّ", "ٱلْعَـٰلَمِينَ"]),
    ];
    const words = buildTasmeeWords(ayahs);
    let state = createTasmeeState(words.length);

    // Perfect 1:1
    state = applySpokenTokens(words, state, tokenizeTranscript("بسم الله الرحمن الرحيم"), {
      allowStop: true,
    });
    // 1 hint on 1:2, rest perfect
    state = revealHintWord(words, state);
    state = applySpokenTokens(words, state, tokenizeTranscript("لله رب العالمين"), {
      allowStop: true,
    });

    const grades = gradeTasmeeSession(words, state);
    expect(grades).toEqual([
      { verseKey: "1:1", ayahNumber: 1, wordCount: 4, mistakes: 0, hints: 0, grade: "EASY" },
      { verseKey: "1:2", ayahNumber: 2, wordCount: 4, mistakes: 0, hints: 1, grade: "GOOD" },
    ]);
  });

  it("matches split STT tokens and ignores chunk-overlap echoes", () => {
    const ayahs = [
      makeAyah("2:2", 2, ["ذَٰلِكَ", "ٱلْكِتَـٰبُ", "لَا", "رَيْبَ", "فِيهِ"]),
    ];
    const words = buildTasmeeWords(ayahs);
    let state = createTasmeeState(words.length);

    state = applySpokenTokens(words, state, tokenizeTranscript("ذلك الكتاب"), { allowStop: true });
    expect(state.cursor).toBe(2);

    // Chunk overlap repeats the last 2 words before continuing - should not trigger a mistake
    state = applySpokenTokens(words, state, tokenizeTranscript("ذلك الكتاب لا ريب"), {
      allowStop: true,
    });
    expect(state.cursor).toBe(4);
    expect(state.lastMismatch).toBeNull();
    expect(state.mistakesByVerse["2:2"]).toBeUndefined();

    // Split conjunction token: "و" + "الله" matches "وَاللَّهُ"
    const conjWords = buildTasmeeWords([makeAyah("2:255", 255, ["وَاللَّهُ", "عَلِيمٌ"])]);
    const conjState = applySpokenTokens(
      conjWords,
      createTasmeeState(conjWords.length),
      tokenizeTranscript("و الله عليم"),
      { allowStop: true }
    );
    expect(conjState.cursor).toBe(2);
    expect(conjState.lastMismatch).toBeNull();
  });

  it("matches Huruf Muqatta'at (Alif Lam Mim, Ya Sin, Ta Ha) and skips stray boundary fragments", () => {
    const baqarahStart = [
      makeAyah("2:1", 1, ["الٓمٓ"]),
      makeAyah("2:2", 2, ["ذَٰلِكَ", "ٱلْكِتَـٰبُ"]),
    ];
    const words = buildTasmeeWords(baqarahStart);
    let state = createTasmeeState(words.length);

    state = applySpokenTokens(words, state, tokenizeTranscript("ألف لام ميم ذلك الكتاب"), {
      allowStop: true,
    });
    expect(state.cursor).toBe(3);
    expect(state.lastMismatch).toBeNull();

    // Ya Sin spoken as two words or joined
    const yasinWords = buildTasmeeWords([makeAyah("36:1", 1, ["يسٓ"])]);
    expect(
      applySpokenTokens(yasinWords, createTasmeeState(1), tokenizeTranscript("يا سين"), {
        allowStop: true,
      }).cursor
    ).toBe(1);
    expect(
      applySpokenTokens(yasinWords, createTasmeeState(1), tokenizeTranscript("ياسين"), {
        allowStop: true,
      }).cursor
    ).toBe(1);

    // Stray 1-char cut-off syllable before a valid word should not abort the phrase
    const fatihah = buildTasmeeWords([makeAyah("1:1", 1, ["ٱلرَّحْمَـٰنِ", "ٱلرَّحِيمِ"])]);
    const recovered = applySpokenTokens(
      fatihah,
      createTasmeeState(fatihah.length),
      tokenizeTranscript("ه الرحمن الرحيم"),
      { allowStop: true }
    );
    expect(recovered.cursor).toBe(2);
    expect(recovered.lastMismatch).toBeNull();
  });

  it("handles Tajweed Idgham/Iqlab assimilation and lets users dismiss false alarms", () => {
    const ayahs = [
      makeAyah("2:5", 5, ["مِن", "رَّبِّهِمْ", "وَمِن", "بَعْدِ"]),
    ];
    const words = buildTasmeeWords(ayahs);
    const state = applySpokenTokens(
      words,
      createTasmeeState(words.length),
      tokenizeTranscript("مربهم وممبعد"),
      { allowStop: true, mode: "flow" }
    );
    expect(state.cursor).toBe(4);
    expect(state.statuses).toEqual(["matched", "matched", "matched", "matched"]);
    expect(state.lastMismatch).toBeNull();

    // Dismissing a missed word flips it to matched and clears the mistake count
    const missedState = applySpokenTokens(
      words,
      createTasmeeState(words.length),
      tokenizeTranscript("من كلمة ومن بعد"),
      { allowStop: true, mode: "flow" }
    );
    expect(missedState.statuses[1]).toBe("missed");
    expect(missedState.spokenByIndex[1]).toBe("كلمه");
    const dismissed = dismissMissedWord(words, missedState, 1);
    expect(dismissed.statuses[1]).toBe("matched");
    expect(dismissed.mistakesByVerse["2:5"]).toBe(0);
    expect(dismissed.spokenByIndex[1]).toBeUndefined();
  });
});
