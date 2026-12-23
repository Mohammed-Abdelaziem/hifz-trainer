import { getSessionUser } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const preferredRegion = "iad1";

const MAX_AUDIO_BYTES = 5 * 1024 * 1024; // 5 MB
const NO_SPEECH_CUTOFF = 0.78;
const HF_COOLDOWN_MS = 60_000;

let hfCooldownUntil = 0;

/** Known Whisper Arabic subtitle/silence hallucinations to discard. */
const HALLUCINATION_PATTERNS = [
  /شكرا\s*للمشاهد/,
  /اشترك.*القنا/,
  /لا\s*تنسوا\s*الاشتراك/,
  /ترجمة\s*نانسي/,
  /تلاوة\s*القرآن\s*الكريم/,
  /^القرآن\s*الكريم\.?$/,
];

interface WhisperProvider {
  name: "tarteel-hf" | "groq" | "groq-turbo" | "openai";
  endpoint: string;
  model: string;
  apiKey: string;
}

interface WhisperSegment {
  text?: string;
  no_speech_prob?: number;
}

interface WhisperVerboseResponse {
  text?: string;
  segments?: WhisperSegment[];
}

/**
 * Returns configured providers in priority order so if the primary provider
 * (e.g. HuggingFace Tarteel cold-starting with 503) is temporarily unavailable,
 * we seamlessly fall back to Groq/OpenAI without interrupting the reciter.
 */
function resolveProviders(includeCoolingDown = false): WhisperProvider[] {
  const providers: WhisperProvider[] = [];
  const hfToken = process.env.HF_TOKEN?.trim();
  const groqKey = process.env.GROQ_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  const hasFallback = Boolean(groqKey || openaiKey);

  if (hfToken && (includeCoolingDown || !hasFallback || Date.now() >= hfCooldownUntil)) {
    providers.push({
      name: "tarteel-hf",
      endpoint:
        "https://router.huggingface.co/hf-inference/models/tarteel-ai/whisper-base-ar-quran",
      model: "tarteel-ai/whisper-base-ar-quran",
      apiKey: hfToken,
    });
  }
  if (groqKey) {
    providers.push({
      name: "groq",
      endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
      // Full whisper-large-v3 has significantly better Classical Arabic / Quran
      // accuracy than the pruned turbo variant while still running sub-second on Groq.
      model: "whisper-large-v3",
      apiKey: groqKey,
    });
    // Separate Groq rate-limit bucket: if whisper-large-v3 hits 429 (20 RPM free tier),
    // automatically fail over to whisper-large-v3-turbo instead of returning 429.
    providers.push({
      name: "groq-turbo",
      endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
      model: "whisper-large-v3-turbo",
      apiKey: groqKey,
    });
  }
  if (openaiKey) {
    providers.push({
      name: "openai",
      endpoint: "https://api.openai.com/openai/v1/audio/transcriptions",
      model: "whisper-1",
      apiKey: openaiKey,
    });
  }
  return providers;
}

function cleanWhisperText(data: WhisperVerboseResponse): string {
  if (Array.isArray(data.segments) && data.segments.length > 0) {
    const spoken = data.segments
      .filter((s) => (s.no_speech_prob ?? 0) < NO_SPEECH_CUTOFF)
      .map((s) => (s.text ?? "").trim())
      .filter(Boolean)
      .join(" ")
      .trim();
    if (!spoken) return "";
    if (HALLUCINATION_PATTERNS.some((re) => re.test(spoken))) return "";
    return spoken;
  }
  const raw = typeof data.text === "string" ? data.text.trim() : "";
  if (!raw || HALLUCINATION_PATTERNS.some((re) => re.test(raw))) return "";
  return raw;
}

