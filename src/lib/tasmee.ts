import type { Ayah, Grade } from "@/types/quran";
import { normalizeArabic } from "@/lib/quran/arabic";

/**
 * Pure Quranic recitation matching & grading engine for Tasmee' (reciting from
 * memory). Designed to compare live Arabic speech-to-text transcripts against
 * Uthmani mushaf words while tolerating harmless orthography differences
 * (dagger-alif, Uthmani waw-for-alif, etc.) without missing real hifz slips.
 */

/** Standalone Quranic stop/ornament marks that are not recited as words. */
const NON_SPOKEN_MARKS = /^[\u06D6-\u06ED\u06DD\u06DE\u06E9\u0600-\u0605\p{P}\p{S}\d\s]+$/u;

/** Common Uthmani spellings mapped to their standard spoken/Imlai forms. */
const UTHMANI_EQUIVALENTS: Record<string, string> = {
  الصلوه: "الصلاه",
  صلوه: "صلاه",
  صلوتك: "صلاتك",
  صلوتهم: "صلاتهم",
  الزكوه: "الزكاه",
  زكوه: "زكاه",
  الحيوه: "الحياه",
  حيوه: "حياه",
  الغدوه: "الغداه",
  الربوا: "الربا",
  النجوه: "النجاه",
  مشكوه: "مشكاه",
  منوه: "مناه",
  الرحمن: "الرحمان",
  رحمن: "رحمان",
  العلمين: "العالمين",
  علمين: "عالمين",
  السموات: "السماوات",
  سموات: "سماوات",
  السموت: "السماوات",
  الكتب: "الكتاب",
  كتب: "كتاب",
  ذلك: "ذالك",
  هذا: "هاذا",
  هذه: "هاذه",
  هولاء: "هاولاء",
  اوليك: "اولئك",
  اليل: "الليل",
  يايها: "ياايها",
  ايه: "ايها",
  لكنا: "لكن",
  الشيطن: "الشيطان",
  شيطن: "شيطان",
  ابرهيم: "ابراهيم",
  اسمعيل: "اسماعيل",
  اسحق: "اسحاق",
  سليمن: "سليمان",
  هرون: "هارون",
  قران: "قران",
  موسى: "موسي",
  عيسى: "عيسي",
};

/**
 * Spoken letter sequences for Quranic Huruf Muqatta'at (disconnected opening
 * letters), since Whisper transcribes "الم" as "ألف لام ميم", "يس" as
 * "يا سين", etc.
 */
const MUQATTAAT_SPOKEN: Record<string, string[]> = {
  الم: ["الف", "لام", "ميم"],
  المص: ["الف", "لام", "ميم", "صاد"],
  الر: ["الف", "لام", "را"],
  المر: ["الف", "لام", "ميم", "را"],
  كهيعص: ["كاف", "ها", "يا", "عين", "صاد"],
  طه: ["طا", "ها"],
  طسم: ["طا", "سين", "ميم"],
  طس: ["طا", "سين"],
  يس: ["يا", "سين"],
  ص: ["صاد"],
  حم: ["حا", "ميم"],
  عسق: ["عين", "سين", "قاف"],
  ق: ["قاف"],
  ن: ["نون"],
};

/**
 * Checks whether tokens starting at `startIdx` match a Muqatta'at word
 * (e.g. ["الف", "لام", "ميم"] for "الم"). Returns number of tokens consumed,
 * or 0 if not a match.
 */
