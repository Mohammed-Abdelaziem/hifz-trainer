import { getSessionUser } from "@/lib/server/auth";

export const dynamic = "force-dynamic";

const MAX_AUDIO_BYTES = 5 * 1024 * 1024; // 5 MB
const QURAN_STYLE_PROMPT = "بسم الله الرحمن الرحيم، تلاوة القرآن الكريم باللغة العربية الفصحى";

interface WhisperProvider {
  name: "groq" | "openai";
  endpoint: string;
  model: string;
  apiKey: string;
}

function resolveProvider(): WhisperProvider | null {
  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (groqKey) {
    return {
      name: "groq",
      endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
      model: "whisper-large-v3-turbo",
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
  const user = await getSessionUser();
  if (!user) {
    return Response.json({ error: "Sign in to use AI Whisper voice recognition" }, { status: 401 });
  }

  const provider = resolveProvider();
  if (!provider) {
    return Response.json(
      { error: "Whisper voice transcription is not configured (set GROQ_API_KEY)." },
      { status: 503 }
    );
  }

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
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

  const upstream = new FormData();
  upstream.append("file", audio, `recitation.${ext}`);
  upstream.append("model", provider.model);
  upstream.append("language", "ar");
  upstream.append("prompt", QURAN_STYLE_PROMPT);
  upstream.append("temperature", "0");
  upstream.append("response_format", "json");

  try {
    const res = await fetch(provider.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: upstream,
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error(`[/api/tasmee/transcribe] ${provider.name} HTTP ${res.status}:`, detail.slice(0, 300));
      return Response.json(
        { error: "Transcription service returned an error — please try again" },
        { status: res.status === 429 ? 429 : 502 }
      );
    }

    const data = (await res.json()) as { text?: string };
    const text = typeof data.text === "string" ? data.text.trim() : "";
    return Response.json({ ok: true, text, provider: provider.name });
  } catch (err) {
    console.error("[/api/tasmee/transcribe]", err);
    return Response.json({ error: "Could not reach transcription service" }, { status: 502 });
  }
}
