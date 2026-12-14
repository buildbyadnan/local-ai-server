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
 * - `VoiceSpeaker` — reply chunks → POST /api/ollama/speech → raw 24 kHz
 *   PCM streamed into scheduled AudioBuffers, so playback starts while
 *   Ollama is still synthesizing (TTFB ≈ 0.6 s on the reference machine).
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
/** Playback prebuffer — first audio starts once this much is scheduled. */
const SPEECH_PREBUFFER_MS = 600;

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
 * Speak chunks in order, streaming each one's PCM into scheduled buffers —
 * the first sentence starts playing while the next is still synthesizing.
 */
export class VoiceSpeaker {
  private queue: string[] = [];
  private running = false;
  private ctx: AudioContext | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private abort: AbortController | null = null;
  /** Bumped by `stop()` so an interrupted pump never reports `onIdle`. */
  private stopCount = 0;
  private opts: {
    onIdle(): void;
    onError(message: string): void;
  };

  constructor(opts: VoiceSpeaker["opts"]) {
    this.opts = opts;
  }

  get busy(): boolean {
    return this.running || this.queue.length > 0;
  }

  speak(text: string): void {
    this.queue.push(text);
    void this.pump();
  }

  /** Barge-in / mute: everything stops immediately. */
  stop(): void {
    this.stopCount += 1;
    this.queue = [];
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

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const text = this.queue[0];
        const stops = this.stopCount;
        await this.speakOne(text);
        // Consume the head only if it is still the same chunk: stop() may
        // have cleared the queue (and speak() refilled it) meanwhile.
        if (this.queue[0] === text) this.queue.shift();
        // An interrupted pump must not claim the reply finished — the
        // barge/mute handler owns the state after a stop().
        if (this.queue.length === 0 && this.stopCount === stops) {
          this.opts.onIdle();
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async speakOne(text: string): Promise<void> {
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
      if (controller.signal.aborted) return;
      this.opts.onError("Speech synthesis failed — Ollama may be busy.");
      return;
    }
    if (!response.ok || !response.body) {
      const body = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      this.opts.onError(body?.error ?? "Speech synthesis failed.");
      return;
    }

    const reader = response.body.getReader();
    const pending: Float32Array[] = [];
    let buffered = 0;
    let nextStart = 0;
    let sawEnd = false;
    const ended = new Set<AudioBufferSourceNode>();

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
      if (nextStart < ctx.currentTime + 0.02) nextStart = ctx.currentTime + 0.02;
      source.start(nextStart);
      nextStart += buffer.duration;
      ended.add(source);
      this.sources.add(source);
      source.onended = () => {
        ended.delete(source);
        this.sources.delete(source);
      };
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (controller.signal.aborted) {
        await reader.cancel().catch(() => undefined);
        return;
      }
      const samples = pcm16ToFloat32(value);
      pending.push(samples);
      buffered += samples.length;
      // First audio at ~SPEECH_PREBUFFER_MS, then trickle at 100 ms.
      const should =
        !ended.size && buffered >= (24000 * SPEECH_PREBUFFER_MS) / 1000
          ? true
          : buffered >= 2400;
      if (should) flush();
    }
    sawEnd = true;
    flush();
    // Playback finishes when every scheduled source has ended.
    while (ended.size > 0 || !sawEnd) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (controller.signal.aborted) return;
      if (sawEnd && ended.size === 0) break;
    }
  }
}
