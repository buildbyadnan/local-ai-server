"""Local text-to-speech sidecar — speaks reply sentences while they stream.

One process, one worker thread, nothing leaves the machine:

    POST /say   {"text": "..."}   enqueue one sentence, return immediately
    POST /stop                    kill current speech + clear the queue
    GET  /health                  {ok, busy, queued, rate, player}

Why this shape (learned the hard way, do not "simplify" it back):

* pyttsx3's Linux driver plays each utterance *inside* the espeak
  synthesis callback via ``os.system("aplay ...")``. That blocks
  ``stop()`` mid-sentence (Cancel waits on the callback, which waits on
  aplay), and aplay's raw ALSA/dmix path fights PipeWire for the sound
  card (``Device or resource busy``). So we never let pyttsx3 touch an
  audio device: ``save_to_file`` synthesizes a temp WAV (pure CPU,
  ~10 ms/sentence) and a ``pw-play`` subprocess — PipeWire-native and
  killable with a single SIGTERM — plays it. ``stop()`` is therefore
  instant: terminate the player, clear the queue, bump the generation
  so an in-flight synthesis is discarded instead of played.

* espeak cannot be re-initialized inside a running process (pyttsx3's
  own driver keeps a class-level "already initialized" flag for it), so
  a wedged synthesis is not recoverable by recreating the engine here.
  The watchdog exits the process instead; the Next.js side health-checks
  the port and respawns us (``/api/tts/start``), which is a clean slate.

* Single worker + deque means sentences play strictly FIFO — the order
  the browser streamed them in.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import shlex
import shutil
import subprocess
import tempfile
import threading
import time
import wave
from collections import deque
from contextlib import asynccontextmanager
from typing import Any

import pyttsx3
import uvicorn
from fastapi import FastAPI, Request, Response

HOST = "127.0.0.1"
PORT = 8477
RATE = 165  # words per minute — the rate from the reference script tts.py
MAX_TEXT = 4_000  # characters per /say (mirrors the old speech route's cap)
SYNTH_STALL_S = 15.0  # synthesis slower than this means espeak wedged → exit + respawn
PLAY_SLACK_S = 10.0  # extra seconds allowed past the WAV's own duration

log = logging.getLogger("tts")


def resolve_player() -> list[str]:
    """Player argv prefix — PipeWire first (it owns the device here), ALSA fallback."""
    override = os.environ.get("TTS_PLAYER")
    if override:
        return shlex.split(override)
    if shutil.which("pw-play"):
        return ["pw-play"]
    if shutil.which("aplay"):
        return ["aplay", "-q"]
    raise RuntimeError("No audio player found (need pw-play or aplay).")


def _wav_seconds(path: str) -> float | None:
    """Duration of a WAV, or None if unreadable (caller waits unbounded)."""
    try:
        with wave.open(path, "rb") as w:
            rate = w.getframerate()
            return w.getnframes() / rate if rate else None
    except (wave.Error, OSError):
        return None


class Speaker:
    """FIFO sentence speaker: one worker thread owns engine and player."""

    def __init__(self, player: list[str], rate: int = RATE, tmpdir: str | None = None) -> None:
        self._player = player
        self._rate = rate
        self._cond = threading.Condition()
        self._queue: deque[tuple[int, str]] = deque()  # (sequence, text)
        self._next_seq = 0
        self._generation = 0  # bumped by stop(): in-flight work is discarded
        self._proc: subprocess.Popen | None = None
        self._phase = "idle"  # idle | synth | play (only the worker writes it)
        self._phase_since = time.monotonic()
        self._closed = False
        self._started = False
        self._tmpdir = tmpdir or tempfile.mkdtemp(prefix="tts-sidecar-")
        self._worker = threading.Thread(target=self._run, name="tts-worker", daemon=True)
        self._watchdog = threading.Thread(target=self._watch, name="tts-watchdog", daemon=True)

    # -- public API (called from FastAPI worker threads) -------------------

    def start(self) -> None:
        with self._cond:
            if self._started or self._closed:
                return
            self._started = True
        self._worker.start()
        self._watchdog.start()

    def say(self, text: str) -> int:
        """Enqueue a sentence; returns the queue depth after enqueueing."""
        with self._cond:
            if self._closed:
                raise RuntimeError("speaker is closed")
            self._next_seq += 1
            self._queue.append((self._next_seq, text))
            depth = len(self._queue)
            self._cond.notify()
        return depth

    def stop(self) -> None:
        """Kill current speech and drop everything queued. Returns at once."""
        with self._cond:
            self._generation += 1
            self._queue.clear()
            proc = self._proc
        if proc is not None and proc.poll() is None:
            proc.terminate()  # SIGTERM: pw-play exits immediately

    def snapshot(self) -> dict[str, Any]:
        with self._cond:
            return {
                "busy": self._phase != "idle" or bool(self._queue),
                "queued": len(self._queue),
                "rate": self._rate,
                "player": self._player[0],
            }

    def close(self, timeout: float = 5.0) -> None:
        with self._cond:
            if self._closed:
                return
            self._closed = True
            self._generation += 1
            self._queue.clear()
            proc = self._proc
            self._cond.notify_all()
        if proc is not None and proc.poll() is None:
            proc.terminate()
        self._worker.join(timeout)
        shutil.rmtree(self._tmpdir, ignore_errors=True)

    # -- worker ------------------------------------------------------------

    def _set_phase(self, phase: str) -> None:
        self._phase = phase
        self._phase_since = time.monotonic()

    def _run(self) -> None:
        try:
            engine = pyttsx3.init()
            engine.setProperty("rate", self._rate)
        except Exception:
            log.exception("could not initialize the speech engine")
            os._exit(1)  # nothing can speak without an engine; respawn is the fix
        log.info("engine ready (rate %d wpm, player %s)", self._rate, self._player[0])

        while True:
            with self._cond:
                while not self._queue and not self._closed:
                    self._cond.wait()
                if self._closed:
                    return
                seq, text = self._queue.popleft()
                generation = self._generation
                self._set_phase("synth")

            path = os.path.join(self._tmpdir, f"tts-{seq:06d}.wav")
            try:
                engine.save_to_file(text, path)
                engine.runAndWait()
            except Exception:
                log.exception("synthesis failed for sentence #%d", seq)

            proc: subprocess.Popen | None = None
            with self._cond:
                # stop() may have arrived during synthesis — discard, don't play.
                if generation == self._generation and os.path.exists(path):
                    try:
                        proc = subprocess.Popen([*self._player, path])
                        self._proc = proc
                        self._set_phase("play")
                    except OSError:
                        log.exception("could not start the audio player")
                        self._proc = None

            if proc is not None:
                seconds = _wav_seconds(path)
                try:
                    # Bounded when we know the duration so a wedged player
                    # cannot stall the queue forever; unbounded only when the
                    # WAV is unreadable (a player that rejects it exits anyway).
                    proc.wait(timeout=None if seconds is None else seconds + PLAY_SLACK_S)
                except subprocess.TimeoutExpired:
                    log.warning("player overran the WAV duration; killing it")
                    proc.kill()
                    proc.wait()
                with self._cond:
                    if self._proc is proc:
                        self._proc = None

            try:
                os.unlink(path)
            except OSError:
                pass
            with self._cond:
                self._set_phase("idle")

    # -- watchdog ----------------------------------------------------------

    def _watch(self) -> None:
        """espeak can't be re-created in-process; a wedged synth means exit + respawn."""
        while True:
            time.sleep(1.0)
            with self._cond:
                phase, since, closed = self._phase, self._phase_since, self._closed
            if closed:
                return
            if phase == "synth" and time.monotonic() - since > SYNTH_STALL_S:
                log.critical("synthesis stalled for %.0fs; exiting for respawn", time.monotonic() - since)
                os._exit(1)


