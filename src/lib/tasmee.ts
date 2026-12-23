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
  علي: "علا",
  الي: "الا",
  هدي: "هدا",
  تقوي: "تقوا",
  فتوي: "فتوا",
  اوليك: "اوليك",
  اولائك: "اوليك",
  هولاا: "هولاء",
  هاولاء: "هولاء",
  الاخره: "الاخره",
  اخرة: "اخره",
};

/** Letters that trigger Idgham (nun assimilation) in Tajweed. */
const IDGHAM_STARTERS = /^[يرملون]/;

/**
 * Returns the Tajweed-assimilated compound form of two adjacent words when
 * nun sakinah merges into the following word (Idgham: من ربهم -> مربهم,
 * من لدنه -> ملدنه; Iqlab: من بعد -> ممبعد). Returns null if no rule applies.
 */
export function tajweedCompound(normA: string, normB: string): string | null {
  if (!normA.endsWith("ن") || normA.length < 2 || normB.length < 2) return null;
  const stem = normA.slice(0, -1);
  // Idgham: trailing ن merges into ي ر م ل و ن
  if (IDGHAM_STARTERS.test(normB)) {
    return stem + normB;
  }
  // Iqlab: trailing ن turns into م before ب
  if (normB.startsWith("ب")) {
    return stem + "م" + normB;
  }
  return null;
}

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
 * Folds phonetically close Arabic consonants that general-purpose Whisper
 * frequently swaps during tajweed/Quranic recitation (e.g. ص/س/ث, ط/ت, ض/د,
 * ظ/ذ/ز). Used only as a secondary check for words ≥ 4 letters so short
 * distinct particles never false-match.
 */
function toPhoneticSkeleton(norm: string): string {
  return norm
    .replace(/[صث]/g, "س")
    .replace(/ط/g, "ت")
    .replace(/ض/g, "د")
    .replace(/[ظذ]/g, "ز")
    .replace(/(.)\1+/g, "$1"); // collapse doubled letters (e.g. المتقيين -> المتقين)
}

/**
 * Returns true if a normalized spoken token matches a normalized expected
 * Quranic word. Short particles (≤3 chars) require an exact match (or dagger-
 * alif fold); longer words allow small STT edit-distance and phonetic noise.
 */
export function wordsMatch(spokenRaw: string, expectedRaw: string): boolean {
  const spoken = normalizeRecitationWord(spokenRaw);
  const expected = normalizeRecitationWord(expectedRaw);
  if (!spoken || !expected) return false;
  if (spoken === expected) return true;

  // Handle dropped internal alif (common Uthmani dagger-alif vs Imlai alif).
  const noAlifS = spoken.replace(/ا/g, "");
  const noAlifE = expected.replace(/ا/g, "");
  if (noAlifS === noAlifE && Math.min(spoken.length, expected.length) >= 3) {
    return true;
  }

  const maxLen = Math.max(spoken.length, expected.length);
  if (maxLen >= 4) {
    const skS = toPhoneticSkeleton(spoken);
    const skE = toPhoneticSkeleton(expected);
    if (skS === skE) return true;
    const skNoAlifS = skS.replace(/ا/g, "");
    const skNoAlifE = skE.replace(/ا/g, "");
    if (skNoAlifS === skNoAlifE && Math.min(skNoAlifS.length, skNoAlifE.length) >= 3) {
      return true;
    }
  }

  const dist = levenshtein(spoken, expected);
  if (maxLen <= 3) return false;
  if (maxLen === 4) return dist <= 1;
  if (maxLen <= 7) return dist <= 2 && dist / maxLen <= 0.35;
  return dist / maxLen <= 0.3;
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
  /** For words marked "missed", stores what the mic heard (if not skipped). */
  spokenByIndex: Record<number, string>;
  mistakesByVerse: Record<string, number>;
  hintsByVerse: Record<string, number>;
  lastMismatch: TasmeeMismatch | null;
}

