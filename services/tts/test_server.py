"""Sidecar tests: FIFO order, stop semantics, health, validation, restart.

Audio never touches a real device here — each test injects a fake player
(a shell script that logs the WAV it was handed) through ``TTS_PLAYER``'s
test-facing constructor argument, so assertions are about queue behavior,
not about hearing anything.
"""
from __future__ import annotations

import time

import pytest
from fastapi.testclient import TestClient

from server import RATE, Speaker, create_app

FAKE_PLAYER = """#!/bin/sh
printf '%s\\n' "$(basename "$1")" >> "$TTS_TEST_LOG"
sleep "$TTS_FAKE_PLAY_S"
"""


@pytest.fixture()
def log_path(tmp_path, monkeypatch):
    path = tmp_path / "played.log"
    monkeypatch.setenv("TTS_TEST_LOG", str(path))
    monkeypatch.setenv("TTS_FAKE_PLAY_S", "0.05")
    player = tmp_path / "fake-player.sh"
    player.write_text(FAKE_PLAYER)
    player.chmod(0o755)
    return path


@pytest.fixture()
def client(log_path, monkeypatch):
    monkeypatch.setenv("TTS_PLAYER", str(log_path.parent / "fake-player.sh"))
    speaker = Speaker(player=[str(log_path.parent / "fake-player.sh")])
    with TestClient(create_app(speaker)) as test_client:
        yield test_client


def wait_for_lines(log_path, count, timeout=10.0):
    deadline = time.monotonic() + timeout
    lines: list[str] = []
    while time.monotonic() < deadline:
        if log_path.exists():
            lines = log_path.read_text().splitlines()
            if len(lines) >= count:
                return lines
        time.sleep(0.02)
    raise AssertionError(f"expected {count} played lines, got {lines!r}")


def test_health_reports_ready(client):
    body = client.get("/health").json()
    assert body["ok"] is True
    assert body["rate"] == RATE
    assert body["queued"] == 0
    assert body["busy"] is False


def test_sentences_play_in_enqueue_order(client, log_path):
    for i in range(3):
        reply = client.post("/say", json={"text": f"Sentence number {i}."})
        assert reply.status_code == 200
        assert reply.json()["ok"] is True
        assert reply.json()["queued"] >= 1  # depth at enqueue; worker may pop at once

    lines = wait_for_lines(log_path, 3)
    # The WAV name carries the enqueue sequence — out-of-order playback
    # would show up as a non-monotonic sequence here.
    assert lines == ["tts-000001.wav", "tts-000002.wav", "tts-000003.wav"]
    # The player logs before it finishes; give the last one time to exit.
    deadline = time.monotonic() + 5
    while client.get("/health").json()["busy"] and time.monotonic() < deadline:
        time.sleep(0.02)
    assert client.get("/health").json()["busy"] is False


def test_stop_kills_playback_and_clears_queue(client, log_path, monkeypatch):
    monkeypatch.setenv("TTS_FAKE_PLAY_S", "30")  # first sentence "plays" for 30 s
    assert client.post("/say", json={"text": "The one that gets interrupted."}).status_code == 200
    wait_for_lines(log_path, 1)  # playback has started

    # The worker has already popped the first sentence (it is the one
    # playing), so these two sit in the queue at depths 1 and 2.
    assert client.post("/say", json={"text": "Never spoken one."}).json()["queued"] == 1
    assert client.post("/say", json={"text": "Never spoken two."}).json()["queued"] == 2

    stopped = client.post("/stop")
    assert stopped.status_code == 200
    assert stopped.json() == {"ok": True}

    # The in-flight player dies and the queue never drains into playback.
    time.sleep(0.4)
    assert log_path.read_text().splitlines() == ["tts-000001.wav"]
    health = client.get("/health").json()
    assert health["queued"] == 0
    assert health["busy"] is False

    # The speaker is immediately reusable after a stop.
    monkeypatch.setenv("TTS_FAKE_PLAY_S", "0.05")
    assert client.post("/say", json={"text": "Speaks again after stop."}).status_code == 200
    lines = wait_for_lines(log_path, 2)
    assert lines[1] == "tts-000004.wav"


def test_stop_while_idle_is_a_noop(client):
    assert client.post("/stop").json() == {"ok": True}
    assert client.get("/health").json()["queued"] == 0


@pytest.mark.parametrize(
    "payload",
    [
        {},  # missing text
        {"text": ""},  # empty
        {"text": "   "},  # whitespace only
        {"text": 42},  # wrong type
        {"text": "x" * 4001},  # over the cap
    ],
)
def test_say_rejects_bad_bodies(client, payload):
    assert client.post("/say", json=payload).status_code == 400


def test_say_rejects_non_json(client):
    reply = client.post(
        "/say",
        content="not json",
        headers={"Content-Type": "application/json"},
    )
    assert reply.status_code == 400


def test_speaker_restarts_cleanly(log_path):
    """close() then a fresh Speaker works — the app-level restart path."""
    player = [str(log_path.parent / "fake-player.sh")]

    first = Speaker(player=player)
    with TestClient(create_app(first)):
        pass  # lifespan start + close on exit

    second = Speaker(player=player)
    with TestClient(create_app(second)) as client:
        assert client.post("/say", json={"text": "Fresh speaker after restart."}).status_code == 200
        assert wait_for_lines(log_path, 1) == ["tts-000001.wav"]
        assert client.get("/health").json()["ok"] is True
