import { describe, expect, it, vi } from "vitest";
import {
  ACK_TEXT,
  Transcriber,
  VoiceSpeaker,
  batchForSpeech,
  takeBatch,
} from "@/lib/voice";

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

/** One speakable sentence of a fixed length (no stray sentence marks). */
function sentenceAt(i: number): string {
  return `${i} `.padEnd(269, "x") + "."; // 270 chars — under the 280 cap
}

describe("batchForSpeech", () => {
  it("packs sentences under the request cap without losing a word", () => {
    const pieces = Array.from({ length: 15 }, (_, i) => sentenceAt(i + 1));
    const batches = batchForSpeech(pieces.join(" "));
    expect(batches).toHaveLength(2); // 14 fit the 3800-char cap, 1 waits
    expect(batches[0].length).toBeLessThanOrEqual(3800);
    expect(batches.join(" ")).toBe(pieces.join(" ")); // word-exact
  });

  it("strips markdown and code fences before batching", () => {
    expect(batchForSpeech("Code says:\n```js\nlet x=1;\n```\nand then done")).toEqual([
      "Code says: and then done",
    ]);
  });

  it("returns nothing for text with nothing to say", () => {
    expect(batchForSpeech("")).toEqual([]);
    expect(batchForSpeech("   \n\t ")).toEqual([]);
    expect(batchForSpeech("```js\nonly code\n```")).toEqual([]);
  });
});

/* Minimal AudioContext stand-in: records scheduled starts, nothing else. */
class StubSource {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  private ctx: StubAudioContext | null = null;
  attach(ctx: StubAudioContext): void {
    this.ctx = ctx;
  }
  connect(): void {}
  start(when: number): void {
    this.startedAt = when;
  }
  /** A stopped source is inaudible — drop it from the context's list. */
  stop(): void {
    const list = this.ctx?.sources;
    if (list) {
      const at = list.indexOf(this);
      if (at >= 0) list.splice(at, 1);
    }
  }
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
    source.attach(this);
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

/** A response body the test drives by hand (push / close / kill). */
type PendingStream = {
  push(bytes: Uint8Array): void;
  close(): void;
  error(reason: unknown): void;
};

/** A 200 whose PCM stream the test fills, closes, or kills on demand. */
function streamed(pending: PendingStream[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      pending.push({
        push: (bytes) => controller.enqueue(bytes),
        close: () => controller.close(),
        error: (reason) => controller.error(reason),
      });
    },
  });
  return new Response(stream);
}

/** `respond` overrides the body per request (index counts every call). */
function setupSpeaker(
  respond?: (text: string, index: number, pending: PendingStream[]) => Response,
): {
  speaker: VoiceSpeaker;
  onIdle: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
  context: () => StubAudioContext | undefined;
  sources: () => StubSource[];
  requests: { text: string }[];
  pending: PendingStream[];
} {
  const onIdle = vi.fn();
  const onError = vi.fn();
  const requests: { text: string }[] = [];
  const pending: PendingStream[] = [];
  StubAudioContext.created = [];
  const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
    const { text } = JSON.parse(String(init?.body)) as { text: string };
    const index = requests.length;
    requests.push({ text });
    return Promise.resolve(
      respond ? respond(text, index, pending) : streamed(pending),
    );
  });
  vi.stubGlobal("AudioContext", StubAudioContext);
  vi.stubGlobal("fetch", fetchMock);
  const speaker = new VoiceSpeaker({ onIdle, onError });
  return {
    speaker,
    onIdle,
    onError,
    context: () => StubAudioContext.created[StubAudioContext.created.length - 1],
    /** Every audible source — empty when no AudioContext exists yet. */
    sources: () =>
      StubAudioContext.created.flatMap((created) => created.sources),
    requests,
    pending,
  };
}

