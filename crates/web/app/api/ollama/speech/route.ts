/**
 * POST /api/ollama/speech — text → streamed spoken audio (M15).
 *
 * The browser sends the next chunk of reply text; this route picks the
 * machine's speech-capable model (`capabilities` includes `"speech"` —
 * lfm3-audio on a stock setup), forwards it to Ollama's OpenAI-compatible
 * `/v1/audio/speech`, and pipes the audio straight back.
 *
 * Format: raw `pcm` is requested upstream on purpose. Ollama's WAV output
 * writes its header before the length is known (size fields hold the
 * maximum value), which every browser WAV parser then misreads; raw
 * 16-bit little-endian mono 24 kHz samples have no header to lie, and the
 * client streams them into a Web Audio worklet so playback starts while
 * Ollama is still generating. Guards mirror the chat route: loopback
 * Host, local Origin, JSON body, and the browser's abort signal wired
 * through so an interrupted reply stops upstream synthesis too.
 */
import {
  jsonError,
  ollamaFetch,
  readJsonBody,
  requireLocalPost,
  requireLoopbackHost,
  safeMessage,
} from "@/lib/ollama";

/** Ollama rejects `input` past 4,096 characters — stay under it. */
const MAX_INPUT = 4_000;

/** A voice name as `ollama show` lists it (letters, spaces, dashes). */
const VOICE_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{0,63}$/;

interface ForwardableSpeech {
  input: string;
  voice?: string;
}

function validateSpeech(value: unknown): ForwardableSpeech | string {
  if (typeof value !== "object" || value === null) {
    return "Send a JSON object with `text`.";
  }
  const body = value as { text?: unknown; voice?: unknown };
  if (typeof body.text !== "string" || body.text.trim().length === 0) {
    return "`text` must be a non-empty string.";
  }
  if (body.text.length > MAX_INPUT) {
    return `That passage is too long to speak (limit ${MAX_INPUT} characters).`;
  }
  if (
    body.voice !== undefined &&
    (typeof body.voice !== "string" || !VOICE_RE.test(body.voice))
  ) {
    return "`voice` must be a voice name like `female-american-english`.";
  }
  return {
    input: body.text,
    ...(body.voice !== undefined ? { voice: body.voice } : {}),
  };
}

/** The first installed model that can speak, or null. */
async function speechModel(): Promise<string | null> {
  const tags = await ollamaFetch("/api/tags", {}, 2000).catch(() => null);
  if (!tags?.ok) return null;
  const data = (await tags.json().catch(() => null)) as {
    models?: Array<{ name?: unknown; capabilities?: unknown }>;
  } | null;
  if (!data || !Array.isArray(data.models)) return null;
  for (const model of data.models) {
    if (
      typeof model.name === "string" &&
      Array.isArray(model.capabilities) &&
      model.capabilities.includes("speech")
    ) {
      return model.name;
    }
  }
  return null;
}

export async function POST(request: Request): Promise<Response> {
  const hostDenied = requireLoopbackHost(request);
  if (hostDenied) return hostDenied;
  const postDenied = requireLocalPost(request);
  if (postDenied) return postDenied;

  const body = await readJsonBody(request, 16 * 1024);
  if (!body.ok) return body.response;

  const validated = validateSpeech(body.value);
  if (typeof validated === "string") return jsonError(400, validated);

  const model = await speechModel();
  if (model === null) {
    return Response.json(
      {
        error: "No text-to-speech model is installed. Pull lfm3-audio to use voice.",
        setup: "speech",
      },
      { status: 409 },
    );
  }

  let upstream: Response;
  try {
    upstream = await ollamaFetch("/v1/audio/speech", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        input: validated.input,
        ...(validated.voice !== undefined ? { voice: validated.voice } : {}),
        response_format: "pcm",
      }),
      signal: request.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return new Response(null, { status: 499 });
    }
    return jsonError(503, "Ollama isn't running.");
  }

  if (!upstream.ok || !upstream.body) {
    return jsonError(502, await safeMessage(upstream));
  }
  return new Response(upstream.body, {
    headers: {
      "Content-Type": "audio/pcm",
      // The client decodes raw samples; nothing may compress or cache them.
      "Cache-Control": "no-store, no-transform",
      "X-Sample-Rate": "24000",
      "X-Sample-Format": "s16le-mono",
    },
  });
}
