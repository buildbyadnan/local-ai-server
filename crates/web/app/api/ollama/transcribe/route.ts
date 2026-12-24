/**
 * POST /api/ollama/transcribe — microphone recording → text (M15).
 *
 * The browser records a short WAV (16 kHz mono, ≤ 8 MB) and posts it as
 * multipart/form-data. This route picks the machine's audio-capable model
 * (`capabilities` includes `"audio"` — lfm3-audio on a stock setup),
 * forwards the recording to Ollama's OpenAI-compatible
 * `/v1/audio/transcriptions`, and returns `{ text, model }`.
 *
 * The model is chosen server-side from the installed list — the client can
 * pin one with `X-Voice-Model`, but only to a model that is *installed and
 * audio-capable*, so a crafted request can never point the recording at an
 * arbitrary tag. Guards mirror the chat route: loopback Host, local
 * Origin, multipart content type, byte cap, and the browser's abort signal
 * wired through so a cancelled utterance stops upstream work too.
 */
import {
  isValidTag,
  jsonError,
  ollamaFetch,
  readRawBody,
  requireLoopbackHost,
  requireLocalUpload,
  safeMessage,
} from "@/lib/ollama";

const MAX_AUDIO_BYTES = 8 * 1024 * 1024; // 60 s of 16 kHz mono is ~2 MB; generous

/**
 * Pin the spoken language. Without it Ollama lets the model *detect*
 * the language per clip — and a one-second phrase of room tone or a
 * cut-off word routinely comes back in the wrong language, which is
 * what "transcription is gibberish" looks like. The prompt steers the
 * model to verbatim output instead of a paraphrase or a translation.
 */
const LANGUAGE = "en";
const PROMPT =
  "Transcribe this speech exactly as spoken, word for word, in English. " +
  "Output only the spoken words — no translation, no commentary, no labels.";

/** One `/api/tags` model entry — only what model selection needs. */
interface TagModel {
  name?: unknown;
  capabilities?: unknown;
}

async function audioModels(): Promise<string[]> {
  const tags = await ollamaFetch("/api/tags", {}, 2000).catch(() => null);
  if (!tags?.ok) return [];
  const data = (await tags.json().catch(() => null)) as {
    models?: TagModel[];
  } | null;
  if (!data || !Array.isArray(data.models)) return [];
  return data.models.flatMap((model) =>
    typeof model.name === "string" &&
    Array.isArray(model.capabilities) &&
    model.capabilities.includes("audio")
      ? [model.name]
      : [],
  );
}

export async function POST(request: Request): Promise<Response> {
  const hostDenied = requireLoopbackHost(request);
  if (hostDenied) return hostDenied;
  const uploadDenied = requireLocalUpload(request);
  if (uploadDenied) return uploadDenied;

  const body = await readRawBody(request, MAX_AUDIO_BYTES);
  if (!body.ok) return body.response;

  let form: FormData;
  try {
    form = await new Request(
      "http://loopback/upload",
      {
        method: "POST",
        headers: {
          "Content-Type": request.headers.get("content-type") ?? "multipart/form-data",
        },
        body: body.bytes as unknown as BodyInit,
      },
    ).formData();
  } catch {
    return jsonError(400, "The recording upload isn't valid multipart data.");
  }
  const file = form.get("file");
  if (!(file instanceof Blob) || file.size === 0) {
    return jsonError(400, "Send the recording as a `file` part.");
  }

  const audio = await audioModels();
  if (audio.length === 0) {
    return Response.json(
      {
        error: "No speech-to-text model is installed. Pull lfm3-audio to use voice.",
        setup: "audio",
      },
      { status: 409 },
    );
  }

  const requested = request.headers.get("x-voice-model");
  let model = audio[0];
  if (requested !== null) {
    if (!isValidTag(requested) || !audio.includes(requested)) {
      return jsonError(400, "That model can't transcribe audio on this machine.");
    }
    model = requested;
  }

  // Rebuilt, validated multipart — only the fields this endpoint defines.
  const upstream = new FormData();
  upstream.set("model", model);
  upstream.set("response_format", "json");
  upstream.set("language", LANGUAGE);
  upstream.set("prompt", PROMPT);
  upstream.set("file", file, "utterance.wav");

  let response: Response;
  try {
    response = await ollamaFetch("/v1/audio/transcriptions", {
      method: "POST",
      body: upstream,
      signal: request.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return new Response(null, { status: 499 });
    }
    return jsonError(503, "Ollama isn't running.");
  }

  if (!response.ok) {
    return jsonError(502, await safeMessage(response));
  }
  const data = (await response.json().catch(() => null)) as {
    text?: unknown;
  } | null;
  if (!data || typeof data.text !== "string") {
    return jsonError(502, "The transcription came back malformed.");
  }
  return Response.json(
    { text: data.text, model },
    { headers: { "Cache-Control": "no-store" } },
  );
}
