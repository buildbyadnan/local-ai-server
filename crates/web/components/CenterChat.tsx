"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useOllama } from "@/components/ModelProvider";
import ChatText from "@/components/ChatText";
import { StarterCta } from "@/components/Pull";
import {
  VoiceButton,
  VoiceSetup,
  type VoiceState,
} from "@/components/Voice";
import {
  historyStore,
  newSessionId,
  type ChatSession,
} from "@/lib/history";
import { feedChunk, parseJsonLine } from "@/lib/ndjson";
import {
  MicListener,
  Transcriber,
  VoiceSpeaker,
} from "@/lib/voice";

interface Bubble {
  role: "user" | "assistant";
  text: string;
  /** ISO stamp from the session (seeded) or the moment this text appeared. */
  at: string;
  /** Partial answer of a failed stream — kept on screen, never sent back. */
  failed?: boolean;
  /** Reply the user cut short with Stop — real text, shown as "stopped". */
  stopped?: boolean;
  /** M11 — the model that produced this line (stamped at write time);
   *  absent only on pre-M11 seeded messages, which fall back to the
   *  session's model. */
  model?: string;
}

/** One NDJSON line from POST /api/ollama/chat (Ollama's streaming contract). */
interface StreamLine {
  message?: { content?: unknown };
  error?: unknown;
}

type ErrorKind =
  /** transport/validation failure before or during the stream */
  | "send"
  /** Ollama's own {"error"} line (bad tag, server-side failure) */
  | "stream"
  /** HTTP 413 — payload over the proxy's 1 MiB guard rail */
  | "tooLong"
  /** context window exceeded — retrying the same payload fails again */
  | "overflow";

interface ChatError {
  kind: ErrorKind;
  text: string;
}

/** Ollama words context-length failures as {"error": "... context ..."} */
function isOverflow(text: string): boolean {
  return /context|too long|length|exceed/i.test(text);
}

/**
 * The chat pane's inner view: it owns the conversation and the streaming
 * pipeline: guarded send, split-safe NDJSON
 * parsing via `lib/ndjson`, Stop via AbortController, warm-up line, and the
 * honest error states for every failure mode. The provider only carries the
 * coordination flags (streaming, chat-empty, an active pull) so other
 * panels can gate on them.
 *
 * Session lifecycle: `seed` (the session this conversation opens)
 * initializes `messages` and the session id at mount; every write goes
 * through `persist()` — on send (creates the session) and at every stream
 * end (done, Stop, or error), so a reload restores exactly what was on
 * screen. `CenterChat` remounts this component on `key`, so a model or
 * session switch starts a fresh conversation without a reset-effect.
 */
