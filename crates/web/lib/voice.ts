/**
 * The browser half of the voice layer (M15): two engines, no React.
 *
 * - `MicListener` — getUserMedia → 16 kHz mono frames → `VoiceGate` →
 *   phrase-sized PCM segments. Segmentation is the latency trick: chunks
 *   are cut at natural pauses *while the user is still speaking* and
 *   handed to `Transcriber`, so by the time the user stops, everything
 *   but the last phrase is already transcribed.
 * - `Transcriber` — FIFO of segments → WAV (`encodeWav`) →
 *   POST /api/ollama/transcribe → plain text.
 * - `VoiceSpeaker` — strictly sequential speech: an instant cached
 *   acknowledgment ("Working on it") plays the moment a message goes
 *   out, *nothing* is synthesized while the reply generates, and once
 *   the complete text arrives it is synthesized in serial POSTs to
 *   /api/ollama/speech with every PCM buffer held in memory. Only
 *   after the last response has landed does playback start, on one
 *   continuous playhead — so speech is gap-free by construction and
 *   the CPU never runs two heavy jobs at once.
 *
 * Nothing here touches the disk: audio lives in memory only, and every
 * engine is fully stoppable (barge-in, mute, unmount).
 */
import {
  chunkForSpeech,
  encodeWav,
  pcm16ToFloat32,
  resampleLinear,
  rms,
  VoiceGate,
} from "@/lib/audio";

/** Segment shorter than this is not worth a transcription round-trip. */
const MIN_SEGMENT_MS = 250;
/** A phrase gap closes a segment only if it is at least this long. */
const MIN_PHRASE_MS = 1_000;
/** Force-cut a rambling segment at this length (no pause in sight). */
const MAX_SEGMENT_MS = 3_000;
/** Samples of pre-speech kept before each segment so word onsets survive. */
const PRE_ROLL_MS = 200;
/** A batch whose request failed is retried this many extra times… */
const MAX_BATCH_RETRIES = 2;
/** …after this long, doubling per attempt (500 ms, then 1 s). */
const RETRY_DELAY_MS = 500;
/** /api/ollama/speech caps input at 4000 chars — stay under it. */
const MAX_BATCH_CHARS = 3_800;
/**
 * The acknowledgment spoken the instant a message goes out, covering
 * the whole generate-then-synthesize wait. It is pre-synthesized once
 * per voice session (while the CPU is idle) and played from memory,
 * so it costs nothing while the chat model is generating.
 */
export const ACK_TEXT = "Working on it.";
/** Sample rate of everything `/api/ollama/speech` returns (raw PCM). */
const TTS_RATE = 24000;

export interface MicEvents {
  /** Frame RMS, ~every 32 ms — for the level meter only. */
  onLevel(level: number): void;
  /** A phrase (or the final one) is ready: 16 kHz mono PCM. */
  onSegment(pcm: Float32Array, final: boolean): void;
  /** The utterance ended with nothing new to transcribe (silent tail). */
  onEnd(): void;
  /** The user started talking over a playing reply. */
  onBarge(): void;
  /** Mic/context failure — the voice session must stop. */
  onError(message: string): void;
}

/**
 * One live microphone. Create → `await start()` → events → `stop()`.
 * Creating two at once is refused: one mic, one conversation.
 */
export class MicListener {
  private events: MicEvents;
  private gate = new VoiceGate();
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | ScriptProcessorNode | null = null;
  private url: string | null = null;

  /** Segment assembly, all in samples at `rate`. */
  private rate = 16000;
  private frameSamples = 512;
  private segment: Float32Array[] = [];
  private segmentSamples = 0;
  private preRoll: Float32Array = new Float32Array(0);
  /** Real voice in the current segment — false means only silence remains. */
  private voicedInSegment = false;

  private stopped = false;

  constructor(events: MicEvents) {
    this.events = events;
  }

