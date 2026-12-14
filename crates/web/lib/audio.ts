/**
 * Pure audio DSP for the voice layer (M15): no DOM, no AudioContext —
 * everything here is a value-in/value-out function or a plain state
 * machine, so the vitest suite can exercise the exact thresholds the
 * recorder and speaker run with.
 *
 * Pipeline facts this module encodes (measured on the reference machine):
 * - STT wants 16 kHz mono; the mic may deliver another rate → `resampleLinear`.
 * - The upload is a WAV container → `encodeWav` writes a correct header
 *   (Ollama's own WAV output cannot be trusted for playback — its length
 *   fields hold a maximum value — which is why the speaker consumes raw
 *   `pcm` instead, via `pcm16ToFloat32`).
 * - The room is quiet apart from low fan noise → a single adaptive-floor
 *   RMS gate (`VoiceGate`) is enough; no ML VAD.
 */

/** Root-mean-square of one frame, 0..1 for float input in [-1, 1]. */
export function rms(frame: Float32Array): number {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i += 1) sum += frame[i] * frame[i];
  return Math.sqrt(sum / frame.length);
}

/**
 * Linear resampler (no windowing — quality is fine for speech at these
 * rates, and 16 kHz mono is what both the STT model and its docs expect).
 */
export function resampleLinear(
  samples: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || samples.length === 0 || fromRate <= 0 || toRate <= 0) {
    return samples;
  }
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(left + 1, samples.length - 1);
    const frac = pos - left;
    out[i] = samples[left] * (1 - frac) + samples[right] * frac;
  }
  return out;
}

/** One mono frame → 16-bit little-endian PCM bytes. */
export function floatToInt16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return out;
}

/** Raw 16-bit little-endian PCM bytes (what `/v1/audio/speech` streams). */
export function pcm16ToFloat32(bytes: Uint8Array): Float32Array {
  const usable = bytes.byteLength - (bytes.byteLength % 2);
  const out = new Float32Array(usable / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, usable);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}

/**
 * Correct WAV container for the STT upload: 44-byte RIFF header + 16-bit
 * PCM data. (Ollama accepts WAV up to 384 kHz; we always record mono.)
 */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const data = floatToInt16(samples);
  const out = new Uint8Array(44 + data.length);
  const view = new DataView(out.buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + data.length, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate: 16-bit mono
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  text(36, "data");
  view.setUint32(40, data.length, true);
  out.set(data, 44);
  return out;
}

/* ───────────────────────────── voice gate ────────────────────────────── */

export type GateEvent =
  /** speech began (listen mode) or barge-in confirmed (barge mode) */
  | "speech-start"
  | "barge"
  /** a ≥ phraseEndMs silence inside speech — a natural phrase boundary */
  | "phrase-end"
  /** the utterance ended (≥ endMs silence) */
  | "speech-end";

export interface GateOptions {
  /** speech opens at max(floor × openFactor, floorAbs) */
  openFactor: number;
  closeFactor: number;
  /** absolute RMS floor — protects against a frozen noise estimate */
  floorAbs: number;
  /** consecutive voiced frames before "speech-start" */
  openMs: number;
  /** trailing silence before "speech-end" */
  endMs: number;
  /** trailing silence that marks a phrase boundary (segment cut) */
  phraseEndMs: number;
  /** barge mode: extra factor on the open threshold + min voiced time */
  bargeFactor: number;
  bargeMs: number;
}

const GATE_DEFAULTS: GateOptions = {
  openFactor: 3.2,
  closeFactor: 1.8,
  floorAbs: 0.012,
  openMs: 110,
  endMs: 450,
  phraseEndMs: 300,
  bargeFactor: 2.4,
  bargeMs: 400,
};

export class VoiceGate {
  /** Live while speech is (or may be) in progress. */
  speaking = false;
  /**
   * True when the frame just fed was voiced speech rather than silence
   * (always false while not speaking). Lets the caller tell "the utterance
   * is over" apart from "the utterance is over *and* said nothing new" —
   * the difference between transcribing a real final phrase and
   * transcribing a silent tail.
   */
  voiced = false;
  /** Set by the speaker: while audio plays, only barge events fire. */
  mode: "listen" | "barge" = "listen";

  private opts: GateOptions;
  /** Adaptive noise floor — the room's steady state (fans, hum). */
  private floor = 0.004;
  private voicedMs = 0;
  private silenceMs = 0;
  private lastNow = 0;
  private phraseAnnounced = false;

