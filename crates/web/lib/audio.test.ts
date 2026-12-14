import { describe, expect, it } from "vitest";
import {
  chunkForSpeech,
  encodeWav,
  floatToInt16,
  pcm16ToFloat32,
  resampleLinear,
  rms,
  stripForSpeech,
  VoiceGate,
} from "@/lib/audio";

describe("rms", () => {
  it("is 0 for silence and 1 for a full-scale square wave", () => {
    expect(rms(new Float32Array(480))).toBe(0);
    const loud = new Float32Array(480).fill(1);
    expect(rms(loud)).toBeCloseTo(1, 5);
  });

  it("matches the hand-computed value for a known frame", () => {
    expect(rms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 5);
  });
});

describe("resampleLinear", () => {
  it("keeps 16 kHz audio untouched", () => {
    const samples = new Float32Array([0.1, 0.2, 0.3]);
    expect(resampleLinear(samples, 16000, 16000)).toBe(samples);
  });

  it("downsamples 48 kHz → 16 kHz at exactly 1/3 length", () => {
    const samples = new Float32Array(480);
    for (let i = 0; i < samples.length; i += 1) samples[i] = i / 480;
    const out = resampleLinear(samples, 48000, 16000);
    expect(out.length).toBe(160);
    expect(out[1]).toBeCloseTo((3 + 2) / 480 / 2, 2);
  });
});

describe("pcm16 round-trip", () => {
  it("survives float → int16 → float", () => {
    const samples = new Float32Array([0, 0.25, -0.5, 0.999, -0.999]);
    const back = pcm16ToFloat32(floatToInt16(samples));
    expect(back.length).toBe(samples.length);
    expect(back[0]).toBe(0);
    expect(back[1]).toBeCloseTo(0.25, 2);
    expect(back[2]).toBeCloseTo(-0.5, 2);
    expect(back[3]).toBeCloseTo(0.999, 2);
    expect(back[4]).toBeCloseTo(-0.999, 2);
  });

  it("ignores a trailing odd byte instead of producing garbage", () => {
    const bytes = new Uint8Array(5); // odd length
    expect(pcm16ToFloat32(bytes).length).toBe(2);
  });
});

describe("encodeWav", () => {
  it("writes a valid 16-bit mono header with the real data length", () => {
    const wav = encodeWav(new Float32Array(160), 16000);
    expect(wav.length).toBe(44 + 320);
    const view = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    expect(view.getUint32(24, true)).toBe(16000); // sample rate
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint16(34, true)).toBe(16); // bits
    expect(view.getUint32(40, true)).toBe(320); // data length — never a maximum value
  });

  it("round-trips through the same parser the STT server runs", () => {
    const samples = new Float32Array(16000 / 10).fill(0.25);
    const wav = encodeWav(samples, 16000);
    const parsed = pcm16ToFloat32(wav.subarray(44));
    expect(parsed.length).toBe(samples.length);
    expect(parsed[0]).toBeCloseTo(0.25, 2);
  });
});

