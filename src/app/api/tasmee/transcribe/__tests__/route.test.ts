// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/server/auth", () => ({
  getSessionUser: vi.fn(),
}));

import { GET, POST } from "../route";
import { getSessionUser } from "@/lib/server/auth";

describe("/api/tasmee/transcribe", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.HF_TOKEN;
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
  });

  it("GET reports unconfigured when no API key is set", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: false, provider: null });
  });

  it("GET reports groq when GROQ_API_KEY is set", async () => {
    process.env.GROQ_API_KEY = "gsk_test_123";
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: true, provider: "groq" });
  });

  it("POST returns 401 when unauthenticated", async () => {
    (getSessionUser as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const req = new Request("http://localhost/api/tasmee/transcribe", { method: "POST" });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("POST returns 503 when no provider is configured", async () => {
    (getSessionUser as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "u1" });
    const req = new Request("http://localhost/api/tasmee/transcribe", { method: "POST" });
    const res = await POST(req);
    expect(res.status).toBe(503);
  });

  it("POST transcribes audio via Groq and returns text", async () => {
    process.env.GROQ_API_KEY = "gsk_test_123";
    (getSessionUser as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "u1" });
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ text: "بسم الله الرحمن الرحيم" }), { status: 200 })
    );
    vi.stubGlobal("fetch", mockFetch);

    const form = new FormData();
    form.append("audio", new Blob(["fake-audio"], { type: "audio/webm" }), "clip.webm");
    const req = new Request("http://localhost/api/tasmee/transcribe", {
      method: "POST",
      body: form,
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      text: "بسم الله الرحمن الرحيم",
      provider: "groq",
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
  });

  it("POST drops high no_speech_prob breath segments to prevent false mistakes", async () => {
    process.env.GROQ_API_KEY = "gsk_test_123";
    (getSessionUser as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "u1" });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            text: "شكرا للمشاهدة",
            segments: [{ text: "شكرا للمشاهدة", no_speech_prob: 0.92 }],
          }),
          { status: 200 }
        )
      )
    );

    const form = new FormData();
    form.append("audio", new Blob(["breath"], { type: "audio/webm" }), "clip.webm");
    const req = new Request("http://localhost/api/tasmee/transcribe", {
      method: "POST",
      body: form,
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, text: "", provider: "groq" });
  });

  it("POST prioritizes Tarteel HF when HF_TOKEN is set and falls back to Groq on 503", async () => {
    process.env.HF_TOKEN = "hf_test_123";
    process.env.GROQ_API_KEY = "gsk_test_123";
    (getSessionUser as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "u1" });
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("Model loading", { status: 503 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ text: "الحمد لله رب العالمين" }), { status: 200 })
      );
    vi.stubGlobal("fetch", mockFetch);

    const form = new FormData();
    form.append("audio", new Blob(["audio-data"], { type: "audio/webm" }), "clip.webm");
    const req = new Request("http://localhost/api/tasmee/transcribe", {
      method: "POST",
      body: form,
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      text: "الحمد لله رب العالمين",
      provider: "groq",
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(String(mockFetch.mock.calls[0][0])).toContain("tarteel-ai/whisper-base-ar-quran");
    expect(mockFetch.mock.calls[1][0]).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
  });
});
