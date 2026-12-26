/**
 * POST /api/tts/stop — cut off speech and clear the queue.
 *
 * The interruption path (Stop button, mute, session end): the sidecar
 * terminates its player process and drops pending sentences in ~10 ms.
 * Always 200 — if the sidecar is unreachable nothing is speaking, which
 * is precisely the state this request asks for. Guards: loopback Host +
 * Origin (no body, so the origin-only guard applies, same as DELETE).
 */
import { requireLocalOrigin, requireLoopbackHost } from "@/lib/ollama";
import { stop } from "@/lib/tts";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request): Promise<Response> {
  const hostDenied = requireLoopbackHost(request);
  if (hostDenied) return hostDenied;
  const originDenied = requireLocalOrigin(request);
  if (originDenied) return originDenied;

  await stop();
  return Response.json({ ok: true }, { headers: NO_STORE });
}
