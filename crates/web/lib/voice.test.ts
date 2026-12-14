import { describe, expect, it, vi } from "vitest";
import { SpeechQueue, Transcriber } from "@/lib/voice";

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
