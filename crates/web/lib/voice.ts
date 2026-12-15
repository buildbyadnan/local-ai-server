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
 * - `VoiceSpeaker` — reply pieces → batched POSTs to /api/ollama/speech
 *   → raw 24 kHz PCM streamed into scheduled AudioBuffers. The first
 *   batch waits only for one sentence's worth of text — the voice must
 *   start *with* the reply, not after 300 characters of it — later
 *   batches keep the per-request TTFB (~2 s) off the sentence cadence,
 *   and the next batch starts synthesizing the moment the previous one
 *   completes. A batch that fails outright is retried before it is ever
 *   considered spoken, so no text is dropped.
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
/** Later batches accumulate until they justify a request (TTFB amortised). */
const START_BATCH_CHARS = 300;
/** …or this long, so a slowly generating reply still starts speaking. */
const BATCH_BACKSTOP_MS = 2_000;
/**
 * The *first* batch answers for only one good sentence: the reply's
 * voice has to begin with its text, so waiting for 300 characters
 * (measured: +5.1 s before the first request even went out) is wrong.
 */
const FIRST_BATCH_CHARS = 120;
/** …with a shorter backstop for a slowly generating first sentence. */
const FIRST_BACKSTOP_MS = 1_500;
/** A batch whose request failed is retried this many extra times… */
const MAX_BATCH_RETRIES = 2;
/** …after this long, doubling per attempt (500 ms, then 1 s). */
const RETRY_DELAY_MS = 500;
/**
 * When every try failed *before any of the batch's audio was heard*,
 * the batch's text goes back to the head of the queue and is sent
 * again after a backoff — this many times — before the reply gives up
 * on it (and says so once). Text is only ever dropped once the server
 * has had every chance to speak it; a partial batch is never replayed,
 * because repeating words is worse than a rare gap.
 */
const MAX_BATCH_RESENDS = 2;
/** Cap for the resend backoff (1 s, 2 s — and whatever follows). */
const MAX_RESEND_DELAY_MS = 4_000;
/** /api/ollama/speech caps input at 4000 chars — stay under it. */
const MAX_BATCH_CHARS = 3_800;
/**
 * Seconds of audio held back before the reply's first source starts.
 * A second request is expected to pay its own TTFB (~1.7–2.3 s warm)
 * at the junction, and this lead is what absorbs it; a single-request
 * reply (short answers, batched whole) starts fast instead.
 */
const LEAD_MORE_COMING = 1.5;
const LEAD_SINGLE = 0.6;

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
 * Feeds a streaming reply into the speaker one sentence at a time: deltas
 * accumulate, and every completed sentence (≤ the TTS chunk cap) is spoken
 * immediately. `flush()` speaks whatever remains when the reply ends.
 */
export class SpeechQueue {
  private buffer = "";
  private speak: (text: string) => void;

  constructor(speak: (text: string) => void) {
    this.speak = speak;
  }

  push(delta: string): void {
    if (!delta) return;
    this.buffer += delta;
    const cut = findSentenceCut(this.buffer);
    if (cut > 0) {
      const spoken = this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut);
      for (const chunk of chunkForSpeech(spoken)) this.speak(chunk);
    }
  }

  flush(): void {
    const rest = this.buffer;
    this.buffer = "";
    for (const chunk of chunkForSpeech(rest)) this.speak(chunk);
  }

  reset(): void {
    this.buffer = "";
  }
}

