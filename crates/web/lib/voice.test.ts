import { describe, expect, it, vi } from "vitest";
import { SpeechQueue, Transcriber, VoiceSpeaker, leadSeconds, takeBatch } from "@/lib/voice";

describe("SpeechQueue", () => {
  it("speaks each completed sentence as soon as it arrives", () => {
    const spoken: string[] = [];
    const queue = new SpeechQueue((text) => spoken.push(text));
    queue.push("Hello there. ");
    expect(spoken).toEqual(["Hello there."]);
    queue.push("How are you? I am fine.");
    // "I am fine." has no trailing space yet — the stream may continue it.
    expect(spoken).toEqual(["Hello there.", "How are you?"]);
    queue.flush();
    expect(spoken).toEqual(["Hello there.", "How are you?", "I am fine."]);
  });

  it("holds an unfinished sentence until more text arrives", () => {
    const spoken: string[] = [];
    const queue = new SpeechQueue((text) => spoken.push(text));
    queue.push("one two th");
    expect(spoken).toEqual([]);
    // Two short sentences land in one cut and merge into one chunk —
    // chunkForSpeech packs up to the TTS chunk cap.
    queue.push("ree. four. ");
    expect(spoken).toEqual(["one two three. four."]);
  });

  it("flush speaks the trailing fragment and resets", () => {
    const spoken: string[] = [];
    const queue = new SpeechQueue((text) => spoken.push(text));
    queue.push("Code says:\n```js\nlet x=1;\n```\nand then done");
    queue.flush();
    // The fence content is never read aloud; surrounding prose survives.
    expect(spoken).toEqual(["Code says: and then done"]);
    queue.push("more");
    queue.flush();
    expect(spoken).toEqual(["Code says: and then done", "more"]);
  });

  it("reset drops buffered text without speaking it", () => {
    const spoken: string[] = [];
    const queue = new SpeechQueue((text) => spoken.push(text));
    queue.push("half a sentence");
    queue.reset();
    queue.flush();
    expect(spoken).toEqual([]);
  });
});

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

describe("takeBatch", () => {
  it("joins whole pieces with single spaces (word-exact)", () => {
    const batch = takeBatch(["First sentence.", "Second one!", "Third."], 1000);
    expect(batch).toEqual({
      text: "First sentence. Second one! Third.",
      taken: 3,
    });
  });

  it("splits only between pieces, never inside one", () => {
    const pieces = ["Alpha beta.", "Gamma delta.", "Epsilon zeta."];
    const batch = takeBatch(pieces, 26); // fits the first two exactly
    expect(batch.taken).toBe(2);
    expect(batch.text).toBe("Alpha beta. Gamma delta.");
    expect(batch.text.split(" ")).not.toContain(""); // no word was cut
  });

  it("honours the cap but always takes at least one piece", () => {
    expect(takeBatch([], 100)).toEqual({ text: "", taken: 0 });
    const huge = "x".repeat(50);
    expect(takeBatch([huge], 10)).toEqual({ text: huge, taken: 1 });
  });
});

describe("leadSeconds", () => {
  it("holds first audio longer when a second request is expected", () => {
    expect(leadSeconds(true)).toBe(1.5); // absorbs the junction TTFB
    expect(leadSeconds(false)).toBe(0.6); // single batch starts fast
  });
});

/* Minimal AudioContext stand-in: records scheduled starts, nothing else. */
class StubSource {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  connect(): void {}
  start(when: number): void {
    this.startedAt = when;
  }
  stop(): void {}
}

class StubAudioContext {
  static created: StubAudioContext[] = [];
  state = "running";
  currentTime = 0;
  destination = {};
  sources: StubSource[] = [];
  constructor() {
    StubAudioContext.created.push(this);
  }
  createBuffer(
    _channels: number,
    length: number,
    rate: number,
  ): { duration: number; copyToChannel: () => void } {
    return { duration: length / rate, copyToChannel: () => {} };
  }
  createBufferSource(): StubSource {
    const source = new StubSource();
    this.sources.push(source);
    return source;
  }
  resume(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** `seconds` of 24 kHz s16le silence — any bytes decode fine. */
function pcm(seconds: number): Uint8Array {
  return new Uint8Array(Math.round(seconds * 24000) * 2);
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function setupSpeaker(): {
  speaker: VoiceSpeaker;
  onIdle: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
  context: () => StubAudioContext;
  requests: { text: string }[];
  pending: { push(bytes: Uint8Array): void; close(): void }[];
} {
  const onIdle = vi.fn();
  const onError = vi.fn();
  const requests: { text: string }[] = [];
  const pending: { push(bytes: Uint8Array): void; close(): void }[] = [];
  StubAudioContext.created = [];
  const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)) as { text: string });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        pending.push({
          push: (bytes) => controller.enqueue(bytes),
          close: () => controller.close(),
        });
      },
    });
    return Promise.resolve(new Response(stream));
  });
  vi.stubGlobal("AudioContext", StubAudioContext);
  vi.stubGlobal("fetch", fetchMock);
  const speaker = new VoiceSpeaker({ onIdle, onError });
  return {
    speaker,
    onIdle,
    onError,
    context: () => StubAudioContext.created[StubAudioContext.created.length - 1],
    requests,
    pending,
  };
}