  async start(): Promise<void> {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          // AEC keeps the assistant's own voice out of the next segment.
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch {
      this.events.onError(
        "Microphone access was denied — allow it in the browser bar to talk.",
      );
      return;
    }
    if (this.stopped) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;

    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: 16000 });
    } catch {
      ctx = new AudioContext();
    }
    this.ctx = ctx;
    this.rate = ctx.sampleRate;
    this.frameSamples = Math.round((this.rate * 32) / 1000);
    this.preRoll = new Float32Array((this.rate * PRE_ROLL_MS) / 1000);

    const source = ctx.createMediaStreamSource(stream);
    const handle = (input: Float32Array) => {
      if (this.stopped || input.length === 0) return;
      const frame =
        input.length === this.frameSamples
          ? input
          : input.subarray(0, Math.min(input.length, this.frameSamples));
      const level = rms(frame);
      this.events.onLevel(level);
      const events = this.gate.feed(level, performance.now());
      if (this.gate.voiced) this.voicedInSegment = true;
      // Every frame while the gate is speaking belongs to the segment —
      // the gate only reports transitions, so the bookkeeping lives here.
      if (this.gate.speaking) this.pushFrame(frame);
      else this.pushPreRoll(frame);
      for (const event of events) {
        if (event === "speech-start") {
          // The onset is the pre-roll kept from before the first word.
          this.voicedInSegment = true; // openMs of real voice guaranteed
          this.segment = [this.preRoll.slice()];
          this.segmentSamples = this.preRoll.length;
          this.pushFrame(frame);
        } else if (event === "phrase-end") {
          if (this.segmentSamples >= (this.rate * MIN_PHRASE_MS) / 1000) {
            this.emit(false);
          }
        } else if (event === "speech-end") {
          if (
            this.voicedInSegment &&
            this.segmentSamples >= (this.rate * MIN_SEGMENT_MS) / 1000
          ) {
            this.emit(true);
          } else {
            // Nothing new was said since the last phrase cut (or the burst
            // was too short): transcribing silence costs ~0.5–1 s and can
            // hallucinate words — settle the utterance right away instead.
            this.dropSegment();
            this.events.onEnd();
          }
        } else if (event === "barge") {
          // The audio was the assistant's own reply — drop it all.
          this.dropSegment();
          this.events.onBarge();
        }
      }
    };

    // AudioWorklet is the modern path; the ScriptProcessor below is the
    // same frame handler on the (still universally supported) legacy node.
    try {
      const source_ =
        "data:text/javascript," +
        encodeURIComponent(
          `class C extends AudioWorkletProcessor{` +
            `constructor(){super();this.n=0;this.b=new Float32Array(${this.frameSamples});}` +
            `process(i){const x=i[0][0];if(x)for(let k=0;k<x.length;k++){this.b[this.n++]=x[k];` +
            `if(this.n===${this.frameSamples}){this.port.postMessage(this.b.slice(0));this.n=0;}}}` +
            `return true;}}registerProcessor("voice-collector",C);`,
        );
      this.url = URL.createObjectURL(
        new Blob([source_], { type: "text/javascript" }),
      );
      await ctx.audioWorklet.addModule(this.url);
      const node = new AudioWorkletNode(ctx, "voice-collector");
      node.port.onmessage = (event) => handle(new Float32Array(event.data));
      source.connect(node);
      // The worklet needs a pull into the graph; silent sink keeps it live.
      node.connect(ctx.destination);
      this.node = node;
    } catch {
      const legacy = ctx.createScriptProcessor(this.frameSamples, 1, 1);
      legacy.onaudioprocess = (event) => {
        handle(new Float32Array(event.inputBuffer.getChannelData(0)));
      };
      source.connect(legacy);
      legacy.connect(ctx.destination);
      this.node = legacy;
    }
  }

  private pushFrame(frame: Float32Array): void {
    if (this.segment.length === 0) return;
    this.segment.push(frame.slice());
    this.segmentSamples += frame.length;
    // Force-cut a rambling segment even without a pause in sight.
    if (this.segmentSamples >= (this.rate * MAX_SEGMENT_MS) / 1000) {
      this.emit(false);
    }
  }

  private pushPreRoll(frame: Float32Array): void {
    if (frame.length >= this.preRoll.length) {
      this.preRoll.set(frame.subarray(frame.length - this.preRoll.length));
      return;
    }
    this.preRoll.copyWithin(0, frame.length);
    this.preRoll.set(frame, this.preRoll.length - frame.length);
  }

  private dropSegment(): void {
    this.segment = [];
    this.segmentSamples = 0;
    this.voicedInSegment = false;
  }

  /** Hand the assembled segment to the caller at a clean 16 kHz. */
  private emit(final: boolean): void {
    if (this.segment.length === 0) return;
    const flat = new Float32Array(this.segmentSamples);
    let offset = 0;
    for (const chunk of this.segment) {
      flat.set(chunk, offset);
      offset += chunk.length;
    }
    this.dropSegment();
    // A phrase cut starts the next segment from the silence gap's tail, so
    // a word cut in half still flows into the next transcription.
    const carry = Math.min(this.preRoll.length, flat.length);
    this.preRoll = flat.slice(flat.length - carry);
    this.segment = [this.preRoll.slice()];
    this.segmentSamples = this.preRoll.length;
    const pcm =
      this.rate === 16000 ? flat : resampleLinear(flat, this.rate, 16000);
    this.events.onSegment(pcm, final);
  }

  stop(): void {
    this.stopped = true;
    this.dropSegment();
    this.stream?.getTracks().forEach((track) => track.stop());
    if (this.node) {
      this.node.disconnect();
      if (this.node instanceof AudioWorkletNode) this.node.port.close();
    }
    void this.ctx?.close().catch(() => undefined);
    if (this.url !== null) URL.revokeObjectURL(this.url);
    this.node = null;
    this.ctx = null;
    this.stream = null;
    this.url = null;
  }

  /**
   * While the assistant is talking the gate runs in barge mode: only a
   * sustained, louder signal (not the room, not the speakers' AEC residue)
   * interrupts. Back to plain listening for the next utterance.
   */
  setBarge(on: boolean): void {
    this.gate.setMode(on ? "barge" : "listen");
  }
}

