import { getSessionUser } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const preferredRegion = "iad1";

const MAX_AUDIO_BYTES = 5 * 1024 * 1024; // 5 MB
const NO_SPEECH_CUTOFF = 0.78;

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
  name: "tarteel-hf" | "groq" | "openai";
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

function resolveProvider(): WhisperProvider | null {
  const hfToken = process.env.HF_TOKEN?.trim();
  if (hfToken) {
    return {
      name: "tarteel-hf",
      endpoint:
        "https://router.huggingface.co/hf-inference/models/tarteel-ai/whisper-base-ar-quran",
      model: "tarteel-ai/whisper-base-ar-quran",
      apiKey: hfToken,
    };
  }
  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (groqKey) {
    return {
      name: "groq",
      endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
      // Full whisper-large-v3 has significantly better Classical Arabic / Quran
      // accuracy than the pruned turbo variant while still running sub-second on Groq.
      model: "whisper-large-v3",
      apiKey: groqKey,
    };
  }
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    return {
      name: "openai",
      endpoint: "https://api.openai.com/v1/audio/transcriptions",
      model: "whisper-1",
      apiKey: openaiKey,
    };
  }
  return null;
}

function cleanWhisperText(data: WhisperVerboseResponse): string {
  // If verbose segments are present, drop segments that are almost certainly
  // breath/background noise rather than speech.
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

/** Reports whether server-side Whisper transcription is configured. */
export async function GET() {
  const provider = resolveProvider();
  return Response.json({
    configured: provider !== null,
    provider: provider?.name ?? null,
  });
}

/**
 * Transcribes a recorded Arabic recitation clip via Groq or OpenAI Whisper.
 * Works in every browser (Brave, Firefox, Safari, Chrome, Edge, mobile) via
 * standard MediaRecorder without depending on Google's Web Speech API.
 */
export async function POST(req: Request) {
  const provider = resolveProvider();

  // Overlap session verification with multipart parsing to shave latency off
  // every recitation chunk.
  const [user, formData] = await Promise.all([
    getSessionUser(),
    req.formData().catch(() => null),
  ]);

  if (!user) {
    return Response.json({ error: "Sign in to use AI Whisper voice recognition" }, { status: 401 });
  }
  if (!provider) {
    return Response.json(
      { error: "Whisper voice transcription is not configured (set GROQ_API_KEY)." },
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

  const mime = audio.type || "audio/webm";
  const ext = mime.includes("mp4") ? "mp4" : mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : "webm";

  const contextRaw = formData.get("context");
  const safeContext =
    typeof contextRaw === "string" && contextRaw.trim()
      ? contextRaw.trim().slice(0, 200)
      : "القرآن الكريم";

  try {
    let res: Response;
    if (provider.name === "tarteel-hf") {
      // HuggingFace Inference API accepts raw audio bytes directly
      const audioBytes = await audio.arrayBuffer();
      res = await fetch(provider.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          "Content-Type": mime,
        },
        body: audioBytes,
        signal: AbortSignal.timeout(15_000),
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
      return Response.json(
        { error: "Transcription service returned an error — please try again" },
        { status: res.status === 429 ? 429 : 502 }
      );
    }

    const data = (await res.json()) as WhisperVerboseResponse;
    const text = cleanWhisperText(data);
    return Response.json({ ok: true, text, provider: provider.name });
  } catch (err) {
    console.error("[/api/tasmee/transcribe]", err);
    return Response.json({ error: "Could not reach transcription service" }, { status: 502 });
  }
}
