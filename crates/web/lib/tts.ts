/**
 * Client for the local TTS sidecar (`services/tts/server.py`, loopback
 * port 8477) plus the payload check its `/say` route repeats.
 *
 * SERVER-ONLY: imports `node:child_process` to spawn the sidecar. The
 * browser never touches this module — it talks to the `/api/tts*` routes,
 * which are thin wrappers around the helpers here.
 *
 * Self-healing: the sidecar's watchdog deliberately exits the process if
 * a synthesis ever wedges (espeak cannot be re-initialized in-process),
 * so any `/say` that hits a dead port revives the sidecar once and
 * retries before reporting failure. `/stop` never reports failure — if
 * nobody answers, nothing is speaking, which is exactly what stop means.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** Default port of the sidecar (`server.py`; `TTS_PORT` moves it). */
export const SIDECAR_PORT = 8477;

/** Ollama's input cap, mirrored by the sidecar — 4000 characters. */
export const MAX_TEXT = 4_000;

/** Base URL of the sidecar; both sides read the same `TTS_PORT`. */
export function sidecarBase(): string {
  const port = Number(process.env.TTS_PORT) || SIDECAR_PORT;
  return `http://127.0.0.1:${port}`;
}

/** Result of validating a `/api/tts` body. */
export type SayCheck = { ok: true; text: string } | { ok: false; error: string };

/** Validate and trim the `{ text }` body of a speak request. */
export function validateSay(value: unknown): SayCheck {
  if (typeof value !== "object" || value === null) {
    return { ok: false, error: "Send a JSON object with `text`." };
  }
  const text = (value as { text?: unknown }).text;
  if (typeof text !== "string" || text.trim().length === 0) {
    return { ok: false, error: "`text` must be a non-empty string." };
  }
  if (text.length > MAX_TEXT) {
    return { ok: false, error: `That passage is too long to speak (limit ${MAX_TEXT} characters).` };
  }
  return { ok: true, text: text.trim() };
}

/**
 * Locate the sidecar's interpreter and script by walking up from `from`
 * (the Next server's cwd) until `services/tts/server.py` and its `.venv`
 * python both exist. Returns null when the sidecar isn't installed.
 */
export function findSidecar(from: string = process.cwd()): { python: string; script: string } | null {
  let dir = from;
  for (let i = 0; i < 6; i++) {
    const script = join(dir, "services", "tts", "server.py");
    const python = join(dir, "services", "tts", ".venv", "bin", "python");
    if (existsSync(script) && existsSync(python)) return { python, script };
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Is the sidecar answering `/health` right now? */
export async function sidecarHealth(timeoutMs = 1_500): Promise<boolean> {
  try {
    const res = await fetch(`${sidecarBase()}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: unknown };
    return body.ok === true;
  } catch {
    return false;
  }
}

/** Outcome of `ensureSidecar`: ready, spawned-but-still-coming-up, or impossible. */
export type EnsureResult = { ok: true; ready: boolean } | { ok: false; error: string };

const INSTALL_HINT =
  "The speech service isn't installed. Run: " +
  "cd services/tts && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt";

/**
 * Health-check the sidecar; spawn it (detached, fixed argv, no shell) if
 * it's down, then poll `/health` for up to five seconds. `ready: false`
 * means we spawned it but it hasn't answered yet — the caller's next
 * `/say` will poll again via the retry path.
 */
export async function ensureSidecar(): Promise<EnsureResult> {
  if (await sidecarHealth()) return { ok: true, ready: true };

  const bin = findSidecar();
  if (!bin) return { ok: false, error: INSTALL_HINT };
  try {
    // turbopackIgnore: the sidecar path is resolved at runtime by
    // walking up from this server's cwd — it must not be traced into
    // the build output (the app spawns it detached, from its own venv).
    const child = spawn(/*turbopackIgnore: true*/ bin.python, [bin.script], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.on("error", () => {}); // a late spawn failure surfaces as health timeouts
    child.unref();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Couldn't start the speech service." };
  }

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await sidecarHealth(750)) return { ok: true, ready: true };
    await new Promise((resolve) => setTimeout(resolve, 125));
  }
  return { ok: true, ready: false };
}

/** Outcome of speaking one sentence. */
export type SayOutcome = { ok: true; queued: number } | { ok: false; status: number; error: string };

/**
 * Enqueue one sentence on the sidecar. If the port is dead the sidecar is
 * revived once (see the module comment) and the say retried exactly once;
 * only a second failure — or a rejection of the text itself — is reported.
 */
export async function say(text: string): Promise<SayOutcome> {
  const post = () =>
    fetch(`${sidecarBase()}/say`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10_000),
    });

  let res: Response;
  try {
    res = await post();
  } catch {
    const ensured = await ensureSidecar();
    if (!ensured.ok) return { ok: false, status: 503, error: ensured.error };
    if (!ensured.ready) return { ok: false, status: 503, error: "The speech service is starting up — try again." };
    try {
      res = await post();
    } catch {
      return { ok: false, status: 503, error: "The speech service isn't responding." };
    }
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, status: res.status, error: body?.error ?? "The speech service rejected that text." };
  }
  const body = (await res.json().catch(() => ({}))) as { queued?: number };
  return { ok: true, queued: typeof body.queued === "number" ? body.queued : 0 };
}

/**
 * Cut off whatever is speaking and clear the queue. Never fails: if the
 * sidecar is unreachable there is nothing speaking, so the requested
 * end state already holds.
 */
export async function stop(): Promise<void> {
  try {
    await fetch(`${sidecarBase()}/stop`, { method: "POST", signal: AbortSignal.timeout(5_000) });
  } catch {
    // Nothing to stop.
  }
}