/**
 * Segment → text, strictly FIFO (Ollama serializes audio work anyway).
 * The final segment — or an explicit `finish()` when the utterance ended
 * on silence — settles the utterance: `onSettled` fires when the queue has
 * drained, which is the caller's cue to auto-send. After `stop()` every
 * callback is silenced and the in-flight request aborted: a late
 * transcription must never fill the composer or send a message behind the
 * user's back.
 */
export class Transcriber {
  private queue: Float32Array[] = [];
  private running = false;
  private finalSeen = false;
  /** The current utterance already settled — a repeat `finish()` is noise. */
  private settled = false;
  private stopped = false;
  private abort: AbortController | null = null;
  private opts: {
    model?: string;
    onText(text: string): void;
    onSettled(): void;
    onError(message: string): void;
  };

  constructor(opts: Transcriber["opts"]) {
    this.opts = opts;
  }

  submit(pcm: Float32Array, final: boolean): void {
    if (this.stopped) return;
    this.queue.push(pcm);
    this.settled = false; // new content: a later settle is legitimate
    if (final) this.finalSeen = true;
    void this.drain();
  }

  /**
   * The utterance is over even though its last segment was silence —
   * settle as soon as the queue drains, with no extra transcription.
   * One-shot: repeats for an already-settled utterance are ignored.
   */
  finish(): void {
    if (this.stopped || this.settled) return;
    this.finalSeen = true;
    void this.drain();
  }