def _error(status: int, message: str) -> Response:
    return Response(
        content=json.dumps({"error": message}),
        status_code=status,
        media_type="application/json",
    )


def create_app(speaker: Speaker) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_: FastAPI):
        speaker.start()
        yield
        speaker.close()

    app = FastAPI(title="local-tts", lifespan=lifespan)

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"ok": True, **speaker.snapshot()}

    @app.post("/say", response_model=None)  # returns a Response on rejection, a dict on success
    async def say(request: Request) -> Response | dict[str, Any]:
        try:
            body = await request.json()
        except Exception:
            return _error(400, "Send a JSON object with `text`.")
        if not isinstance(body, dict):
            return _error(400, "Send a JSON object with `text`.")
        text = body.get("text")
        if not isinstance(text, str) or not text.strip():
            return _error(400, "`text` must be a non-empty string.")
        if len(text) > MAX_TEXT:
            return _error(400, f"That passage is too long (limit {MAX_TEXT} characters).")
        return {"ok": True, "queued": speaker.say(text.strip())}

    @app.post("/stop")
    def stop() -> dict[str, Any]:
        speaker.stop()
        return {"ok": True}

    return app


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    parser = argparse.ArgumentParser(description="Local TTS sidecar (pyttsx3/espeak → pw-play)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("TTS_PORT", PORT)))
    args = parser.parse_args()

    speaker = Speaker(player=resolve_player())
    app = create_app(speaker)
    log.info("listening on http://%s:%d", HOST, args.port)
    uvicorn.run(app, host=HOST, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