  constructor(opts?: Partial<GateOptions>) {
    this.opts = { ...GATE_DEFAULTS, ...opts };
  }

  reset(): void {
    this.speaking = false;
    this.voiced = false;
    this.voicedMs = 0;
    this.silenceMs = 0;
    this.phraseAnnounced = false;
  }

  setMode(mode: "listen" | "barge"): void {
    if (this.mode !== mode) {
      this.mode = mode;
      this.reset();
    }
  }

  private threshold(factor: number): number {
    return Math.max(this.floor * factor, this.opts.floorAbs);
  }

  /** Feed one RMS frame; `nowMs` must be monotonic. Returns fired events. */
  feed(level: number, nowMs: number): GateEvent[] {
    // Clamped both ways: a non-monotonic clock must never produce
    // negative progress, and one lost frame must never exceed 200 ms.
    const dt = this.lastNow === 0
      ? 0
      : Math.max(0, Math.min(200, nowMs - this.lastNow));
    this.lastNow = nowMs;
    const events: GateEvent[] = [];

    // The floor only tracks the room while nothing is happening; during
    // speech (or a possible barge) it must stay where it was.
    if (!this.speaking && level < this.threshold(this.opts.openFactor)) {
      this.floor += (level - this.floor) * 0.04;
    }

    const open = Math.max(
      this.threshold(this.opts.openFactor) *
        (this.mode === "barge" ? this.opts.bargeFactor : 1),
      this.opts.floorAbs,
    );
    const close = Math.max(
      this.threshold(this.opts.closeFactor),
      this.opts.floorAbs / 2,
    );

    if (!this.speaking) {
      if (level >= open) {
        this.voicedMs += dt;
        this.silenceMs = 0;
        if (this.voicedMs >= (this.mode === "barge" ? this.opts.bargeMs : this.opts.openMs)) {
          this.speaking = true;
          this.voicedMs = 0;
          this.silenceMs = 0;
          this.phraseAnnounced = false;
          events.push(this.mode === "barge" ? "barge" : "speech-start");
        }
      } else {
        this.voicedMs = 0;
        this.silenceMs = 0;
      }
      this.voiced = false;
      return events;
    }

    this.voiced = level >= close;
    if (level < close) {
      this.silenceMs += dt;
      if (
        this.silenceMs >= this.opts.phraseEndMs &&
        !this.phraseAnnounced
      ) {
        this.phraseAnnounced = true;
        events.push("phrase-end");
      }
      if (this.silenceMs >= this.opts.endMs) {
        this.speaking = false;
        this.voicedMs = 0;
        this.silenceMs = 0;
        this.phraseAnnounced = false;
        events.push("speech-end");
      }
    } else {
      this.silenceMs = 0;
      this.phraseAnnounced = false;
    }
    return events;
  }
}

/* ─────────────────────────── speech chunking ─────────────────────────── */

/**
 * Turn reply text into speakable prose: code fences (reading code aloud is
 * never useful), markdown markers, links and emoji come out; sentences
 * stay. What survives is what a voice assistant should say.
 */
export function stripForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/(\*\*\*|\*\*|\*|__|_|~~)/g, "")
    .replace(/https?:\/\/\S+/g, " a link ")
    .replace(
      /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{2190}-\u{21FF}]/gu,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}

const MAX_SPEAK_CHUNK = 280;

/**
 * Split speakable prose at sentence boundaries (never mid-word) into
 * chunks of at most `MAX_SPEAK_CHUNK` characters — the units the reply
 * streamer sends to `/v1/audio/speech`, so the first sentence starts
 * playing while the rest is still generating.
 */
export function chunkForSpeech(text: string): string[] {
  const clean = stripForSpeech(text);
  if (!clean) return [];
  const sentences =
    clean.match(/[^.!?…]+[.!?…]+["')\]]?\s*|[^.!?…]+$/g)?.map((s) => s.trim()) ?? [];
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (!sentence) continue;
    // A single over-long sentence falls back to comma/semicolon cuts.
    const pieces =
      sentence.length <= MAX_SPEAK_CHUNK
        ? [sentence]
        : sentence.split(/(?<=[,;:])\s+/);
    for (const piece of pieces) {
      if (current && current.length + piece.length + 1 > MAX_SPEAK_CHUNK) {
        chunks.push(current);
        current = piece;
      } else {
        current = current ? `${current} ${piece}` : piece;
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
