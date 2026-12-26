/**
 * POST /api/tts — speak one sentence through the local TTS sidecar.
 *
 * The browser streams reply text sentence by sentence; each sentence is
 * enqueued here (the sidecar returns in ~10 ms) and spoken in order by a
 * single worker, so playback follows generation in realtime. Guards
 * mirror the chat route: loopback Host, local Origin, JSON body, 4000
 * char cap — then a thin forward to the sidecar, which revives itself
 * once if its port is dead (watchdog restart) before we report 503.
 */
import { jsonError, readJsonBody, requireLocalPost, requireLoopbackHost } from "@/lib/ollama";
import { say, validateSay } from "@/lib/tts";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request): Promise<Response> {
  const hostDenied = requireLoopbackHost(request);
  if (hostDenied) return hostDenied;
  const postDenied = requireLocalPost(request);
  if (postDenied) return postDenied;

  const body = await readJsonBody(request, 16 * 1024);
  if (!body.ok) return body.response;

  const checked = validateSay(body.value);
  if (!checked.ok) return jsonError(400, checked.error);

  const result = await say(checked.text);
  if (!result.ok) return jsonError(result.status, result.error);
  return Response.json({ ok: true, queued: result.queued }, { headers: NO_STORE });
}