describe("VoiceGate", () => {
  const FRAME_MS = 32;
  /** Feed a constant level for `ms` on a shared monotonic clock. */
  function hold(
    gate: VoiceGate,
    level: number,
    ms: number,
    clock: { t: number },
  ): string[] {
    const events: string[] = [];
    const end = clock.t + ms;
    while (clock.t < end) {
      clock.t += FRAME_MS;
      events.push(...gate.feed(level, clock.t));
    }
    return events;
  }
  function clock(): { t: number } {
    return { t: 0 };
  }

  it("opens after a sustained voice and closes after trailing silence", () => {
    const gate = new VoiceGate();
    const t = clock();
    expect(hold(gate, 0.002, 500, t)).toEqual([]); // room tone adapts the floor
    expect(hold(gate, 0.2, 200, t)).toEqual(["speech-start"]);
    const closing = hold(gate, 0.002, 600, t);
    expect(closing).toEqual(["phrase-end", "speech-end"]);
    expect(gate.speaking).toBe(false);
  });

  it("ignores a short burst (door, tap)", () => {
    const gate = new VoiceGate();
    const t = clock();
    hold(gate, 0.002, 500, t);
    expect(hold(gate, 0.2, 60, t)).toEqual([]); // 2 frames < openMs (110)
    expect(gate.speaking).toBe(false);
  });

  it("marks one phrase boundary per silence run, not one per frame", () => {
    const gate = new VoiceGate();
    const t = clock();
    hold(gate, 0.002, 500, t);
    hold(gate, 0.2, 200, t);
    const quiet = hold(gate, 0.002, 400, t);
    expect(quiet.filter((e) => e === "phrase-end").length).toBe(1);
    expect(quiet).not.toContain("speech-end"); // endMs is 450
  });

  it("barge mode needs a louder, longer signal and reports barge", () => {
    const gate = new VoiceGate();
    const t = clock();
    hold(gate, 0.002, 500, t);
    gate.setMode("barge");
    // Above the normal open threshold (floorAbs), below the raised barge
    // one — speech-ish energy, but not sustained loud speech: nothing.
    expect(hold(gate, 0.02, 600, t)).toEqual([]);
    // Sustained loud speech through the speakers → exactly one barge.
    expect(hold(gate, 0.3, 600, t)).toEqual(["barge"]);
    expect(gate.speaking).toBe(true);
  });

  it("never opens while the floor is frozen during speech", () => {
    const gate = new VoiceGate();
    const t = clock();
    hold(gate, 0.002, 500, t);
    const floorBefore = gate["floor"];
    hold(gate, 0.2, 300, t);
    expect(gate["floor"]).toBeCloseTo(floorBefore, 6);
  });

  it("survives a non-monotonic clock without going backwards", () => {
    const gate = new VoiceGate();
    hold(gate, 0.002, 500, { t: 0 });
    // `nowMs` jumps backwards — dt must clamp at 0, not go negative.
    expect(gate.feed(0.2, 10)).toEqual([]);
    expect(gate.feed(0.2, 10 + 110)).toEqual(["speech-start"]);
  });

  it("reports voiced vs silent frames while speaking (M15)", () => {
    const gate = new VoiceGate();
    const t = clock();
    expect(gate.voiced).toBe(false); // nothing heard yet
    hold(gate, 0.002, 500, t);
    expect(gate.voiced).toBe(false); // room tone is not speech
    hold(gate, 0.2, 200, t);
    expect(gate.voiced).toBe(true); // last frame was real voice
    hold(gate, 0.002, 100, t);
    expect(gate.voiced).toBe(false); // trailing silence, still "speaking"
    expect(gate.speaking).toBe(true);
  });
});

describe("stripForSpeech", () => {
  it("drops code fences, markers, links and emoji; keeps prose", () => {
    expect(
      stripForSpeech("Here you go:\n```js\nconst x = 1;\n```\n* **Note** — see [docs](https://x.y) 🙂"),
    ).toBe("Here you go: Note — see docs");
  });

  it("collapses headings, quotes and inline code", () => {
    expect(stripForSpeech("## Summary\n> quoted `ls -la`")).toBe("Summary quoted ls -la");
  });

  it("replaces bare URLs with something speakable", () => {
    expect(stripForSpeech("open http://127.0.0.1:3000 now")).toBe("open a link now");
  });
});

describe("chunkForSpeech", () => {
  it("splits at sentence boundaries and never mid-word", () => {
    const sentence =
      "The local assistant explains that everything you say is transcribed on your own machine. ";
    // 4 × ~91 chars ≈ 364 chars — past the 280-char chunk cap.
    const text = sentence.repeat(4).trim();
    const chunks = chunkForSpeech(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(280);
      expect(chunk.endsWith(".")).toBe(true);
    }
    expect(chunks.join(" ")).toBe(text);
  });

  it("falls back to comma cuts for one enormous sentence", () => {
    const long =
      "The answer, which is quite long, keeps flowing, and flowing, and flowing, past the limit that a single chunk may hold, until it finally stops.";
    for (const chunk of chunkForSpeech(long)) {
      expect(chunk.length).toBeLessThanOrEqual(280);
    }
  });

  it("returns nothing for code-only replies", () => {
    expect(chunkForSpeech("```\nls -la\n```")).toEqual([]);
  });
});