  /** Segments still waiting for (or running) a transcription. */
  get pending(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  stop(): void {
    this.stopped = true;
    this.finalSeen = false;
    this.queue = [];
    this.abort?.abort();
  }

  private async drain(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const pcm = this.queue[0];
        const text = await this.transcribe(pcm);
        if (this.stopped) return; // stop() landed mid-flight: no callbacks
        this.queue.shift();
        if (text !== null) this.opts.onText(text);
      }
      if (!this.stopped && this.finalSeen) {
        this.finalSeen = false;
        this.settled = true;
        this.opts.onSettled();
      }
    } finally {
      this.running = false;
    }
  }

  private async transcribe(pcm: Float32Array): Promise<string | null> {
    const wav = encodeWav(pcm, 16000);
    const form = new FormData();
    form.set(
      "file",
      new Blob([wav as unknown as BlobPart], { type: "audio/wav" }),
      "utterance.wav",
    );
    // A hung Ollama must not wedge the voice session in "speaking".
    const controller = new AbortController();
    this.abort = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 30_000);
    try {
      const response = await fetch("/api/ollama/transcribe", {
        method: "POST",
        headers:
          this.opts.model !== undefined
            ? { "X-Voice-Model": this.opts.model }
            : undefined,
        body: form,
        signal: controller.signal,
      });
      if (this.stopped) return null;
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        this.opts.onError(body?.error ?? "The transcription failed.");
        return null;
      }
      const data = (await response.json()) as { text?: unknown };
      return typeof data.text === "string" ? data.text : null;
    } catch {
      if (this.stopped) return null;
      this.opts.onError(
        timedOut
          ? "Transcription timed out — the voice model may be busy."
          : "The connection to the local server was lost.",
      );
      return null;
    } finally {
      clearTimeout(timer);
      if (this.abort === controller) this.abort = null;
    }
  }
}

/**
 * Take whole sentence pieces up to `maxChars` (always at least one —
 * pieces are ≤ the chunk cap, so the first one always fits). Pieces
 * arrive pre-trimmed from `chunkForSpeech`, so joining with a single
 * space is word-exact: nothing is ever split or duplicated at a batch
 * boundary.
 */
export function takeBatch(
  pieces: readonly string[],
  maxChars: number,
): { text: string; taken: number } {
  let text = "";
  let taken = 0;
  for (const piece of pieces) {
    const next = taken === 0 ? piece : `${text} ${piece}`;
    if (taken > 0 && next.length > maxChars) break;
    text = next;
    taken += 1;
  }
  return { text, taken };
}

/**
 * The whole reply as request-sized batches: sentence pieces (≤ 280
 * chars each, already stripped of markdown by `chunkForSpeech`) packed
 * under the speech route's 4000-char cap. Always at least one batch
 * for speakable text, never a split sentence — every batch boundary
 * falls between whole sentences, so no word is ever cut in half.
 */
export function batchForSpeech(text: string): string[] {
  const pieces = chunkForSpeech(text);
  const batches: string[] = [];
  let rest = pieces;
  while (rest.length > 0) {
    const { text: batch, taken } = takeBatch(rest, MAX_BATCH_CHARS);
    batches.push(batch);
    rest = rest.slice(taken);
  }
  return batches;
}

/**
 * What one synthesis attempt ended up carrying: the batch's whole PCM
 * payload (nothing has been heard yet — audio is only ever scheduled
 * once *every* batch exists), a barge/mute abort, or a failure message.
 */
type SynthResult =
  | { status: "ok"; samples: Float32Array }
  | { status: "aborted" }
  | { status: "failed"; message: string };

/** A plain delay; callers re-check their stop guard when it resolves. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Read a raw 24 kHz s16le body to one Float32Array. Aborts and dead
 * bodies are reported, never thrown: the caller decides what a failure
 * costs (retry, give up, stay silent).
 */
async function readPcm(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<SynthResult> {
  const reader = body.getReader();
  const parts: Float32Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        return { status: "aborted" };
      }
      const samples = pcm16ToFloat32(value);
      parts.push(samples);
      total += samples.length;
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return {
      status: "failed",
      message: "Speech synthesis was interrupted.",
    };
  }
  if (signal.aborted) return { status: "aborted" };
  if (total === 0) {
    return {
      status: "failed",
      message: "The speech model returned no audio.",
    };
  }
  const merged = new Float32Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return { status: "ok", samples: merged };
}