export function createTasmeeState(wordCount: number): TasmeeState {
  return {
    cursor: 0,
    statuses: new Array<WordStatus>(wordCount).fill("hidden"),
    spokenByIndex: {},
    mistakesByVerse: {},
    hintsByVerse: {},
    lastMismatch: null,
  };
}

/**
 * Lets the reciter dismiss a false-alarm AI mistake on a specific word,
 * flipping it from "missed" to "matched" and restoring that verse's count.
 */
export function dismissMissedWord(
  words: TasmeeWord[],
  state: TasmeeState,
  wordIndex: number
): TasmeeState {
  if (wordIndex < 0 || wordIndex >= words.length) return state;
  if (state.statuses[wordIndex] !== "missed") return state;
  const statuses = [...state.statuses];
  statuses[wordIndex] = "matched";
  const spokenByIndex = { ...state.spokenByIndex };
  delete spokenByIndex[wordIndex];
  const vk = words[wordIndex].verseKey;
  const prevMistakes = state.mistakesByVerse[vk] ?? 0;
  const mistakesByVerse = {
    ...state.mistakesByVerse,
    [vk]: Math.max(0, prevMistakes - 1),
  };
  return {
    ...state,
    statuses,
    spokenByIndex,
    mistakesByVerse,
    lastMismatch: state.lastMismatch?.wordIndex === wordIndex ? null : state.lastMismatch,
  };
}

/**
 * Aligns a finalized spoken phrase against the upcoming expected words using
 * dynamic programming (Needleman-Wunsch prefix alignment).
 *
 * Unlike a greedy stop-on-first-glitch loop, this never throws away the rest
 * of an ayah when Whisper mishears 1 word in the middle: every correctly
 * recited word reveals in green, while any genuinely wrong/skipped word is
 * flagged in red and reported in `lastMismatch`.
 */