/** Index just past the last complete sentence in `text`, or 0. */
function findSentenceCut(text: string): number {
  const regex = /[.!?…]+["')\]]?\s+/g;
  let cut = 0;
  for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
    cut = match.index + match[0].length;
  }
  return cut;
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

/** First-audio hold-back: cover the next request's TTFB if one is due. */
export function leadSeconds(moreComing: boolean): number {
  return moreComing ? LEAD_MORE_COMING : LEAD_SINGLE;
}

/**
 * What one synthesis attempt ended up doing. `played` is true when any
 * of that batch's audio reached the speakers — such a batch must never
 * be sent again (repeating words), while a failure with `played: false`
 * is safe to retry word-for-word.
 */
type SynthOutcome =
  | { status: "ok" }
  | { status: "aborted" }
  | { status: "failed"; message: string; played: boolean };

/** A plain delay; callers re-check their stop guard when it resolves. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Speak a streamed reply as it arrives, in as few synthesis requests as
 * the text allows. Sentence pieces batch together (TTFB ≈ 2 s is paid
 * per batch, not per sentence), the next batch goes out the moment the
 * previous one finishes *synthesizing* — never waiting for playback —
 * and a single playhead carries across requests so audio joins with no
 * gap and no overlap.
 */
export class VoiceSpeaker {
  /** Sentence pieces waiting for a batch. */
  private pieces: string[] = [];
  /** When the oldest waiting piece arrived (backstop for slow streams). */
  private firstPieceAt: number | null = null;
  /** A batch is being synthesized right now (serial: never two). */
  private inflight = false;
  /** The reply stream ended — no more pieces will arrive. */
  private streamEnded = false;
  /** The reply's first source is scheduled (the lead applies only once). */
  private started = false;
  /** Continuous scheduling position across batches, in context time. */
  private nextStart = 0;
  private ctx: AudioContext | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private abort: AbortController | null = null;
  /** Bumped by `stop()` so an interrupted send never reports `onIdle`. */
  private stopCount = 0;
  /** Batches that failed outright in a row (the resend budget spent). */
  private failStreak = 0;
  /** No attempt may go out before this time (backoff after a failure). */
  private cooldownUntil = 0;
  /** The backoff timer that will try the re-queued text again. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private opts: {
    onIdle(): void;
    onError(message: string): void;
  };

  constructor(opts: VoiceSpeaker["opts"]) {
    this.opts = opts;
  }

  /** True while anything is pending: queued, synthesizing, or playing. */
  get busy(): boolean {
    return this.inflight || this.pieces.length > 0 || this.sources.size > 0;
  }

  /** One sentence piece of the streamed reply. */
  speak(text: string): void {
    if (!text) return;
    this.pieces.push(text);
    this.firstPieceAt ??= performance.now();
    this.maybeSend();
  }

  /** The reply stream ended: send the remainder once it is due. */
  replyDone(): void {
    this.streamEnded = true;
    this.maybeSend();
  }

  /** Barge-in / mute: everything stops immediately. */
  stop(): void {
    this.stopCount += 1;
    this.pieces = [];
    this.firstPieceAt = null;
    this.streamEnded = false;
    this.started = false;
    this.nextStart = 0;
    this.failStreak = 0;
    this.cooldownUntil = 0;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.abort?.abort();
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // already ended
      }
    }
    this.sources.clear();
  }

  /** Release the audio context (session teardown). */
  close(): void {
    this.stop();
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }

  /** Send a batch when one is due; otherwise wait for more text. */
  private maybeSend(): void {
    if (this.inflight) return;
    // A failed batch's backoff owns the next attempt — no clock read
    // on the hot path while none is armed.
    if (this.cooldownUntil > 0 && performance.now() < this.cooldownUntil) {
      return;
    }
    if (this.pieces.length === 0) {
      this.settleIfDone();
      return;
    }
    const chars = this.pieces.reduce((n, piece) => n + piece.length + 1, 0);
    const waited =
      this.firstPieceAt === null ? 0 : performance.now() - this.firstPieceAt;
    // Until the reply's first audio exists, the batch answers for one
    // sentence only — the voice has to start with the text, not after
    // 300 characters of it. Later batches amortise the TTFB again.
    const target = this.started ? START_BATCH_CHARS : FIRST_BATCH_CHARS;
    const backstop = this.started ? BATCH_BACKSTOP_MS : FIRST_BACKSTOP_MS;
    if (
      this.streamEnded ||
      chars >= target ||
      waited >= backstop
    ) {
      void this.send();
    }
  }

  private async send(): Promise<void> {
    const { text, taken } = takeBatch(this.pieces, MAX_BATCH_CHARS);
    this.pieces.splice(0, taken);
    if (this.pieces.length === 0) this.firstPieceAt = null;
    const moreComing = !this.streamEnded || this.pieces.length > 0;
    this.inflight = true;
    const stops = this.stopCount;
    let outcome: SynthOutcome = { status: "ok" };
    try {
      if (text) {
        for (let attempt = 0; ; attempt += 1) {
          if (attempt > 0) {
            await wait(RETRY_DELAY_MS * 2 ** (attempt - 1));
            if (stops !== this.stopCount) return; // barge/mute landed
          }
          outcome = await this.synth(text, moreComing);
          // A barge/mute during the attempt owns the state: never keep
          // retrying (and never hold `busy` for a retry delay).
          if (stops !== this.stopCount) return;
          // Retry only while none of this batch has been heard — a
          // replay of already-played audio would repeat words.
          if (outcome.status !== "failed" || outcome.played) break;
          if (attempt >= MAX_BATCH_RETRIES) break;
        }
      }
    } finally {
      this.inflight = false;
    }
    // An interrupted send must not claim the reply finished — the
    // barge/mute handler owns the state after a stop().
    if (stops !== this.stopCount) return;
    if (outcome.status === "failed") {
      if (!this.resend(text, outcome)) return; // backoff owns the next try
    } else {
      this.failStreak = 0; // a spoken batch clears the failure streak
    }
    this.maybeSend();
  }

  /**
   * A batch failed. While none of it was heard, its text returns to the
   * head of the queue (word order intact) and a backoff timer re-sends
   * it — otherwise the batch is given up on with a single error and the
   * reply moves on. Returns false when a timer now owns the next try.
   */
  private resend(
    text: string,
    outcome: Extract<SynthOutcome, { status: "failed" }>,
  ): boolean {
    this.failStreak += 1;
    if (outcome.played || this.failStreak > MAX_BATCH_RESENDS) {
      // Either part of the batch was already spoken (replaying it would
      // repeat words) or the server has had its full chance: this text
      // cannot be spoken — tell the user once and move on.
      this.opts.onError(outcome.message);
      return true;
    }
    this.pieces.unshift(text);
    this.firstPieceAt ??= performance.now();
    const delayMs = Math.min(
      RETRY_DELAY_MS * 2 ** this.failStreak,
      MAX_RESEND_DELAY_MS,
    );
    this.cooldownUntil = performance.now() + delayMs;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.maybeSend();
    }, delayMs);
    return false;
  }

  /**
   * One synthesis request: stream PCM into scheduled buffers and return
   * as soon as the body ends — playback keeps going on its own, which is
   * what lets the next batch start synthesizing before this one is heard.
   * The outcome reports whether any of *this* batch's audio made it to
   * the speakers, which is what makes a retry word-exact (only a batch
   * nobody has heard yet may be sent again).
   */
  private async synth(text: string, moreComing: boolean): Promise<SynthOutcome> {
    this.ctx ??= new AudioContext();
    const ctx = this.ctx;
    if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
    const controller = new AbortController();
    this.abort = controller;
    let response: Response;
    try {
      response = await fetch("/api/ollama/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) return { status: "aborted" };
      return {
        status: "failed",
        message: "Speech synthesis failed — Ollama may be busy.",
        played: false,
      };
    }
    if (!response.ok || !response.body) {
      const body = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      return {
        status: "failed",
        message: body?.error ?? "Speech synthesis failed.",
        played: false,
      };
    }

    const lead = leadSeconds(moreComing);
    const leadSamples = Math.round(24000 * lead);
    // Under CPU contention synthesis runs below realtime: waiting for
    // `leadSamples` could take many wall seconds and the buffer would
    // drain again anyway — start after this long regardless, with
    // whatever has accumulated (a partial lead beats a silent voice).
    const leadWallMs = lead * 1000 + 1000;
    const reader = response.body.getReader();
    const pending: Float32Array[] = [];
    let buffered = 0;
    let firstByteAt: number | null = null;
    /** True once any of *this* batch's audio reached the speakers. */
    let heard = false;

    /** Schedule what has accumulated, keeping `nextStart` continuous. */
    const flush = (): void => {
      if (buffered === 0) return;
      const samples = new Float32Array(buffered);
      let offset = 0;
      for (const piece of pending) {
        samples.set(piece, offset);
        offset += piece.length;
      }
      pending.length = 0;
      buffered = 0;
      const buffer = ctx.createBuffer(1, samples.length, 24000);
      buffer.copyToChannel(samples, 0);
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
      this.started = true;
      heard = true;
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (controller.signal.aborted) {
          await reader.cancel().catch(() => undefined);
          return { status: "aborted" };
        }
        const samples = pcm16ToFloat32(value);
        pending.push(samples);
        buffered += samples.length;
        firstByteAt ??= performance.now();
        // The reply's first audio waits out the lead so the next batch's
        // TTFB lands inside it; every later flush trickles at ~100 ms.
        if (this.started) {
          if (buffered >= 2400) flush();
        } else if (
          buffered >= Math.max(leadSamples, 2400) ||
          (buffered >= 2400 &&
            performance.now() - (firstByteAt ?? 0) >= leadWallMs)
        ) {
          flush();
        }
      }
    } catch {
      // The body died mid-stream: whatever of this batch was scheduled
      // stays scheduled (the caller must not replay it), the rest failed.
      await reader.cancel().catch(() => undefined);
      return {
        status: "failed",
        message: "Speech synthesis was interrupted.",
        played: heard,
      };
    }
    // Barge-in landed on the last read: schedule nothing more — the
    // interrupt already silenced everything it knew about.
    if (controller.signal.aborted) return { status: "aborted" };
    if (!heard) {
      // A 200 with no samples would otherwise swallow the batch's text.
      return {
        status: "failed",
        message: "The speech model returned no audio.",
        played: false,
      };
    }
    flush(); // synthesis done: schedule the tail and let playback run
    return { status: "ok" };
  }

  /** Fire `onIdle` only once the reply is fully synthesized *and* played. */
  private settleIfDone(): void {
    if (
      !this.streamEnded ||
      this.inflight ||
      this.pieces.length > 0 ||
      this.sources.size > 0
    ) {
      return;
    }
    this.streamEnded = false;
    this.firstPieceAt = null;
    this.started = false; // the next reply earns its own lead
    this.failStreak = 0; // a finished reply starts the next one clean
    this.cooldownUntil = 0;
    this.opts.onIdle();
  }
}
