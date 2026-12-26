"use client";

/**
 * The voice controls (M15): the mic button beside Send, the mute toggle
 * that appears while a voice session is live, and the one-time setup card
 * that offers the audio model when this machine has none.
 *
 * The component is deliberately dumb — it renders the state the
 * conversation owns (`VoiceState`) and animates the level meter straight
 * from a ref, so per-frame RMS never re-renders the chat.
 */
import { useEffect, useRef, type RefObject } from "react";
import { useOllama } from "@/components/ModelProvider";

export type VoiceState =
  | null
  | "listening"
  | "speaking"
  | "thinking"
  | "replying";

const VOICE_TAG = "lfm3-audio";
const VOICE_SIZE = "1.7 GB";

const VOICE_TITLE: Record<Exclude<VoiceState, null>, string> = {
  listening: "Listening — click to end the voice session",
  speaking: "Listening — click to end the voice session",
  thinking: "Working on it — click to interrupt",
  replying: "Speaking — click to interrupt and answer next",
};

function MicIcon(): React.ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round">
      <rect x="9" y="2.5" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0" />
      <path d="M12 18v3.5" />
    </svg>
  );
}

function SquareIcon(): React.ReactElement {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="#fff">
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}

export function VoiceButton({
  state,
  levelRef,
  muted,
  disabled,
  onToggle,
  onToggleMute,
}: {
  state: VoiceState;
  /** Live mic level (0..1), written by the listener — never state. */
  levelRef: RefObject<number>;
  muted: boolean;
  disabled: boolean;
  onToggle(): void;
  onToggleMute(): void;
}): React.ReactElement | null {
  // The meter: one element, animated from the ref at rAF pace.
  const meterRef = useRef<SVGRectElement | null>(null);
  useEffect(() => {
    if (state === null) return;
    let raf = 0;
    const tick = () => {
      const bar = meterRef.current;
      if (bar) {
        const level = Math.min(1, Math.max(0.06, levelRef.current * 6));
        bar.setAttribute("height", `${(level * 12).toFixed(2)}`);
        bar.setAttribute("y", `${(14 - level * 12).toFixed(2)}`);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [state, levelRef]);

  if (state === null) {
    return (
      <button
        type="button"
        className="send voice"
        aria-label="Start voice chat"
        title="Talk instead of typing"
        aria-disabled={disabled}
        disabled={disabled}
        onClick={onToggle}
      >
        <MicIcon />
      </button>
    );
  }

  const busy = state === "thinking" || state === "replying";
  return (
    <span className="voicegroup">
      <button
        type="button"
        className={`send voice live${busy ? " busy" : ""}`}
        aria-label={VOICE_TITLE[state]}
        title={VOICE_TITLE[state]}
        onClick={onToggle}
      >
        {busy ? <SquareIcon /> : <MicIcon />}
        <span className="voicemeter" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 16 16">
            <rect ref={meterRef} x="2" y="14" width="12" height="1" rx="1" fill="#fff" />
          </svg>
        </span>
      </button>
      <button
        type="button"
        className="send voicemute"
        aria-label={muted ? "Unmute replies" : "Mute replies"}
        title={muted ? "Replies are muted" : "Replies are spoken aloud"}
        onClick={onToggleMute}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="#fff">
          {muted ? (
            <path d="M4 9v6h4l5 4V5L8 9H4zm12.5 3 2.8-2.8-1.3-1.3-2.8 2.8-2.8-2.8-1.3 1.3 2.8 2.8-2.8 2.8 1.3 1.3 2.8-2.8 2.8 2.8 1.3-1.3-2.8-2.8z" />
          ) : (
            <path d="M4 9v6h4l5 4V5L8 9H4zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4z" />
          )}
        </svg>
      </button>
    </span>
  );
}

/**
 * Shown when the mic is pressed but this machine has no audio-capable
 * model: the honest one-click path into the same pull flow the model tree
 * uses (progress renders in the existing global pull row).
 */
export function VoiceSetup(): React.ReactElement | null {
  const { startPull, pulling } = useOllama();
  const pullingThis = pulling?.tag === VOICE_TAG;
  return (
    <div className="voicesetup" role="status">
      <p>
        Voice runs on <b>{VOICE_TAG}</b> ({VOICE_SIZE}, one-time download) — it
        hears you on this machine; replies are spoken by espeak, the built-in
        offline voice, so no second model is needed.
      </p>
      {pullingThis ? (
        <span className="voiceset-progress">
          Downloading… {pulling.percent !== null ? `${Math.round(pulling.percent)}%` : pulling.status}
        </span>
      ) : (
        <button
          type="button"
          className="btn"
          onClick={() => startPull(VOICE_TAG, VOICE_SIZE)}
        >
          Pull {VOICE_TAG}
        </button>
      )}
    </div>
  );
}
