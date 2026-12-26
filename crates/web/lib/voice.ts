/**
 * The browser half of the voice layer (M15): three engines, no React.
 *
 * - `MicListener` — getUserMedia → 16 kHz mono frames → `VoiceGate` →
 *   phrase-sized PCM segments. Segmentation is the latency trick: chunks
 *   are cut at natural pauses *while the user is still speaking* and
 *   handed to `Transcriber`, so by the time the user stops, everything
 *   but the last phrase is already transcribed.
 * - `Transcriber` — FIFO of segments → WAV (`encodeWav`) →
 *   POST /api/ollama/transcribe → plain text.
 * - `VoiceSpeaker` — streaming sentences to the local TTS sidecar:
 *   every completed sentence of the reply is POSTed to /api/tts the
 *   moment it exists and spoken there (espeak via pyttsx3, played by
 *   pw-play), so the voice trails generation by one sentence instead of
 *   waiting for the whole reply. The sidecar's /health poll is what
 *   tells us when playback has really ended.
 *
 * Half-duplex by design: the mic closes the moment a message goes out
 * and reopens only when the reply's speech is done, so the transcript
 * can never hear the assistant answering. Interruption is therefore
 * button-only (talking over the reply is not a thing any more).
 *
 * Nothing here touches the disk: audio is synthesized in the sidecar's
 * temp dir and never held in the browser.
 */
