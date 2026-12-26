/**
 * GET /api/tts/health — is the sidecar still playing anything?
 *
 * The browser cannot hear the room: after the last sentence is POSTed,
 * VoiceSpeaker polls this route until the sidecar reports silence, and
 * only then settles the reply (mic back, status back to Listening).
 * Thin proxy to the sidecar's own /health; if the sidecar is dead the
 * answer is honest `busy: false` — nothing is speaking, which is the
 * state the caller asked about. Guards: loopback Host (GET, no body).
 */
import { jsonError, requireLoopbackHost } from "@/lib/ollama";
import { sidecarBase } from "@/lib/tts";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request): Promise<Response> {
  const hostDenied = requireLoopbackHost(request);
  if (hostDenied) return hostDenied;

  try {
    const res = await fetch(`${sidecarBase()}/health`, {
      signal: AbortSignal.timeout(1_500),
    });
    if (!res.ok) return jsonError(502, "The speech service looks unhealthy.");
    const body = (await res.json()) as Record<string, unknown>;
    return Response.json(body, { headers: NO_STORE });
  } catch {
    // A dead sidecar is a silent sidecar.
    return Response.json(
      { ok: false, busy: false, queued: 0 },
      { headers: NO_STORE },
    );
  }
}