describe("VoiceSpeaker acknowledgment", () => {
  it("speaks the cached ack with no extra request", async () => {
    const { speaker, sources, requests, pending } = setupSpeaker();
    try {
      const warm = speaker.warmAck();
      expect(requests).toHaveLength(1);
      expect(requests[0].text).toBe(ACK_TEXT);
      pending[0].push(pcm(0.5));
      pending[0].close();
      await warm;

      speaker.acknowledge();
      expect(requests).toHaveLength(1); // pure playback — no fetch
      expect(sources()).toHaveLength(1);
      expect(speaker.busy).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays silent when the ack never warmed up", () => {
    const { speaker, context, requests } = setupSpeaker();
    try {
      speaker.acknowledge(); // warmAck was never called (or failed)
      expect(requests).toHaveLength(0);
      expect(context()).toBeUndefined(); // no AudioContext even created
      expect(speaker.busy).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a failed warm-up is swallowed, not reported", async () => {
    const { speaker, onError, requests } = setupSpeaker(
      () => new Response("busy", { status: 503 }),
    );
    try {
      await speaker.warmAck();
      expect(requests).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled(); // the ack is a nicety
      speaker.acknowledge();
      expect(speaker.busy).toBe(false); // nothing cached → no-op
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stop() silences a playing acknowledgment", async () => {
    const { speaker, sources, requests, pending, onIdle } = setupSpeaker();
    try {
      const warm = speaker.warmAck();
      pending[0].push(pcm(0.5));
      pending[0].close();
      await warm;
      speaker.acknowledge();
      expect(sources()).toHaveLength(1);

      speaker.stop(); // barge-in
      expect(sources()).toHaveLength(0);
      expect(speaker.busy).toBe(false);
      await tick();
      expect(onIdle).not.toHaveBeenCalled(); // an interrupt owns the state
      expect(requests).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("VoiceSpeaker sequential playback", () => {
  it("says nothing at all until the complete reply is handed over", () => {
    const { speaker, requests } = setupSpeaker();
    try {
      // Generation in progress: the speaker has been told nothing.
      expect(requests).toHaveLength(0);
      expect(speaker.busy).toBe(false);

      speaker.speak("Hello there, one sentence.");
      expect(requests).toHaveLength(1); // the whole reply, one request
      expect(requests[0].text).toBe("Hello there, one sentence.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("plays a short reply only after its audio is fully synthesized", async () => {
    const { speaker, onIdle, sources, requests, pending } = setupSpeaker();
    try {
      speaker.speak("Hello there.");
      expect(requests).toHaveLength(1);

      pending[0].push(pcm(0.4));
      await tick();
      // Nothing may reach the speakers while the body is still open —
      // that is exactly the starvation that shredded the old voice.
      expect(sources()).toHaveLength(0);

      pending[0].close(); // synthesis complete…
      await tick();
      expect(sources()).toHaveLength(1); // …now it plays
      expect(onIdle).not.toHaveBeenCalled(); // synthesis done ≠ spoken
      sources()[0].onended?.();
      expect(onIdle).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("synthesizes serially and buffers every batch before the first sound", async () => {
    const pieces = Array.from({ length: 15 }, (_, i) => sentenceAt(i + 1));
    const { speaker, onIdle, sources, requests, pending } = setupSpeaker();
    try {
      speaker.speak(pieces.join(" "));
      expect(requests).toHaveLength(1); // serial: never two in flight
      expect(requests[0].text.length).toBeLessThanOrEqual(3800);

      pending[0].push(pcm(1.0));
      pending[0].close();
      await tick();
      expect(requests).toHaveLength(2); // batch two starts immediately
      expect(sources()).toHaveLength(0); // still buffering

      pending[1].push(pcm(0.5));
      await tick();
      expect(sources()).toHaveLength(0); // batch two not even done
      pending[1].close();
      await tick();

      // Everything exists in memory — only now does playback begin.
      expect(sources()).toHaveLength(2);
      const [first, second] = sources();
      expect(second.startedAt).toBeCloseTo(
        (first.startedAt ?? 0) + (first.buffer?.duration ?? 0),
        5,
      ); // one continuous playhead: no junction gap

      first.onended?.();
      expect(onIdle).not.toHaveBeenCalled(); // tail still playing
      second.onended?.();
      expect(onIdle).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("queues a new reply behind the one still playing", async () => {
    const { speaker, sources, requests, pending } = setupSpeaker();
    try {
      speaker.speak("First reply.");
      pending[0].push(pcm(0.4));
      pending[0].close();
      await tick();
      expect(sources()).toHaveLength(1);

      speaker.speak("Second reply.");
      expect(requests).toHaveLength(2);
      pending[1].push(pcm(0.3));
      pending[1].close();
      await tick();
      expect(sources()).toHaveLength(2);
      const [first, second] = sources();
      expect(second.startedAt).toBeCloseTo(
        (first.startedAt ?? 0) + (first.buffer?.duration ?? 0),
        5,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a reply appended mid-synthesis joins the same buffered run", async () => {
    const { speaker, sources, requests, pending } = setupSpeaker();
    try {
      speaker.speak("First reply, still being synthesized.");
      expect(requests).toHaveLength(1);
      speaker.speak("Second reply, appended while batch one is in flight.");
      expect(requests).toHaveLength(1); // still serial — never two at once

      pending[0].push(pcm(0.4));
      pending[0].close();
      await tick();
      expect(requests).toHaveLength(2); // the loop picked the append up

      pending[1].push(pcm(0.3));
      pending[1].close();
      await tick();
      expect(sources()).toHaveLength(2); // one playback run, both replies
      const [first, second] = sources();
      expect(second.startedAt).toBeCloseTo(
        (first.startedAt ?? 0) + (first.buffer?.duration ?? 0),
        5,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("an empty or code-only reply sends nothing and stays idle", () => {
    const { speaker, requests, onIdle } = setupSpeaker();
    try {
      speaker.speak("```js\nonly code\n```");
      expect(requests).toHaveLength(0);
      expect(speaker.busy).toBe(false);
      expect(onIdle).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stop() mid-synthesis reports no idle and sends nothing further", async () => {
    const pieces = Array.from({ length: 15 }, (_, i) => sentenceAt(i + 1));
    const { speaker, onIdle, sources, requests, pending } = setupSpeaker();
    try {
      speaker.speak(pieces.join(" "));
      expect(requests).toHaveLength(1);
      speaker.stop(); // barge-in lands mid-request
      pending[0].close();
      await vi.waitFor(() => expect(speaker.busy).toBe(false));
      expect(requests).toHaveLength(1);
      expect(onIdle).not.toHaveBeenCalled(); // interrupt owns the state
      expect(sources()).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retries a failed batch without dropping any text", async () => {
    const text = "Every word of a failed batch comes back word-exact. "
      .repeat(4)
      .trim(); // batch text joins trimmed sentence pieces
    const { speaker, onIdle, onError, sources, requests, pending } =
      setupSpeaker((_text, index, streams) =>
        index === 0
          ? new Response("busy", { status: 503 })
          : streamed(streams),
      );
    try {
      speaker.speak(text);
      expect(requests).toHaveLength(1);
      expect(requests[0].text).toBe(text);
      await vi.waitFor(() => expect(requests).toHaveLength(2), {
        timeout: 3000,
      });
      expect(requests[1].text).toBe(text); // word-exact: nothing dropped

      pending[0].push(pcm(0.4));
      pending[0].close();
      await tick();
      expect(sources()).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled(); // a retried batch is no error
      sources()[0].onended?.();
      expect(onIdle).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gives up after the retry budget with a single error", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const text = "The server stays down for this whole reply, alas. ".repeat(5);
    const { speaker, onIdle, onError, requests } = setupSpeaker(
      () => new Response("busy", { status: 503 }),
    );
    try {
      speaker.speak(text);
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(1); // attempt one out now
      // Three attempts per batch: immediate, +500 ms, +1000 ms.
      await vi.advanceTimersByTimeAsync(500);
      expect(requests).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests).toHaveLength(3); // budget spent — no fourth
      expect(onError).toHaveBeenCalledTimes(1); // one clear error, not three
      expect(onIdle).toHaveBeenCalledTimes(1); // the floor still goes back
      await vi.advanceTimersByTimeAsync(10_000); // no zombie retries later
      expect(requests).toHaveLength(3);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("stop() during a retry delay sends nothing further", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const text = "A barge-in must cancel the pending retry at once. ".repeat(4);
    const { speaker, onError, requests } = setupSpeaker(
      () => new Response("busy", { status: 503 }),
    );
    try {
      speaker.speak(text);
      await vi.advanceTimersByTimeAsync(0); // fails → retry armed in 500 ms
      expect(requests).toHaveLength(1);
      speaker.stop(); // barge-in lands inside the retry delay
      await vi.advanceTimersByTimeAsync(5000); // the delay would have expired
      expect(requests).toHaveLength(1); // but nothing further went out
      expect(onError).not.toHaveBeenCalled();
      expect(speaker.busy).toBe(false);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