function matchMuqattaat(tokens: string[], startIdx: number, expectedNorm: string): number {
  const spokenSeq = MUQATTAAT_SPOKEN[expectedNorm];
  if (!spokenSeq) return 0;

  // Case A: Whisper output the letter names as separate words ("الف لام ميم")
  if (startIdx + spokenSeq.length <= tokens.length) {
    let allMatch = true;
    for (let i = 0; i < spokenSeq.length; i++) {
      if (!wordsMatch(tokens[startIdx + i], spokenSeq[i])) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return spokenSeq.length;
  }

  // Case B: Whisper joined the letter names into 1 token ("الفلاميم" / "ياسين" / "طاها")
  const joinedSeq = spokenSeq.join("");
  if (wordsMatch(tokens[startIdx], joinedSeq)) return 1;

  // Case C: Whisper merged two of the letter names (e.g. ["الف", "لامميم"])
  if (startIdx + 1 < tokens.length && wordsMatch(tokens[startIdx] + tokens[startIdx + 1], joinedSeq)) {
    return 2;
  }

  return 0;
}

/**
 * Normalizes a single Arabic word for recitation comparison: folds diacritics,
 * strips punctuation/waqf ornaments, and maps Uthmani spellings to Imlai.
 */
export function normalizeRecitationWord(raw: string): string {
  const base = normalizeArabic(raw)
    .replace(/[\u06D6-\u06ED\u06DD\u06DE\u06E9]/g, "")
    .replace(/[^\u0621-\u064A]/g, "");
  if (!base) return "";
  return UTHMANI_EQUIVALENTS[base] ?? base;
}

/** Splits a raw Arabic transcript into normalized spoken word tokens. */
export function tokenizeTranscript(transcript: string): string[] {
  if (!transcript.trim()) return [];
  return transcript
    .trim()
    .split(/\s+/)
    .map(normalizeRecitationWord)
    .filter((w) => w.length > 0);
}

export interface TasmeeWord {
  index: number;
  verseKey: string;
  ayahNumber: number;
  text: string;
  normalized: string;
  audioUrl?: string | null;
}

/**
 * Flattens a slice of ayahs into the ordered list of spoken words the user
 * must recite. Pure stop/ornament tokens (waqf marks, verse numbers) are
 * skipped so the user is never asked to pronounce a symbol.
 */
export function buildTasmeeWords(ayahs: Ayah[]): TasmeeWord[] {
  const out: TasmeeWord[] = [];
  for (const ayah of ayahs) {
    for (const w of ayah.words) {
      if (NON_SPOKEN_MARKS.test(w.text_uthmani)) continue;
      const normalized = normalizeRecitationWord(w.text_uthmani);
      if (!normalized) continue;
      out.push({
        index: out.length,
        verseKey: ayah.verse_key,
        ayahNumber: ayah.ayah_number,
        text: w.text_uthmani,
        normalized,
        audioUrl: w.audio_url ?? null,
      });
    }
  }
  return out;
}

/** Standard Levenshtein edit distance between two short strings. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let curr = new Array<number>(b.length + 1);

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

/**
 * Returns true if a normalized spoken token matches a normalized expected
 * Quranic word. Short particles (≤2 chars) require an exact match so "في"
 * does not match "من"; longer words allow small STT edit-distance noise.
 */
export function wordsMatch(spokenRaw: string, expectedRaw: string): boolean {
  const spoken = normalizeRecitationWord(spokenRaw);
  const expected = normalizeRecitationWord(expectedRaw);
  if (!spoken || !expected) return false;
  if (spoken === expected) return true;

  // Handle dropped internal alif (common Uthmani dagger-alif vs Imlai alif).
  if (spoken.replace(/ا/g, "") === expected.replace(/ا/g, "") && Math.min(spoken.length, expected.length) >= 3) {
    return true;
  }

  const maxLen = Math.max(spoken.length, expected.length);
  const dist = levenshtein(spoken, expected);

  if (maxLen <= 3) return false;
  if (maxLen === 4) return dist <= 1;
  if (maxLen <= 7) return dist <= 2 && dist / maxLen <= 0.34;
  return dist / maxLen <= 0.28;
}

export type WordStatus = "hidden" | "matched" | "hinted" | "missed";

export interface TasmeeMismatch {
  wordIndex: number;
  expected: TasmeeWord;
  spoken: string;
  kind: "wrong" | "skipped";
}

export interface TasmeeState {
  cursor: number;
  statuses: WordStatus[];
  mistakesByVerse: Record<string, number>;
  hintsByVerse: Record<string, number>;
  lastMismatch: TasmeeMismatch | null;
}

export function createTasmeeState(wordCount: number): TasmeeState {
  return {
    cursor: 0,
    statuses: new Array<WordStatus>(wordCount).fill("hidden"),
    mistakesByVerse: {},
    hintsByVerse: {},
    lastMismatch: null,
  };
}

/**
 * Advances recitation state given newly spoken tokens.
 *
 * - `allowStop`: true for finalized speech segments (triggers a teacher "stop"
 *   mismatch if the spoken word doesn't match the expected word). False for
 *   live interim transcripts (reveals matching words immediately without
 *   interrupting the reciter mid-word).
 */
export function applySpokenTokens(
  words: TasmeeWord[],
  state: TasmeeState,
  tokens: string[],
  opts: { allowStop: boolean; lookahead?: number } = { allowStop: true }
): TasmeeState {
  if (tokens.length === 0 || state.cursor >= words.length) return state;

  const lookahead = opts.lookahead ?? 2;
  let cursor = state.cursor;
  const statuses = [...state.statuses];
  const mistakesByVerse = { ...state.mistakesByVerse };
  let lastMismatch = state.lastMismatch;

  for (let t = 0; t < tokens.length; t++) {
    if (cursor >= words.length) break;
    const token = tokens[t];
    const expected = words[cursor];

    // 1. Huruf Muqatta'at ("الم" -> "ألف لام ميم", "يس" -> "يا سين", etc.)
    // Checked BEFORE fuzzy wordsMatch so "الف" does not fuzzy-match "الم" on its own.
    const muqConsumed = matchMuqattaat(tokens, t, expected.normalized);
    if (muqConsumed > 0) {
      if (statuses[cursor] === "hidden") statuses[cursor] = "matched";
      cursor += 1;
      t += muqConsumed - 1;
      lastMismatch = null;
      continue;
    }

    // 1b. Direct match on the expected word
    if (wordsMatch(token, expected.normalized)) {
      if (statuses[cursor] === "hidden") statuses[cursor] = "matched";
      cursor += 1;
      lastMismatch = null;
      continue;
    }

    // 2. Compound spoken token: STT joined two adjacent expected words ("ياايها", "بسمالله")
    if (cursor + 1 < words.length) {
      const joinedExpected = expected.normalized + words[cursor + 1].normalized;
      if (wordsMatch(token, joinedExpected)) {
        if (statuses[cursor] === "hidden") statuses[cursor] = "matched";
        if (statuses[cursor + 1] === "hidden") statuses[cursor + 1] = "matched";
        cursor += 2;
        lastMismatch = null;
        continue;
      }
    }

    // 3. Split spoken tokens: STT split one expected word into two ("و" + "الله" -> "والله")
    if (t + 1 < tokens.length) {
      const joinedSpoken = token + tokens[t + 1];
      if (wordsMatch(joinedSpoken, expected.normalized)) {
        if (statuses[cursor] === "hidden") statuses[cursor] = "matched";
        cursor += 1;
        t += 1;
        lastMismatch = null;
        continue;
      }
    }

    // 3b. Stray cut-off fragment (1-2 chars at chunk boundary) right before a valid match:
    // skip the artifact instead of aborting the rest of the spoken phrase.
    if (
      token.length <= 2 &&
      t + 1 < tokens.length &&
      (wordsMatch(tokens[t + 1], expected.normalized) ||
        matchMuqattaat(tokens, t + 1, expected.normalized) > 0)
    ) {
      continue;
    }

    // 4. Lookahead: did the user skip 1..lookahead words and say a following word?
    let skippedTo = -1;
    for (let offset = 1; offset <= lookahead && cursor + offset < words.length; offset++) {
      if (wordsMatch(token, words[cursor + offset].normalized)) {
        skippedTo = cursor + offset;
        break;
      }
    }

    if (skippedTo !== -1) {
      if (opts.allowStop) {
        // Flag the skipped word(s) as missed, advance past the matched word
        for (let i = cursor; i < skippedTo; i++) {
          if (statuses[i] === "hidden") statuses[i] = "missed";
          const vk = words[i].verseKey;
          mistakesByVerse[vk] = (mistakesByVerse[vk] ?? 0) + 1;
        }
        if (statuses[skippedTo] === "hidden") statuses[skippedTo] = "matched";
        lastMismatch = {
          wordIndex: cursor,
          expected: words[cursor],
          spoken: token,
          kind: "skipped",
        };
        cursor = skippedTo + 1;
      }
      continue;
    }

    // 5. Unmatched word — only stop/penalize on finalized segments
    if (opts.allowStop) {
      // Ignore immediate echo of the last 1–2 matched words (common with chunk overlap
      // or when a reciter pauses and repeats the previous word to regain flow)
      if (
        (cursor > 0 && wordsMatch(token, words[cursor - 1].normalized)) ||
        (cursor > 1 && wordsMatch(token, words[cursor - 2].normalized))
      ) {
        continue;
      }
      const vk = expected.verseKey;
      mistakesByVerse[vk] = (mistakesByVerse[vk] ?? 0) + 1;
      lastMismatch = {
        wordIndex: cursor,
        expected,
        spoken: token,
        kind: "wrong",
      };
      // Stop here — do not advance cursor so the reciter can repeat correctly
      break;
    }
  }

  return {
    cursor,
    statuses,
    mistakesByVerse,
    hintsByVerse: state.hintsByVerse,
    lastMismatch,
  };
}

/**
 * Reveals the current word as a teacher prompt (used on hesitation or when
 * the user clicks "Prompt me") and advances the cursor past it.
 */
export function revealHintWord(words: TasmeeWord[], state: TasmeeState): TasmeeState {
  if (state.cursor >= words.length) return state;
  const word = words[state.cursor];
  const statuses = [...state.statuses];
  statuses[state.cursor] = "hinted";
  const hintsByVerse = {
    ...state.hintsByVerse,
    [word.verseKey]: (state.hintsByVerse[word.verseKey] ?? 0) + 1,
  };
  return {
    cursor: state.cursor + 1,
    statuses,
    mistakesByVerse: state.mistakesByVerse,
    hintsByVerse,
    lastMismatch: null,
  };
}

export interface TasmeeAyahGrade {
  verseKey: string;
  ayahNumber: number;
  wordCount: number;
  mistakes: number;
  hints: number;
  grade: Grade;
}

/**
 * Maps per-ayah mistakes and hints to an SRS grade:
 *  - 0 mistakes, 0 hints -> EASY
 *  - 0 mistakes, 1 hint  -> GOOD
 *  - 1-2 total slips     -> HARD
 *  - 3+ slips or >30%    -> AGAIN
 */
export function gradeTasmeeSession(words: TasmeeWord[], state: TasmeeState): TasmeeAyahGrade[] {
  const byVerse = new Map<string, { ayahNumber: number; wordCount: number }>();
  for (const w of words) {
    const existing = byVerse.get(w.verseKey);
    if (existing) existing.wordCount += 1;
    else byVerse.set(w.verseKey, { ayahNumber: w.ayahNumber, wordCount: 1 });
  }

  const results: TasmeeAyahGrade[] = [];
  for (const [verseKey, info] of byVerse) {
    const mistakes = state.mistakesByVerse[verseKey] ?? 0;
    const hints = state.hintsByVerse[verseKey] ?? 0;
    const slips = mistakes + hints;

    let grade: Grade;
    if (slips === 0) {
      grade = "EASY";
    } else if (mistakes === 0 && hints === 1) {
      grade = "GOOD";
    } else if (slips <= 2 && slips / Math.max(1, info.wordCount) <= 0.35) {
      grade = "HARD";
    } else {
      grade = "AGAIN";
    }

    results.push({
      verseKey,
      ayahNumber: info.ayahNumber,
      wordCount: info.wordCount,
      mistakes,
      hints,
      grade,
    });
  }
  return results;
}