function Conversation({ seed }: { seed: ChatSession | null }) {
  const {
    phase,
    status,
    selected,
    refresh,
    streaming,
    setStreaming,
    setChatEmpty,
    pulling,
    sessionChoice,
    startNewChat,
    removedSessionModel,
  } = useOllama();
  const [draft, setDraft] = useState("");
  const [messages, setMessages] = useState<Bubble[]>(() =>
    (seed?.messages ?? []).map((m) => ({
      role: m.role,
      text: m.content,
      at: m.at,
      model: m.model,
    })),
  );
  /** Mirror of `messages` so async stream callbacks read the live list. */
  const messagesRef = useRef<Bubble[]>(messages);
  const [error, setError] = useState<ChatError | null>(null);
  const [warming, setWarming] = useState(false);
  /** M8: no first token within 2.5 s → the request is probably queued
   *  behind another chat (`OLLAMA_NUM_PARALLEL` default 1). */
  const [queued, setQueued] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  /** Exactly what the last send transmitted — what Retry resends. */
  const payloadRef = useRef<Array<{ role: string; content: string }>>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  /**
   * The session this conversation writes to: the seed's id, the explicitly
   * chosen one, or — for "latest" with nothing stored yet — a fresh id
   * minted on the first send. It must never change mid-conversation, so a
   * session created by another tab is not adopted.
   */
  const sessionRef = useRef<string | null>(
    seed?.id ?? (sessionChoice !== "latest" ? sessionChoice : null),
  );

  /* ── M15 voice session: mic → phrases → transcript → send → spoken ── */
  const [voice, setVoice] = useState<VoiceState>(null);
  const [voiceMuted, setVoiceMuted] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceSetup, setVoiceSetup] = useState(false);
  /** Live mic level for the meter — a ref, never state (no re-renders). */
  const voiceLevelRef = useRef(0);
  const micRef = useRef<MicListener | null>(null);
  const transcriberRef = useRef<Transcriber | null>(null);
  const speakerRef = useRef<VoiceSpeaker | null>(null);
  /** Mirror of `voice` for the engines' async callbacks. */
  const voiceRef = useRef<VoiceState>(null);
  const mutedRef = useRef(false);
  /** The utterance so far — chunks land here, phrase by phrase. */
  const voiceTextRef = useRef("");
  /** Mirror of `streaming` for the settled/send path. */
  const streamingRef = useRef(false);

  const installed = status?.models.map((model) => model.name) ?? [];
  const canSend =
    phase === "ready" &&
    status !== null &&
    status.running &&
    selected !== null &&
    installed.includes(selected);
  // Row 36 (`removedSessionModel`, derived by the provider): the restored
  // session's model isn't on this machine any more — messages stay
  // readable, the composer waits for a model pick.

  /** Single mutation point: state and its live mirror move together. */
  function apply(next: Bubble[]) {
    messagesRef.current = next;
    setMessages(next);
  }

  /**
   * Three write points: create on first send, stamp `updated_at`
   * on every save, and re-write at every stream end — a Stop or a crashed
   * reply survives reload (rows 34/35).
   */
  function persist() {
    if (selected === null) return; // a conversation only exists under a model
    sessionRef.current ??= newSessionId();
    historyStore.saveSession({
      id: sessionRef.current,
      model: selected,
      messages: messagesRef.current.map((m) => ({
        role: m.role,
        content: m.text,
        at: m.at,
        model: m.model,
      })),
    });
  }

  // A conversation must never outlive its component: if the model changes
  // while a reply streams, the unmount cancels the read instead of letting
  // it write into state nobody renders. The voice session dies with it —
  // mic track released, speaker closed, nothing keeps recording.
  useEffect(
    () => () => {
      abortRef.current?.abort();
      micRef.current?.stop();
      transcriberRef.current?.stop();
      speakerRef.current?.close();
    },
    [],
  );

  // Mirror the message count for other panels (switch confirm, rows 32/38).
  useEffect(() => {
    setChatEmpty(messages.length === 0);
  }, [messages.length, setChatEmpty]);

  /**
   * M12 — adopt a write made *elsewhere* (another Chrome profile, another
   * tab) while this conversation sits idle: the server row is the truth,
   * so a reply someone else got here appears without an F5.
   *
   * Two guards keep it from ever fighting the local UI:
   * - never while streaming/warming — the local buffer is authoritative
   *   then, and a mid-reply swap would truncate the text on screen;
   * - only when the remote actually has something this list lacks (more
   *   messages, or a different last one) — our own `persist()` echo has
   *   the same `at` stamps, so it never re-adopts itself into a flicker.
   */
  useEffect(() => {
    if (seed === null || streaming || warming) return;
    if (seed.id !== sessionRef.current) return;
    const remote = seed.messages;
    const local = messagesRef.current;
    const lastRemote = remote[remote.length - 1];
    const lastLocal = local[local.length - 1];
    const remoteIsNewer =
      remote.length > local.length ||
      (lastRemote !== undefined &&
        lastLocal !== undefined &&
        (lastRemote.at !== lastLocal.at ||
          lastRemote.content !== lastLocal.text));
    if (!remoteIsNewer) return;
    apply(
      remote.map((m) => ({
        role: m.role,
        text: m.content,
        at: m.at,
        model: m.model,
      })),
    );
  }, [seed, streaming, warming]);

  // Keep the newest message in view whenever the conversation grows.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  function append(content: string, model: string | null) {
    const prev = messagesRef.current;
    const last = prev[prev.length - 1];
    if (last && last.role === "assistant") {
      apply([
        ...prev.slice(0, -1),
        { ...last, text: last.text + content, failed: false },
      ]);
      return;
    }
    apply([
      ...prev,
      {
        role: "assistant",
        text: content,
        at: new Date().toISOString(),
        model: model ?? undefined,
      },
    ]);
  }

  function run(payload: Array<{ role: string; content: string }>) {
    const controller = new AbortController();
    abortRef.current = controller;
    payloadRef.current = payload;
    // M11: the model named in the request is the model this reply is
    // stamped with — captured once, so a mid-stream picker change can't
    // mislabel the message.
    const answering = selected;
    setStreaming(true);
    streamingRef.current = true;
    setError(null);
    const warm = selected !== null && !(status?.loaded ?? []).includes(selected);
    setWarming(warm);
    setQueued(false);

    // M8 queue state: silence for 2.5 s with no first token means the
    // request is waiting for the model's slot — say so honestly instead of
    // letting the composer sit dead with no explanation. Cleared by the
    // first token, an error, a Stop, or the stream's end.
    const queueTimer = window.setTimeout(() => setQueued(true), 2500);

    // Whether *this* run has appended reply text — Stop may only mark the
    // reply it actually cut short, never an earlier, completed one.
    let producedText = false;
    let loggedBadLine = false;
    /** The complete reply text — speech starts only once this is final. */
    let replyText = "";
    /** Stop / barge-in / unmount cut this run short: silence, not speech. */
    let interrupted = false;

    const handleLine = (line: string) => {
      const parsed = parseJsonLine<StreamLine>(line);
      if (!parsed) {
        // Blank lines are normal framing; a damaged one is logged once per
        // stream and skipped — it must never kill the reply.
        if (line.trim().length > 0 && !loggedBadLine) {
          loggedBadLine = true;
          console.warn("CenterChat: skipping a malformed stream line");
        }
        return;
      }
      if (typeof parsed.error === "string") {
        setError(
          isOverflow(parsed.error)
            ? { kind: "overflow", text: parsed.error }
            : { kind: "stream", text: parsed.error },
        );
        const prev = messagesRef.current;
        const last = prev[prev.length - 1];
        if (last && last.role === "assistant") {
          apply([...prev.slice(0, -1), { ...last, failed: true }]);
        }
        return;
      }
      const content = parsed.message?.content;
      if (typeof content === "string" && content.length > 0) {
        producedText = true;
        window.clearTimeout(queueTimer);
        setQueued(false);
        setWarming(false);
        append(content, answering);
        // Voice: the reply text only *accumulates* here — nothing is
        // synthesized until the stream ends (sequential by design).
        replyText += content;
      }
    };

    fetch("/api/ollama/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: selected, messages: payload }),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as {
            error?: string;
          } | null;
          const text = body?.error ?? "Couldn't reach the model.";
          setError(
            response.status === 413
              ? { kind: "tooLong", text }
              : isOverflow(text)
                ? { kind: "overflow", text }
                : { kind: "send", text },
          );
          return;
        }
        const reader = response.body?.getReader();
        if (!reader) {
          setError({ kind: "stream", text: "The reply stream was empty." });
          return;
        }
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const fed = feedChunk(buffer, decoder.decode(value, { stream: true }));
          buffer = fed.rest;
          fed.lines.forEach(handleLine);
        }
        const flush = feedChunk(buffer, decoder.decode());
        [...flush.lines, flush.rest].forEach(handleLine);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") {
          // Stop / barge-in / unmount asked for quiet — the finally
          // below must not speak the partial text back at them.
          interrupted = true;
          // Row 28: Stop keeps the partial text, no error line, no Retry.
          // Stopped before the first token? Then this run wrote no bubble
          // and the previous reply must stay unmarked.
          if (producedText) {
            const prev = messagesRef.current;
            const last = prev[prev.length - 1];
            if (last && last.role === "assistant") {
              apply([...prev.slice(0, -1), { ...last, stopped: true }]);
            }
          }
          return;
        }
        setError({ kind: "send", text: "The connection to Ollama was lost." });
      })
      .finally(() => {
        window.clearTimeout(queueTimer);
        abortRef.current = null;
        setQueued(false);
        setWarming(false);
        setStreaming(false);
        streamingRef.current = false;
        // Voice: the stream is over — hand the *complete* reply to the
        // speaker once; it synthesizes everything, then plays gap-free.
        // An interrupted run stays silent (see `interrupted` above).
        if (!interrupted) speakReply(replyText);
        persist(); // final write — done, Stop or error, the session is written
        refresh(); // re-read /api/ps so the next send knows it is warm
        afterReply();
      });
  }

  /** Shared send path: the composer's form and the voice loop both land here. */
  function sendMessage(text: string, fromVoice = false) {
    if (!text || streaming || !canSend) return; // rows 12/25
    const payload = [
      ...messagesRef.current
        .filter((m) => !m.failed)
        .map((m) => ({ role: m.role, content: m.text })),
      { role: "user", content: text },
    ];
    // Voice loop: acknowledge out loud *before* generation starts —
    // cached PCM, so it costs the chat model nothing and the wait is
    // never silent. Typed sends stay quiet.
    if (fromVoice && !mutedRef.current) {
      speakerRef.current?.acknowledge();
    }
    apply([
      ...messagesRef.current,
      {
        role: "user",
        text,
        at: new Date().toISOString(),
        model: selected ?? undefined,
      },
    ]);
    setDraft("");
    persist(); // first write — the first send creates the session
    run(payload);
  }

  function send(e: React.FormEvent) {
    e.preventDefault();
    sendMessage(draft.trim());
  }

  function stop() {
    abortRef.current?.abort();
  }

  /* ── M15 voice loop ─────────────────────────────────────────────────
   * hands-free: mic → phrase segments → live transcript → auto-send →
   * instant acknowledgment, then the complete reply synthesized and
   * spoken gap-free → listening again. Barge-in (talking over the
   * reply) silences the speaker and aborts generation.
   */
  const audioModel = useMemo(
    () =>
      status?.models.find((m) => m.capabilities.includes("audio"))?.name ??
      null,
    [status],
  );
  const speechModel = useMemo(
    () =>
      status?.models.find((m) => m.capabilities.includes("speech"))?.name ??
      null,
    [status],
  );

  /** Engine callbacks outlive renders — always call the current send. */
  const latestSend = useRef<(text: string) => void>(() => {});
  useEffect(() => {
    latestSend.current = (text: string) => sendMessage(text, true);
  });

  function applyVoice(state: VoiceState): void {
    voiceRef.current = state;
    setVoice(state);
  }

  function speakReply(text: string): void {
    if (!mutedRef.current && text.length > 0) {
      speakerRef.current?.speak(text);
    }
  }

  function stopVoice(): void {
    micRef.current?.stop();
    micRef.current = null;
    transcriberRef.current?.stop();
    transcriberRef.current = null;
    speakerRef.current?.close();
    speakerRef.current = null;
    voiceTextRef.current = "";
    voiceLevelRef.current = 0;
    applyVoice(null);
  }

  /** Barge-in: silence the reply, stop generating, listen again. */
  function interruptReply(): void {
    speakerRef.current?.stop();
    abortRef.current?.abort();
    voiceTextRef.current = "";
    micRef.current?.setBarge(false);
    applyVoice("listening");
  }

  /** The reply finished: if audio is still coming, keep the floor. */
  function afterReply(): void {
    if (voiceRef.current === null) return;
    if (speakerRef.current?.busy) {
      applyVoice("replying");
    } else {
      micRef.current?.setBarge(false);
      applyVoice("listening");
    }
  }

  async function startVoice(): Promise<void> {
    if (voiceRef.current !== null) return;
    if (audioModel === null || speechModel === null) {
      setVoiceSetup(true);
      return;
    }
    setVoiceError(null);
    voiceTextRef.current = "";
    let failed = false;

    const mic = new MicListener({
      onLevel: (level) => {
        voiceLevelRef.current = level;
      },
      onSegment: (pcm, final) => {
        transcriberRef.current?.submit(pcm, final);
        if (voiceRef.current === "listening") applyVoice("speaking");
      },
      // The utterance ended on a silent tail: settle without a wasted
      // transcription round-trip.
      onEnd: () => transcriberRef.current?.finish(),
      onBarge: interruptReply,
      onError: (message) => {
        failed = true;
        setVoiceError(message);
      },
    });
    const transcriber = new Transcriber({
      model: audioModel,
      onText: (text) => {
        if (!text) return;
        voiceTextRef.current = voiceTextRef.current
          ? `${voiceTextRef.current} ${text}`
          : text;
        setDraft(voiceTextRef.current); // the transcript fills the box
      },
      onSettled: () => {
        if (voiceRef.current === null) return; // session ended mid-flight
        const text = voiceTextRef.current.trim();
        voiceTextRef.current = "";
        if (streamingRef.current) return; // a reply owns the mic now
        if (!text) {
          applyVoice("listening");
          return;
        }
        if (!canSend) {
          setVoiceError("Pick a model to chat with first.");
          applyVoice("listening");
          return;
        }
        applyVoice("thinking");
        setDraft("");
        latestSend.current(text);
        mic.setBarge(true); // talking now interrupts the reply
      },
      onError: (message) => setVoiceError(message),
    });
    const speaker = new VoiceSpeaker({
      onIdle: () => {
        if (voiceRef.current === "replying") {
          micRef.current?.setBarge(false);
          applyVoice("listening");
        }
      },
      onError: (message) => setVoiceError(message),
    });

    micRef.current = mic;
    transcriberRef.current = transcriber;
    speakerRef.current = speaker;
    // Pre-synthesize "Working on it" while the CPU is idle, so the
    // first send can speak it from memory with no wait at all.
    void speaker.warmAck();
    await mic.start();
    if (!failed && voiceRef.current === null) applyVoice("listening");
  }

  function onVoiceToggle(): void {
    const state = voiceRef.current;
    if (state === null) void startVoice();
    else if (state === "thinking" || state === "replying") interruptReply();
    else stopVoice();
  }

  function onVoiceMute(): void {
    const next = !voiceMuted;
    mutedRef.current = next;
    setVoiceMuted(next);
    if (next) speakerRef.current?.stop();
  }

  const noModels = status !== null && status.running && installed.length === 0;
  const down = status !== null && !status.running;

  /**
   * Expand + scroll to the sidebar's OLLAMA section (position-neutral).
   * Keyed by id — `.histbtn` is shared with the AI History toggle (and the
   * future "＋ New chat" control), so a class query would be order-dependent.
   */
  function goToOllama() {
    const header = document.getElementById("ollama-section");
    if (!(header instanceof HTMLButtonElement)) return;
    if (header.getAttribute("aria-expanded") !== "true") header.click();
    header.scrollIntoView({ block: "nearest" });
  }

  const placeholder =
    removedSessionModel !== null
      ? "Pick another model to chat."
      : phase === "checking"
        ? "Checking Ollama…"
        : down
          ? "Ollama isn't running — start it from the Ollama section in the sidebar."
          : noModels
            ? "No models on this machine yet."
            : !canSend
              ? "Pick a model to chat."
              : "Message the local model…";

  const composerDisabled =
    phase !== "ready" || !canSend || removedSessionModel !== null;

  return (
    <main className="main">
      <h1>Chat with local models</h1>
      <p>
        A private chat that runs entirely on your own machine — no cloud, no
        accounts, no data leaves this device.
      </p>

      <section className="chat" aria-label="Conversation">
        {down && (
          <button type="button" className="chatnotice" onClick={goToOllama}>
            Ollama isn&apos;t running — start it from the Ollama section in the
            sidebar.
          </button>
        )}

        {removedSessionModel !== null && (
          <p className="oremove" role="status">
            {removedSessionModel} was removed — pick another model.
          </p>
        )}

        {messages.length === 0 ? (
          <div className="empty">
            <span className="ring" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="#7dff91">
                <path d="M12 3 2 21h6l4-7 4 7h6z" />
              </svg>
            </span>
            <b>No messages yet</b>
            {noModels ? (
              <StarterCta />
            ) : (
              <p>
                Pick a model and say hi — replies stream live from your
                machine.
              </p>
            )}
          </div>
        ) : (
          <div className="msgs" ref={scrollRef}>
            {messages.map((m, i) => (
              <div
                key={i}
                className={`bub${m.role === "user" ? " me" : ""}`}
              >
                <span className="who">
                  {m.role === "user"
                    ? "You"
                    : `${m.model ?? seed?.model ?? selected ?? "model"}${m.stopped ? " · stopped" : ""}`}
                </span>
                {/* M11: code fences/bold/inline code render as real elements */}
                <ChatText text={m.text} />
              </div>
            ))}
          </div>
        )}

        {pulling && (
          <p className="pullnote" role="status">
            A model is downloading in the background.
          </p>
        )}

        {warming && (
          <p className="warm" role="status">
            Warming up {selected} — the first reply takes a few seconds.
          </p>
        )}

        {queued && (
          <p className="warm" role="status">
            Waiting for the model — another chat may be using it
          </p>
        )}

        {error && (
          <div className="errbox" role="alert">
            <p>
              {error.kind === "overflow"
                ? "This chat is too long for the model's memory. Start a new chat."
                : error.kind === "tooLong"
                  ? "This chat is too long to send — start a new chat."
                  : error.text}
            </p>
            <div className="erracts">
              {error.kind === "send" || error.kind === "stream" ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => run(payloadRef.current)}
                >
                  Retry
                </button>
              ) : null}
              <button type="button" className="btn" onClick={startNewChat}>
                Start new chat
              </button>
            </div>
          </div>
        )}

        {voiceSetup && (audioModel === null || speechModel === null) && (
          <VoiceSetup />
        )}

        {voiceError && (
          <p className="oremove" role="alert">
            {voiceError}
          </p>
        )}

        {voice !== null && (
          <p className="warm" role="status">
            {voice === "replying"
              ? "Speaking — click the mic to interrupt"
              : voice === "thinking"
                ? "Working on it — click the mic to interrupt"
                : voiceMuted
                  ? "Listening (replies muted) — just talk"
                  : "Listening — just talk, pause when done"}
          </p>
        )}

        <form className="in" onSubmit={send}>
          <input
            placeholder={placeholder}
            aria-label="Message"
            aria-disabled={composerDisabled}
            disabled={composerDisabled}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <VoiceButton
            state={voice}
            levelRef={voiceLevelRef}
            muted={voiceMuted}
            disabled={composerDisabled || streaming}
            onToggle={onVoiceToggle}
            onToggleMute={onVoiceMute}
          />
          {streaming ? (
            <button
              className="send stop"
              aria-label="Stop"
              type="button"
              onClick={stop}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="#fff">
                <rect x="5" y="5" width="14" height="14" rx="2" />
              </svg>
            </button>
          ) : (
            <button
              className="send"
              aria-label="Send"
              type="submit"
              aria-disabled={composerDisabled}
              disabled={composerDisabled}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="#fff">
                <path d="M3 3l18 8-8 3-3 8z" />
              </svg>
            </button>
          )}
        </form>

        <p className="note">
          Local AI Server runs fully offline. Responses come from models you
          installed yourself with Ollama.
        </p>
      </section>
    </main>
  );
}

/**
 * Keyed wrapper: the conversation remounts when the model changes
 * (the reset rule), when another session opens or a new chat starts (the
 * explicit `sessionChoice`), and once when storage hydration completes —
 * so the restored session seeds the first real render while the skeleton
 * render before it never locks in an empty conversation. Token updates
 * never change the key; `seed` is read at mount only.
 */
export default function CenterChat() {
  const { selected, sessionChoice, sessions, activeSessionId } = useOllama();
  const seed =
    sessions?.find((session) => session.id === activeSessionId) ?? null;
  return (
    <Conversation
      key={`${selected ?? "no-model"}::${sessionChoice}::${sessions === null ? "raw" : "read"}`}
      seed={seed}
    />
  );
}