function alignFlowPhrase(
  words: TasmeeWord[],
  state: TasmeeState,
  rawTokens: string[]
): TasmeeState {
  // Trim leading overlap echoes of the last 1–2 already-matched words
  let startToken = 0;
  while (startToken < rawTokens.length && state.cursor > 0) {
    const tok = rawTokens[startToken];
    const matchesCurrent =
      wordsMatch(tok, words[state.cursor].normalized) ||
      matchMuqattaat(rawTokens, startToken, words[state.cursor].normalized) > 0;
    if (matchesCurrent) break;
    const isEcho =
      wordsMatch(tok, words[state.cursor - 1].normalized) ||
      (state.cursor > 1 && wordsMatch(tok, words[state.cursor - 2].normalized));
    if (isEcho) startToken += 1;
    else break;
  }

  // Pre-collapse Muqatta'at sequences and split tokens into aligned spoken units
  const tokens = rawTokens.slice(startToken);
  if (tokens.length === 0) return state;

  const remaining = words.length - state.cursor;
  const windowLen = Math.min(remaining, Math.max(tokens.length + 4, 8));
  const M = tokens.length;
  const N = windowLen;

  // Precompute match predicate between token i and expected word j
  const isMatch = (i: number, j: number): boolean => {
    const exp = words[state.cursor + j].normalized;
    if (wordsMatch(tokens[i], exp)) return true;
    const muq = MUQATTAAT_SPOKEN[exp];
    if (muq && wordsMatch(tokens[i], muq.join(""))) return true;
    return false;
  };

  // DP table: dp[i][j] = best score aligning tokens[0..i-1] with expected[0..j-1]
  // parent[i][j]: 1 = match/sub (i-1,j-1), 2 = skip expected (i,j-1), 3 = extra spoken (i-1,j),
  //               4 = muqattaat multi-token (i-k, j-1), 5 = split token (i-2, j-1), 6 = compound expected (i-1, j-2)
  const dp: number[][] = Array.from({ length: M + 1 }, () => new Array<number>(N + 1).fill(-1e9));
  const parent: number[][] = Array.from({ length: M + 1 }, () => new Array<number>(N + 1).fill(0));
  const stepSpan: number[][] = Array.from({ length: M + 1 }, () => new Array<number>(N + 1).fill(1));

  dp[0][0] = 0;
  for (let i = 1; i <= M; i++) {
    dp[i][0] = dp[i - 1][0] - 0.6;
    parent[i][0] = 3;
  }
  for (let j = 1; j <= N; j++) {
    dp[0][j] = dp[0][j - 1] - 1.5;
    parent[0][j] = 2;
  }

  for (let i = 1; i <= M; i++) {
    for (let j = 1; j <= N; j++) {
      // Option 1: align token i-1 with expected j-1
      const matched = isMatch(i - 1, j - 1);
      let best = dp[i - 1][j - 1] + (matched ? 3.0 : -1.2);
      let bestP = 1;
      let bestSpan = 1;

      // Option 2: skip expected j-1
      const skipExp = dp[i][j - 1] - 1.5;
      if (skipExp > best) {
        best = skipExp;
        bestP = 2;
        bestSpan = 1;
      }

      // Option 3: ignore extra/noisy spoken token i-1
      const skipTok = dp[i - 1][j] - 0.6;
      if (skipTok > best) {
        best = skipTok;
        bestP = 3;
        bestSpan = 1;
      }

      // Option 4: Muqatta'at sequence ending at token i-1 for expected j-1
      const expNorm = words[state.cursor + j - 1].normalized;
      const muqSeq = MUQATTAAT_SPOKEN[expNorm];
      if (muqSeq && muqSeq.length > 1 && i >= muqSeq.length) {
        const start = i - muqSeq.length;
        if (matchMuqattaat(tokens, start, expNorm) === muqSeq.length) {
          const score = dp[start][j - 1] + 3.0 * muqSeq.length;
          if (score > best) {
            best = score;
            bestP = 4;
            bestSpan = muqSeq.length;
          }
        }
      }

      // Option 5: STT split 1 expected word into 2 spoken tokens ("و" + "الله")
      if (i >= 2 && wordsMatch(tokens[i - 2] + tokens[i - 1], expNorm)) {
        const score = dp[i - 2][j - 1] + 3.2;
        if (score > best) {
          best = score;
          bestP = 5;
          bestSpan = 2;
        }
      }

      // Option 6: STT joined 2 expected words into 1 spoken token ("بسمالله")
      // OR merged them via Tajweed Idgham/Iqlab ("من ربهم" -> "مربهم", "من بعد" -> "ممبعد").
      if (j >= 2) {
        const prevNorm = words[state.cursor + j - 2].normalized;
        const joinedExp = prevNorm + expNorm;
        const assimilated = tajweedCompound(prevNorm, expNorm);
        const tok = tokens[i - 1];
        const matchesPlainJoin =
          tok.length >= joinedExp.length - 1 && levenshtein(tok, joinedExp) <= 1;
        const matchesTajweed =
          assimilated !== null &&
          tok.length >= assimilated.length - 1 &&
          levenshtein(tok, assimilated) <= 1;
        if (matchesPlainJoin || matchesTajweed) {
          const score = dp[i - 1][j - 2] + 5.5;
          if (score > best) {
            best = score;
            bestP = 6;
            bestSpan = 2;
          }
        }
      }

      dp[i][j] = best;
      parent[i][j] = bestP;
      stepSpan[i][j] = bestSpan;
    }
  }

  // Pick the best expected-word prefix jEnd (1..N) after consuming all M spoken tokens
  let bestJ = 0;
  let bestScore = dp[M][0];
  for (let j = 1; j <= N; j++) {
    if (dp[M][j] > bestScore) {
      bestScore = dp[M][j];
      bestJ = j;
    }
  }

  // Backtrack to find which expected words matched vs missed/wrong
  const wordOutcome = new Map<number, { matched: boolean; spoken?: string }>();
  let ci = M;
  let cj = bestJ;
  while (ci > 0 || cj > 0) {
    const p = parent[ci][cj];
    if (p === 1) {
      const matched = isMatch(ci - 1, cj - 1);
      wordOutcome.set(cj - 1, { matched, spoken: tokens[ci - 1] });
      ci -= 1;
      cj -= 1;
    } else if (p === 2) {
      wordOutcome.set(cj - 1, { matched: false });
      cj -= 1;
    } else if (p === 3) {
      ci -= 1;
    } else if (p === 4) {
      wordOutcome.set(cj - 1, { matched: true });
      ci -= stepSpan[ci][cj];
      cj -= 1;
    } else if (p === 5) {
      wordOutcome.set(cj - 1, { matched: true });
      ci -= 2;
      cj -= 1;
    } else if (p === 6) {
      wordOutcome.set(cj - 1, { matched: true });
      wordOutcome.set(cj - 2, { matched: true });
      ci -= 1;
      cj -= 2;
    } else {
      break;
    }
  }

  // Trim any trailing unmatched expected words (the user simply hasn't reached them yet!)
  let matchedEnd = bestJ;
  while (matchedEnd > 0 && !wordOutcome.get(matchedEnd - 1)?.matched) {
    matchedEnd -= 1;
  }

  // If NOTHING matched at all, stop at current cursor with a clear mistake
  if (matchedEnd === 0) {
    const expected = words[state.cursor];
    const mistakesByVerse = {
      ...state.mistakesByVerse,
      [expected.verseKey]: (state.mistakesByVerse[expected.verseKey] ?? 0) + 1,
    };
    return {
      ...state,
      mistakesByVerse,
      lastMismatch: {
        wordIndex: state.cursor,
        expected,
        spoken: tokens[0],
        kind: "wrong",
      },
    };
  }

  // Apply all matched & missed words up to matchedEnd without throwing away any valid words
  const statuses = [...state.statuses];
  const spokenByIndex = { ...state.spokenByIndex };
  const mistakesByVerse = { ...state.mistakesByVerse };
  let lastMismatch: TasmeeMismatch | null = null;

  for (let j = 0; j < matchedEnd; j++) {
    const idx = state.cursor + j;
    const out = wordOutcome.get(j);
    if (out?.matched) {
      if (statuses[idx] === "hidden") statuses[idx] = "matched";
    } else {
      if (statuses[idx] === "hidden") statuses[idx] = "missed";
      if (out?.spoken) spokenByIndex[idx] = out.spoken;
      const vk = words[idx].verseKey;
      mistakesByVerse[vk] = (mistakesByVerse[vk] ?? 0) + 1;
      lastMismatch = {
        wordIndex: idx,
        expected: words[idx],
        spoken: out?.spoken ?? "(skipped)",
        kind: out?.spoken ? "wrong" : "skipped",
      };
    }
  }

  return {
    cursor: state.cursor + matchedEnd,
    statuses,
    spokenByIndex,
    mistakesByVerse,
    hintsByVerse: state.hintsByVerse,
    lastMismatch,
  };
}

/**
 * Advances recitation state given newly spoken tokens.
 *
 * - `allowStop`: true for finalized speech segments, false for live interim
 *   transcripts (reveals matching words immediately without interrupting).
 * - `mode`:
 *    - `"flow"` (default): full-phrase sequence alignment - never throws away
 *      correct words after a single STT glitch; highlights any missed word and
 *      keeps advancing.
 *    - `"strict"`: stops immediately on the first wrong word until repeated.
 */
export function applySpokenTokens(
  words: TasmeeWord[],
  state: TasmeeState,
  tokens: string[],
  opts: { allowStop: boolean; lookahead?: number; mode?: "flow" | "strict" } = {
    allowStop: true,
    mode: "flow",
  }
): TasmeeState {
  if (tokens.length === 0 || state.cursor >= words.length) return state;

  if (opts.allowStop && (opts.mode ?? "flow") === "flow") {
    return alignFlowPhrase(words, state, tokens);
  }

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

    // 5. Unmatched word - only stop/penalize on finalized segments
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
      // Stop here - do not advance cursor so the reciter can repeat correctly
      break;
    }
  }

  return {
    cursor,
    statuses,
    spokenByIndex: state.spokenByIndex,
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
    spokenByIndex: state.spokenByIndex,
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