/**
 * Strictly sequential speech: acknowledge → generate → synthesize →
 * play. Nothing is synthesized while the reply generates (the CPU is
 * the chat model's alone), and playback starts only once *every* batch
 * has been synthesized into memory — so audio can never outrun the
 * synthesizer and the reply is gap-free by construction. One playhead
 * carries across batches anyway, so a chained schedule joins with no
 * gap and no overlap.
 */
export class VoiceSpeaker {
  /** The cached acknowledgment PCM (null until `warmAck` has it). */
  private ack: Float32Array | null = null;
  /** In-flight acknowledgment synthesis (one request, shared). */
  private ackWarm: Promise<void> | null = null;
  private ackAbort: AbortController | null = null;
  /** Batches still to synthesize for the current reply (serial order). */
  private queue: string[] = [];
  /** PCM of every finished batch — playback waits for all of it. */
  private buffered: Float32Array[] = [];
  /** A synthesis loop is running (never two). */
  private running = false;
  /** Continuous scheduling position across sources, in context time. */
  private nextStart = 0;
  private ctx: AudioContext | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private abort: AbortController | null = null;
  /** Bumped by `stop()` so an interrupted send never reports `onIdle`. */
  private stopCount = 0;
  private opts: {
    onIdle(): void;
    onError(message: string): void;
  };

  constructor(opts: VoiceSpeaker["opts"]) {
    this.opts = opts;
  }

  /** True while anything is pending: queued, synthesizing, or playing. */
  get busy(): boolean {
    return (
      this.running ||
      this.queue.length > 0 ||
      this.buffered.length > 0 ||
      this.sources.size > 0
    );
  }

  /**
   * Synthesize the acknowledgment once, while the CPU is idle, so the
   * first send can speak it from memory with no request and no wait.
   * Failures are swallowed: the ack is a nicety, never an error.
   */
  warmAck(): Promise<void> {
    this.ackWarm ??= this.fetchAck();
    return this.ackWarm;
  }

  private async fetchAck(): Promise<void> {
    const controller = new AbortController();
    this.ackAbort = controller;
    try {
      const response = await fetch("/api/ollama/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: ACK_TEXT }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) return;
      const result = await readPcm(response.body, controller.signal);
      if (result.status === "ok") this.ack = result.samples;
    } catch {
      // Not warm: `acknowledge()` stays a no-op for this session.
    }
  }

  /**
   * Say "Working on it" the instant a message goes out — pure playback
   * of memory, so it costs the generating chat model nothing. Before
   * the warm-up lands this is silently skipped (the reply still comes).
   */
  acknowledge(): void {
    const samples = this.ack;
    if (samples === null || samples.length === 0) return;
    this.ctx ??= new AudioContext();
    const ctx = this.ctx;
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const buffer = ctx.createBuffer(1, samples.length, TTS_RATE);
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    if (this.nextStart < ctx.currentTime + 0.02) {
      this.nextStart = ctx.currentTime + 0.02;
    }
    source.start(this.nextStart);
    this.nextStart += buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      this.settleIfDone();
    };
  }

  /**
   * Hand the *complete* reply to the speaker: it is cut into
   * request-sized batches, synthesized one after another, and only
   * when the last batch exists in memory does playback begin. Calls
   * append, so a second reply never clobbers one still in flight.
   */
  speak(text: string): void {
    const batches = batchForSpeech(text);
    if (batches.length === 0) return; // nothing sayable (e.g. code-only)
    this.queue.push(...batches);
    this.pump();
  }

  /** Barge-in / mute: everything stops immediately. */
  stop(): void {
    this.stopCount += 1;
    this.queue = [];
    this.buffered = [];
    this.abort?.abort();
    for (const source of this.sources) {
      source.onended = null; // an interrupt must never report idle
      try {
        source.stop();
      } catch {
        // already ended
      }
    }
    this.sources.clear();
    this.nextStart = 0;
  }

  /** Release the audio context (session teardown). */
  close(): void {
    this.stop();
    this.ackAbort?.abort();
    this.ackAbort = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }

