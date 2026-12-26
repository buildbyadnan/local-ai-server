/**
 * POST /api/tts/start — make sure the local TTS sidecar is running.
 *
 * Called when a voice session opens (and by the self-heal path in
 * `/api/tts`): health-checks port 8477, and if it's down spawns
 * `services/tts/.venv/bin/python services/tts/server.py` detached — the
 * fixed-argv, no-shell pattern of `/api/ollama/start`, with the binary
 * resolved by walking up from this server's cwd. Reports honestly:
 * `ready: true` means speaking works now; `ready: false` means spawned
 * but not answering yet (the next `/say` polls again). 409 only when the
 * sidecar can't be started at all (not installed).
 *
 * Guard order: Host → Origin → body, before anything spawns.
 */
import { jsonError, readJsonBody, requireLocalPost, requireLoopbackHost } from "@/lib/ollama";
import { ensureSidecar } from "@/lib/tts";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request): Promise<Response> {
  const hostDenied = requireLoopbackHost(request);
  if (hostDenied) return hostDenied;
  const postDenied = requireLocalPost(request);
  if (postDenied) return postDenied;

  const body = await readJsonBody(request);
  if (!body.ok) return body.response;

  const result = await ensureSidecar();
  if (!result.ok) return jsonError(409, result.error);
  return Response.json({ ok: true, ready: result.ready }, { headers: NO_STORE });
}