import {
  chunkForSpeech,
  encodeWav,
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
   * Barge mode: only a sustained, louder signal (not the room, not the
   * speakers' AEC residue) counts as speech. Dormant under half-duplex —
   * the mic is closed while the assistant talks, so interruption happens
   * on the buttons (Stop / mic) instead. The mode stays with the gate
   * for a possible full-duplex return.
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

/** Index just past the last complete sentence in `text`, or 0. */
export function findSentenceCut(text: string): number {
  const regex = /[.!?…]+["')\]]?\s+/g;
  let cut = 0;
  for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
    cut = match.index + match[0].length;
  }
  return cut;
}

/** The speaker's phase, exactly as the conversation renders it. */
export type SpeakerPhase = "idle" | "thinking" | "replying";

export interface SpeakerEvents {
  /**
   * Phase change. `thinking`/`replying` mirror straight into VoiceState;
   * `idle` means this reply's speech has fully finished — the mic may
   * come back and the floor is free again.
   */
  onPhase(phase: SpeakerPhase): void;
  /** The sidecar rejected a sentence even after the route's revive-retry. */
  onError(message: string): void;
}

/** How often the sidecar is asked whether anything is still playing. */
const HEALTH_POLL_MS = 300;

/**
 * Feeds a streaming reply to the local TTS sidecar one sentence at a
 * time: deltas accumulate, every completed sentence is POSTed to
 * /api/tts the moment it exists, and `flush()` speaks the tail when the
 * reply ends. The sidecar's FIFO paces playback — the browser never
 * waits for audio, it just keeps sentences arriving in order, so the
 * first spoken word trails generation by one sentence (~1–2 s).
 *
 * Nothing here decodes or plays audio; espeak and pw-play live in the
 * sidecar (`services/tts/server.py`). This class only talks to the two
 * Next routes and reports phases:
 *
 * - `push()` → `thinking` (the model is working, no sentence yet);
 * - first POST → `replying` (speech is imminent — the sidecar answers
 *   in ~10 ms and starts playing);
 * - after `flush()`, once every POST has been made, it polls
 *   /api/tts/health until the sidecar says nothing is playing, then →
 *   `idle`. That poll is the whole reason `idle` is trustworthy: the
 *   browser cannot hear the room, the sidecar can.
 *
 * `stop()` is instant (interrupt/mute/unmount): it settles to `idle`
 * immediately and cuts the sidecar — the mic can come back the moment
 * the user asks for quiet, not when a request would have finished.
 */
export class VoiceSpeaker {
  private events: SpeakerEvents;
  /** Reply text not yet cut into sentences. */
  private buffer = "";
  private phase: SpeakerPhase = "idle";
  /** `flush()` asked for the tail to go out with the next drain. */
  private wantFlush = false;
  /** Bumped by stop()/close(): in-flight work is abandoned at once. */
  private generation = 0;
  /** Bumped per reply: a stale playback poll must never settle a new one. */
  private replyId = 0;
  /** One drain at a time — POSTs go out strictly in order. */
  private pumping = false;
  /** A POST failed after the route's revive-retry: stop trying this reply. */
  private failed = false;
  /** The in-flight POST — `stop()` chains its /stop behind it. */
  private inflight: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(events: SpeakerEvents) {
    this.events = events;
  }

  /** True while this reply still owns the room (speak or generate). */
  get busy(): boolean {
    return this.phase !== "idle";
  }

  /** One streaming delta: cut out and speak every sentence it completes. */
  push(delta: string): void {
    if (this.closed || !delta) return;
    // Every push supersedes any playback watch still running: only the
    // current reply may settle the session (a queued follow-up reply
    // must not be cut short by the previous one's poll).
    this.replyId += 1;
    if (this.phase === "idle") {
      this.failed = false;
      this.setPhase("thinking");
    }
    this.buffer += delta;
    this.pump();
  }

  /** The reply ended: speak whatever is left, then watch for silence. */
  flush(): void {
    if (this.closed || this.phase === "idle") return;
    this.wantFlush = true;
    this.pump();
  }

  /** Interrupt: kill playback, drop everything pending, settle now. */
  stop(): void {
    if (this.closed) return;
    this.halt(true);
    this.cutAudio();
  }

  /**
   * The session is going away: silent teardown, no events. Emitting
   * `idle` here would make the conversation reopen the mic while the
   * component is unmounting — a live track nobody owns.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.halt(false);
    this.cutAudio();
  }

  /** Drop everything pending; report `idle` only when asked to. */
  private halt(emit: boolean): void {
    this.generation += 1;
    this.replyId += 1;
    this.buffer = "";
    this.wantFlush = false;
    this.failed = false;
    this.cancelPoll();
    if (this.phase !== "idle") {
      if (emit) this.setPhase("idle");
      else this.phase = "idle";
    }
  }

  /**
   * Two /stop POSTs: one immediately (cut what is playing *now*), one
   * chained behind the in-flight sentence POST — if that sentence lands
   * at the sidecar after our first /stop, the second clears it too.
   * Never throws: an unreachable sidecar is already silent.
   */
  private cutAudio(): void {
    const id = this.replyId;
    const postStop = (): void => {
      void fetch("/api/tts/stop", {
        method: "POST",
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
    };
    postStop();
    const pending = this.inflight;
    if (pending) {
      void pending.catch(() => undefined).then(() => {
        // A new reply may have started in the meantime — its own
        // sentences must not be cut by our late /stop.
        if (this.replyId === id) postStop();
      });
    }
  }

  private setPhase(next: SpeakerPhase): void {
    if (this.phase === next) return;
    this.phase = next;
    if (next !== "replying") this.cancelPoll();
    this.events.onPhase(next);
  }

  private cancelPoll(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Kick a drain if none is running; one loop keeps POSTs in order. */
  private pump(): void {
    if (this.pumping || this.closed || this.failed) return;
    this.pumping = true;
    void this.drain()
      .catch(() => undefined) // drain reports failures through onError
      .finally(() => {
        this.pumping = false;
        // flush() (or new text) landed in the last tick — go again.
        if (!this.closed && !this.failed && (this.wantFlush || findSentenceCut(this.buffer) > 0)) {
          this.pump();
        }
      });
  }

  private async drain(): Promise<void> {
    for (;;) {
      const gen = this.generation;
      // Before flush only whole sentences go out; after it the tail too.
      const cut = this.wantFlush ? this.buffer.length : findSentenceCut(this.buffer);
      if (cut <= 0) break;
      const chunks = chunkForSpeech(this.buffer.slice(0, cut));
      this.buffer = this.buffer.slice(cut);
      for (const chunk of chunks) {
        if (this.closed || this.generation !== gen) return;
        if (this.phase === "thinking") this.setPhase("replying");
        try {
          await this.say(chunk);
        } catch (error) {
          if (this.closed || this.generation !== gen) return;
          // The route already revived and retried the sidecar once —
          // a failure here is real: report it, stay quiet, try again
          // on the next reply.
          this.failed = true;
          this.buffer = "";
          this.wantFlush = false;
          this.events.onError(
            error instanceof Error ? error.message : "Couldn't reach the speech service.",
          );
          this.setPhase("idle");
          return;
        }
        if (this.closed || this.generation !== gen) return;
      }
    }
    if (this.wantFlush && !this.closed && !this.failed) {
      this.wantFlush = false;
      this.watchPlayback();
    }
  }

  /** POST one sentence; rejects with the route's error message. */
  private async say(text: string): Promise<void> {
    const work = (async () => {
      const res = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? "The speech service rejected that sentence.");
      }
    })();
    this.inflight = work;
    await work;
  }

  /**
   * Everything is posted; the sidecar alone knows when playback ends.
   * Poll /api/tts/health until it reports silence, then settle. No
   * answer counts as silence — a dead sidecar is not speaking. This
   * also covers a reply with nothing to say (code-only text): earlier
   * speech may still be finishing, and the mic must wait for it.
   */
  private watchPlayback(): void {
    const id = this.replyId;
    const tick = async (): Promise<void> => {
      if (this.stale(id)) return;
      let busy = true;
      try {
        const res = await fetch("/api/tts/health", {
          cache: "no-store",
          signal: AbortSignal.timeout(2_000),
        });
        const body = (await res.json()) as { busy?: unknown };
        busy = body.busy === true;
      } catch {
        busy = false;
      }
      if (this.stale(id)) return;
      if (busy) {
        this.pollTimer = setTimeout(() => void tick(), HEALTH_POLL_MS);
        return;
      }
      this.setPhase("idle");
    };
    void tick();
  }

  /**
   * A poll from a closed, stopped, or superseded reply must not settle
   * it. The generation/reply id alone is the guard: `stop()`, `close()`
   * and every `push()` bump it, so a stale tick can never end a newer
   * reply — and a reply that never posted still settles (its phase may
   * still be `thinking`, which the poll deliberately does not check).
   */
  private stale(id: number): boolean {
    return this.closed || this.replyId !== id;
  }
}