describe("VoiceSpeaker batching", () => {
  it("speaks a finished short reply as one request and idles after playback", async () => {
    const { speaker, onIdle, context, requests, pending } = setupSpeaker();
    try {
      speaker.speak("Hello there.");
      expect(requests).toHaveLength(0); // stream still open: not due yet
      speaker.replyDone();
      expect(requests).toHaveLength(1);
      expect(requests[0].text).toBe("Hello there.");

      pending[0].push(pcm(0.4));
      await tick();
      expect(context().sources).toHaveLength(0); // 0.4 s < 0.6 s lead
      pending[0].push(pcm(0.4));
      await tick();
      expect(context().sources).toHaveLength(1); // lead met: playing
      pending[0].close();
      await tick();
      expect(onIdle).not.toHaveBeenCalled(); // synthesis done ≠ spoken
      context().sources[0].onended?.();
      expect(onIdle).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pipelines the next batch at synthesis end and joins the playhead", async () => {
    const { speaker, onIdle, context, requests, pending } = setupSpeaker();
    try {
      const piece = (i: number): string => `${i} `.padEnd(280, "x");
      speaker.speak(piece(1));
      speaker.speak(piece(2)); // ≥300 chars: batch one goes out
      expect(requests).toHaveLength(1);
      expect(requests[0].text).toBe(`${piece(1)} ${piece(2)}`);
      for (let i = 3; i <= 15; i += 1) speaker.speak(piece(i));
      expect(requests).toHaveLength(1); // serial: never two at once

      pending[0].push(pcm(0.8));
      await tick();
      expect(context().sources).toHaveLength(0); // 0.8 s < 1.5 s lead
      pending[0].push(pcm(1.0));
      await tick();
      expect(context().sources).toHaveLength(1);

      pending[0].close(); // batch one finished synthesizing…
      await tick();
      // …so batch two starts now, while batch one is still playing.
      expect(requests).toHaveLength(2);
      const rest = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(piece);
      expect(requests[1].text).toBe(rest.join(" "));
      expect(context().sources).toHaveLength(1); // playback never ended

      pending[1].push(pcm(0.1));
      await tick();
      const [first, second] = context().sources;
      // One continuous playhead: batch two starts exactly where one ended.
      expect(second.startedAt).toBeCloseTo((first.startedAt ?? 0) + 1.8, 5);
      pending[1].close();
      await tick();

      speaker.replyDone();
      expect(onIdle).not.toHaveBeenCalled();
      first.onended?.();
      expect(onIdle).not.toHaveBeenCalled(); // tail still playing
      second.onended?.();
      expect(onIdle).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("starts anyway when slow synthesis cannot fill the lead in time", async () => {
    const { speaker, context, requests, pending } = setupSpeaker();
    const realNow = performance.now.bind(performance);
    const times = [0, 0, 500, 1000, 4000]; // assign, waited×2, byte, cap
    const now = vi.spyOn(performance, "now").mockImplementation(() => {
      const t = times.shift();
      return t ?? realNow();
    });
    try {
      speaker.speak("a".repeat(200));
      speaker.speak("b".repeat(200)); // batch one goes out
      expect(requests).toHaveLength(1);
      pending[0].push(pcm(0.1)); // only 0.1 s of the 1.5 s lead arrives
      await tick();
      // Wall cap: 3 s after the first byte > lead + 1 s → play now.
      expect(context().sources).toHaveLength(1);
      expect(context().sources[0].buffer?.duration).toBeCloseTo(0.1, 5);
    } finally {
      now.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("stop() mid-synthesis reports no idle and sends nothing further", async () => {
    const { speaker, onIdle, context, requests, pending } = setupSpeaker();
    try {
      speaker.speak("a".repeat(200));
      speaker.speak("b".repeat(200)); // batch goes out
      expect(requests).toHaveLength(1);
      speaker.stop(); // barge-in lands mid-request
      pending[0].close();
      await tick();
      expect(requests).toHaveLength(1);
      expect(onIdle).not.toHaveBeenCalled(); // interrupt owns the state
      expect(speaker.busy).toBe(false);
      expect(context().sources).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("backstop: a slowly streamed fragment still starts speaking", async () => {
    const { speaker, requests } = setupSpeaker();
    const now = vi.spyOn(performance, "now");
    try {
      now.mockReturnValue(1000);
      speaker.speak("One fragment.");
      await tick();
      expect(requests).toHaveLength(0); // small, fresh, stream open
      now.mockReturnValue(2000);
      speaker.speak("Two fragments.");
      await tick();
      expect(requests).toHaveLength(0); // 1 s old: still waiting
      now.mockReturnValue(3100);
      speaker.speak("Three.");
      await tick();
      expect(requests).toHaveLength(1); // 2.1 s: backstop fired
      expect(requests[0].text).toBe("One fragment. Two fragments. Three.");
    } finally {
      now.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