  /** Start the synthesis loop unless one is already running. */
  private pump(): void {
    if (this.running) return;
    void this.runLoop();
  }

  /**
   * Synthesize every queued batch serially, then schedule all of the
   * buffered audio at once. `stops` snapshots the interrupt counter:
   * a `stop()` mid-flight makes every later step a no-op, and a reply
   * that arrives while this loop is exiting is re-pumped from `finally`
   * (its own `pump()` was swallowed by the `running` guard).
   */
  private async runLoop(): Promise<void> {
    this.running = true;
    const stops = this.stopCount;
    try {
      while (this.queue.length > 0) {
        if (stops !== this.stopCount) return;
        const text = this.queue[0];
        const outcome = await this.synthBatch(text, stops);
        if (stops !== this.stopCount) return;
        this.queue.shift();
        if (outcome.status === "ok") {
          this.buffered.push(outcome.samples);
        } else if (outcome.status === "failed") {
          // The server had its full chance (3 tries): one clear error,
          // the rest of this reply is given up rather than half-said.
          this.opts.onError(outcome.message);
          this.queue = [];
          break;
        }
      }
      if (stops !== this.stopCount) return;
      this.startPlayback();
    } finally {
      this.running = false;
      if (this.queue.length > 0) this.pump();
    }
  }

  /** One batch, retried while none of its audio can have been heard. */
  private async synthBatch(text: string, stops: number): Promise<SynthResult> {
    let outcome: SynthResult = {
      status: "failed",
      message: "Speech synthesis failed.",
    };
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0) {
        await wait(RETRY_DELAY_MS * 2 ** (attempt - 1));
        if (stops !== this.stopCount) return { status: "aborted" };
      }
      outcome = await this.synth(text);
      if (stops !== this.stopCount) return { status: "aborted" };
      if (outcome.status !== "failed") break;
      if (attempt >= MAX_BATCH_RETRIES) break;
    }
    return outcome;
  }

  /** One synthesis request: raw PCM in, one buffer's worth out. */
  private async synth(text: string): Promise<SynthResult> {
    const controller = new AbortController();
    this.abort = controller;
    try {
      const response = await fetch("/api/ollama/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        return {
          status: "failed",
          message: body?.error ?? "Speech synthesis failed.",
        };
      }
      return await readPcm(response.body, controller.signal);
    } catch {
      if (controller.signal.aborted) return { status: "aborted" };
      return {
        status: "failed",
        message: "Speech synthesis failed — Ollama may be busy.",
      };
    } finally {
      if (this.abort === controller) this.abort = null;
    }
  }

  /**
   * Every synthesized sample exists — schedule it all now, on one
   * playhead, before a single frame is heard. Nothing can underrun:
   * playback only ever starts with the whole reply in memory.
   */
  private startPlayback(): void {
    const ctx = (this.ctx ??= new AudioContext());
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    if (this.buffered.length === 0) {
      // Every batch failed (one error already reported): hand the
      // floor back. `running` is still true inside the loop, so the
      // guarded `settleIfDone` would swallow this — but only fire when
      // no earlier source (the ack) is still audible; its `onended`
      // will settle once `running` has dropped.
      if (this.sources.size === 0) this.opts.onIdle();
      return;
    }
    if (this.nextStart < ctx.currentTime + 0.02) {
      this.nextStart = ctx.currentTime + 0.02;
    }
    for (const samples of this.buffered) {
      const buffer = ctx.createBuffer(1, samples.length, TTS_RATE);
      buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(this.nextStart);
      this.nextStart += buffer.duration;
      this.sources.add(source);
      source.onended = () => {
        this.sources.delete(source);
        this.settleIfDone();
      };
    }
    this.buffered = [];
  }

  /** Fire `onIdle` only once nothing is queued, buffered, or playing. */
  private settleIfDone(): void {
    if (
      this.running ||
      this.queue.length > 0 ||
      this.buffered.length > 0 ||
      this.sources.size > 0
    ) {
      return;
    }
    this.opts.onIdle();
  }
}
