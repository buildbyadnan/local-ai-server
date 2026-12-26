import { describe, expect, it, vi } from "vitest";
import { Transcriber, VoiceSpeaker, findSentenceCut } from "@/lib/voice";

describe("Transcriber", () => {
  it("finish() settles an utterance that had nothing to transcribe", async () => {
    const onSettled = vi.fn();
    const transcriber = new Transcriber({
      onText: vi.fn(),
      onSettled,
      onError: vi.fn(),
    });
    transcriber.finish();
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
    // Settling is one-shot: a second finish() must not re-send.
    transcriber.finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("stop() silences an in-flight transcription (no late send)", async () => {
    let release: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const onText = vi.fn();
      const onSettled = vi.fn();
      const transcriber = new Transcriber({
        onText,
        onSettled,
        onError: vi.fn(),
      });
      transcriber.submit(new Float32Array(1600), true);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      transcriber.stop(); // user ended the session mid-transcription
      release?.(
        new Response(JSON.stringify({ text: "too late" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onText).not.toHaveBeenCalled(); // draft stays untouched
      expect(onSettled).not.toHaveBeenCalled(); // nothing auto-sends
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports a failed transcription through onError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500 })),
    );
    try {
      const onError = vi.fn();
      const onSettled = vi.fn();
      const transcriber = new Transcriber({
        onText: vi.fn(),
        onSettled,
        onError,
      });
      transcriber.submit(new Float32Array(1600), true);
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(onSettled).toHaveBeenCalledTimes(1); // the utterance still ends
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("findSentenceCut", () => {
  it("cuts just past the last complete sentence", () => {
    expect(findSentenceCut("Hello there. More")).toBe("Hello there. ".length);
    expect(findSentenceCut("One. Two. Three. tail")).toBe(
      "One. Two. Three. ".length,
    );
  });

  it("returns 0 while no sentence is complete", () => {
    expect(findSentenceCut("")).toBe(0);
    expect(findSentenceCut("just a half")).toBe(0);
    // A terminal mark at the very end needs the following whitespace.
    expect(findSentenceCut("Done.")).toBe(0);
  });

  it("keeps closing quotes and brackets with the sentence", () => {
    expect(findSentenceCut('He said "hi." Then he left. x')).toBe(
      'He said "hi." Then he left. '.length,
    );
    expect(findSentenceCut("Really?! Sure. next")).toBe(
      "Really?! Sure. ".length,
    );
  });
});

/* ── VoiceSpeaker: streaming sentences to the /api/tts routes ───────── */

type SpeakerHarness = {
  speaker: VoiceSpeaker;
  onPhase: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
  /** Texts POSTed to /api/tts, in dispatch order. */
  says: string[];
  /** How often /api/tts/stop was hit. */
  stops: () => number;
  /** How often /api/tts/health was polled. */
  health: () => number;
  /** What the sidecar's /health reports as busy. */
  busy: { value: boolean };
  /** Hang the next say POST until the test releases it. */
  hangNextSay: () => void;
  releaseSays: () => void;
  /** Make the next say POST answer 503 (the route's give-up response). */
  failNextSay: () => void;
};

/**
 * Route the speaker's three fetches like the Next app does: /api/tts
 * records the sentence, /api/tts/health reports `busy.value`, and
 * /api/tts/stop counts. The reply body of a say can be failed or hung
 * per test.
 */
function setupSpeaker(): SpeakerHarness {
  const onPhase = vi.fn();
  const onError = vi.fn();
  const says: string[] = [];
  const busy = { value: false };
  let stops = 0;
  let health = 0;
  let failNext = 0;
  const held: Array<() => void> = [];
  let hang = false;

  const fetchMock = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
    if (url === "/api/tts/health") {
      health += 1;
      return Promise.resolve(
        Response.json({ ok: true, busy: busy.value, queued: 0 }),
      );
    }
    if (url === "/api/tts/stop") {
      stops += 1;
      return Promise.resolve(Response.json({ ok: true }));
    }
    if (url === "/api/tts" && init?.method === "POST") {
      const { text } = JSON.parse(String(init.body)) as { text: string };
      says.push(text);
      if (hang) {
        hang = false;
        return new Promise<Response>((resolve) => {
          held.push(() => resolve(Response.json({ ok: true, queued: 1 })));
        });
      }
      if (failNext > 0) {
        failNext -= 1;
        return Promise.resolve(
          Response.json({ error: "The speech service is down." }, { status: 503 }),
        );
      }
      return Promise.resolve(Response.json({ ok: true, queued: says.length }));
    }
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  });
  vi.stubGlobal("fetch", fetchMock);

  const speaker = new VoiceSpeaker({ onPhase, onError });
  return {
    speaker,
    onPhase,
    onError,
    says,
    stops: () => stops,
    health: () => health,
    busy,
    hangNextSay: () => {
      hang = true;
    },
    releaseSays: () => {
      for (const release of held.splice(0)) release();
    },
    failNextSay: () => {
      failNext = 1;
    },
  };
}

describe("VoiceSpeaker streaming", () => {
  it("speaks each completed sentence the moment it exists", () => {
    const { speaker, onPhase, says } = setupSpeaker();
    try {
      expect(speaker.busy).toBe(false);

      speaker.push("Hello there. ");
      // Dispatched synchronously: POST /api/tts already happened.
      expect(says).toEqual(["Hello there."]);
      expect(speaker.busy).toBe(true);
      expect(onPhase.mock.calls.map(([p]) => p)).toEqual([
        "thinking",
        "replying",
      ]);

      speaker.push("More text without an end");
      expect(says).toHaveLength(1); // incomplete — nothing to say yet
      expect(speaker.busy).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("flush() speaks the tail when the reply ends", async () => {
    const { speaker, says } = setupSpeaker();
    try {
      speaker.push("Half a sentence");
      expect(says).toHaveLength(0);
      speaker.flush();
      await vi.waitFor(() => expect(says).toEqual(["Half a sentence"]));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("posts sentences strictly in order, one at a time", async () => {
    const { speaker, says, onPhase } = setupSpeaker();
    try {
      speaker.push("First sentence. Second sentence. Third sentence. ");
      expect(says).toEqual(["First sentence. Second sentence. Third sentence."]);
      speaker.push(" And the fourth one arrives later. ");
      await vi.waitFor(() => expect(says).toHaveLength(2));
      expect(says[1]).toContain("fourth");
      // Never idle between sentences of one reply.
      expect(onPhase.mock.calls.map(([p]) => p)).toEqual([
        "thinking",
        "replying",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not poll health until the whole reply is posted", async () => {
    const { speaker, health, says } = setupSpeaker();
    try {
      speaker.push("One sentence. ");
      expect(says).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(health()).toBe(0); // playback pacing is the sidecar's job
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays replying until the sidecar reports silence, then settles", async () => {
    const { speaker, onPhase, busy, health } = setupSpeaker();
    try {
      speaker.push("A sentence that plays for a while. ");
      speaker.flush();
      busy.value = true; // the sidecar is still speaking
      await vi.waitFor(() => expect(health()).toBeGreaterThanOrEqual(1));
      expect(speaker.busy).toBe(true);
      expect(onPhase.mock.calls.map(([p]) => p)).toEqual([
        "thinking",
        "replying",
      ]);

      busy.value = false; // playback finished
      await vi.waitFor(() => expect(speaker.busy).toBe(false), {
        timeout: 3_000,
      });
      expect(onPhase).toHaveBeenLastCalledWith("idle");
      expect(onPhase).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("an empty or code-only reply still settles (nothing to say)", async () => {
    const { speaker, onPhase, says } = setupSpeaker();
    try {
      speaker.push("```js\nonly code\n```");
      speaker.flush();
      expect(says).toHaveLength(0); // stripped text is never POSTed
      await vi.waitFor(() => expect(speaker.busy).toBe(false));
      expect(onPhase).toHaveBeenLastCalledWith("idle");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("VoiceSpeaker interruption", () => {
  it("stop() settles at once, cuts the sidecar, and sends nothing more", () => {
    const { speaker, onPhase, says, stops } = setupSpeaker();
    try {
      speaker.push("One. Two. Three. ");
      expect(says).toHaveLength(1);

      speaker.stop();
      expect(speaker.busy).toBe(false);
      expect(onPhase).toHaveBeenLastCalledWith("idle");
      expect(stops()).toBeGreaterThanOrEqual(1); // immediate /stop

      speaker.flush(); // the stream's finally, after an interrupt
      expect(says).toHaveLength(1);
      expect(stops()).toBe(1); // flush after stop is a no-op
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stop() during an in-flight POST drops the queued sentences", async () => {
    const { speaker, says, stops, hangNextSay, releaseSays } = setupSpeaker();
    try {
      hangNextSay();
      // Short sentences ride together: one ≤280-char POST goes out now,
      // the next delta waits behind the hung request.
      speaker.push("One. Two. Three. ");
      expect(says).toEqual(["One. Two. Three."]);
      speaker.push(" Four. Five. Six. ");
      expect(says).toHaveLength(1); // second chunk queued locally

      speaker.stop();
      expect(stops()).toBeGreaterThanOrEqual(1); // cut now, not after the POST
      releaseSays();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(says).toHaveLength(1); // the queued chunk never went out
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a new reply after stop() starts a fresh phase", async () => {
    const { speaker, onPhase, says, stops } = setupSpeaker();
    try {
      speaker.push("First reply. ");
      speaker.stop();
      const phases = onPhase.mock.calls.length;
      const cutStops = stops();

      speaker.push("Second reply. ");
      // The drain restarts once the stopped run's microtask unwinds.
      await vi.waitFor(() => expect(says).toHaveLength(2));
      expect(says).toEqual(["First reply.", "Second reply."]);
      expect(onPhase.mock.calls.slice(phases).map(([p]) => p)).toEqual([
        "thinking",
        "replying",
      ]);
      expect(stops()).toBe(cutStops); // no stray /stop for the new reply
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("close() tears down silently — no idle event, no reopen cue", () => {
    const { speaker, onPhase, says, stops } = setupSpeaker();
    try {
      speaker.push("Still speaking. ");
      const phases = onPhase.mock.calls.length;

      speaker.close();
      expect(speaker.busy).toBe(false);
      expect(onPhase).toHaveBeenCalledTimes(phases); // unmount: no events
      expect(stops()).toBeGreaterThanOrEqual(1); // silence on the way out

      speaker.push("Late delta. ");
      speaker.flush();
      expect(says).toEqual(["Still speaking."]); // closed means closed
      expect(onPhase).toHaveBeenCalledTimes(phases);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("VoiceSpeaker failure", () => {
  it("a rejected POST reports one error, falls silent, and fails fast", async () => {
    const { speaker, onPhase, onError, says, failNextSay } = setupSpeaker();
    try {
      failNextSay();
      speaker.push("A sentence that cannot be spoken. ");
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      expect(onError).toHaveBeenCalledWith("The speech service is down.");
      expect(speaker.busy).toBe(false); // the floor still goes back
      expect(onPhase).toHaveBeenLastCalledWith("idle");

      speaker.flush(); // the stream's finally — nothing further goes out
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(says).toHaveLength(1);
      expect(onError).toHaveBeenCalledTimes(1); // one clear error, not two
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the next reply tries again after a failure", async () => {
    const { speaker, onError, says, failNextSay } = setupSpeaker();
    try {
      failNextSay();
      speaker.push("Failed sentence. ");
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));

      speaker.push("Second reply works. ");
      expect(says).toHaveLength(2);
      expect(speaker.busy).toBe(true); // phase rose again for the new reply
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