async function callProvider(
  provider: WhisperProvider,
  audio: Blob,
  baseMime: string,
  ext: string,
  safeContext: string
): Promise<{ ok: true; text: string } | { ok: false; status: number }> {
  let res: Response;
  if (provider.name === "tarteel-hf") {
    const audioBytes = await audio.arrayBuffer();
    // Strip ";codecs=opus" because HF Inference Router rejects parameterized MIME types.
    res = await fetch(provider.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${provider.apiKey}`,
        "Content-Type": baseMime,
      },
      body: audioBytes,
      signal: AbortSignal.timeout(12_000),
    });
  } else {
    const upstream = new FormData();
    upstream.append("file", audio, `recitation.${ext}`);
    upstream.append("model", provider.model);
    upstream.append("language", "ar");
    upstream.append("prompt", safeContext);
    upstream.append("temperature", "0");
    upstream.append("response_format", "verbose_json");

    res = await fetch(provider.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: upstream,
      signal: AbortSignal.timeout(12_000),
    });
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    console.error(`[/api/tasmee/transcribe] ${provider.name} HTTP ${res.status}:`, detail.slice(0, 300));
    if (provider.name === "tarteel-hf" && [404, 410, 415, 503].includes(res.status)) {
      hfCooldownUntil = Date.now() + HF_COOLDOWN_MS;
    }
    return { ok: false, status: res.status };
  }

  const data = (await res.json()) as WhisperVerboseResponse;
  return { ok: true, text: cleanWhisperText(data) };
}

function errorMessageForStatus(status: number): string {
  if (status === 429) {
    return "Voice service rate limit reached. Pause a few seconds and try again.";
  }
  if (status === 401 || status === 403) {
    return "Voice API key was rejected. Check HF_TOKEN or GROQ_API_KEY in Vercel.";
  }
  if (status === 503) {
    return "Voice AI model is warming up. Please try again in a few seconds.";
  }
  return `Transcription service error (HTTP ${status}). Please try again.`;
}

/** Reports whether server-side Whisper transcription is configured. */
export async function GET() {
  const providers = resolveProviders(true);
  return Response.json({
    configured: providers.length > 0,
    provider: providers[0]?.name ?? null,
  });
}

/**
 * Transcribes a recorded Arabic recitation clip via Tarteel Quran Whisper
 * (HuggingFace), Groq Whisper, or OpenAI Whisper with automatic failover.
 */
export async function POST(req: Request) {
  const providers = resolveProviders(false);

  // Overlap session verification with multipart parsing to shave latency off
  // every recitation chunk.
  const [user, formData] = await Promise.all([
    getSessionUser(),
    req.formData().catch(() => null),
  ]);

  if (!user) {
    return Response.json({ error: "Sign in to use AI Whisper voice recognition" }, { status: 401 });
  }
  if (providers.length === 0) {
    return Response.json(
      { error: "Whisper voice transcription is not configured (set HF_TOKEN or GROQ_API_KEY)." },
      { status: 503 }
    );
  }
  if (!formData) {
    return Response.json({ error: "Expected multipart/form-data with an audio file" }, { status: 400 });
  }

  const audio = formData.get("audio");
  if (!audio || typeof audio === "string" || typeof audio.size !== "number" || audio.size === 0) {
    return Response.json({ error: "Missing or empty audio clip" }, { status: 400 });
  }
  if (audio.size > MAX_AUDIO_BYTES) {
    return Response.json({ error: "Audio clip exceeds 5 MB limit" }, { status: 413 });
  }

  const baseMime = (audio.type || "audio/webm").split(";")[0].trim() || "audio/webm";
  const ext = baseMime.includes("mp4")
    ? "mp4"
    : baseMime.includes("ogg")
      ? "ogg"
      : baseMime.includes("wav")
        ? "wav"
        : "webm";

  const contextRaw = formData.get("context");
  const safeContext =
    typeof contextRaw === "string" && contextRaw.trim()
      ? contextRaw.trim().slice(0, 200)
      : "القرآن الكريم";

  let lastStatus = 502;
  for (const provider of providers) {
    try {
      const outcome = await callProvider(provider, audio, baseMime, ext, safeContext);
      if (outcome.ok) {
        return Response.json({ ok: true, text: outcome.text, provider: provider.name });
      }
      lastStatus = outcome.status;
    } catch (err) {
      console.error(`[/api/tasmee/transcribe] ${provider.name} failed:`, err);
      lastStatus = 502;
    }
  }

  return Response.json(
    { error: errorMessageForStatus(lastStatus) },
    { status: lastStatus === 429 ? 429 : 502 }
  );
}
