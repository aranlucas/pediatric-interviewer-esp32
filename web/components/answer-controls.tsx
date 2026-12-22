import {
  Captions,
  Check,
  ClipboardCheck,
  MessageCircleMore,
  Mic,
  MicOff,
  RotateCcw,
  Send,
  Square,
  Volume1,
  Volume2,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { ControlButton } from "@/components/interview-controls";

import type { InterviewSessionProps } from "./use-interview-session";

type AnswerControlsProps = InterviewSessionProps & {
  captions: boolean;
  onToggleCaptions: () => void;
};

function EndInterviewButton({ session }: InterviewSessionProps) {
  const { status, state, endPending, starting, endInterview } = session;

  return (
    <button
      type="button"
      className="end-button"
      onClick={endInterview}
      disabled={status === "complete" || status === "evaluating" || endPending}
    >
      <span>
        {status === "evaluating" ? (
          <ClipboardCheck size={19} />
        ) : state.phase === "evaluation_failed" ? (
          <RotateCcw size={19} />
        ) : (
          <Square size={19} fill="currentColor" />
        )}
      </span>
      {status === "evaluating"
        ? "Preparing review…"
        : state.phase === "evaluation_failed"
          ? "Retry review"
          : endPending
            ? "Ending after reconnect"
            : starting
              ? "Cancel start"
              : "End interview"}
    </button>
  );
}

export function AnswerControls({ session, captions, onToggleCaptions }: AnswerControlsProps) {
  const {
    muted,
    audioAvailable,
    status,
    toggleMute,
    volume,
    updateVolume,
    textComposerOpen,
    toggleTextComposer,
    submitTypedAnswer,
    typedAnswer,
    setTypedAnswer,
    level,
    answerStarted,
    finishSpokenAnswer,
  } = session;

  const typedAnswerRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (textComposerOpen) {
      typedAnswerRef.current?.focus();
    }
  }, [textComposerOpen]);

  const answerControlsAvailable = ["thinking", "listening", "speaking"].includes(status);

  return (
    <>
      {audioAvailable && !textComposerOpen && (
        <button
          type="button"
          className="done-speaking-button"
          disabled={status !== "listening" || !answerStarted}
          onClick={finishSpokenAnswer}
        >
          <Check size={18} aria-hidden="true" /> Done speaking
        </button>
      )}
      <div className="control-dock">
        <ControlButton
          icon={muted ? MicOff : Mic}
          label={muted ? "Unmute" : "Mute"}
          active={muted}
          disabled={!audioAvailable || !answerControlsAvailable}
          onClick={toggleMute}
        />
        <div className="volume-control">
          {volume > 0.4 ? <Volume2 /> : <Volume1 />}
          <input
            aria-label="Speaker volume"
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={volume}
            onChange={(event) => updateVolume(Number(event.target.value))}
          />
          <span>Volume</span>
        </div>
        <EndInterviewButton session={session} />
        <ControlButton
          icon={MessageCircleMore}
          label="Type answer"
          active={textComposerOpen}
          disabled={!answerControlsAvailable}
          controls="typed-answer-panel"
          expanded={textComposerOpen}
          onClick={toggleTextComposer}
        />
        <ControlButton
          icon={Captions}
          label="Captions"
          active={captions}
          onClick={onToggleCaptions}
        />
      </div>

      <div className="t-acc text-composer-disclosure" data-open={textComposerOpen}>
        <div
          id="typed-answer-panel"
          className="t-acc-panel"
          aria-hidden={!textComposerOpen}
          inert={!textComposerOpen}
        >
          <div className="t-acc-panel-inner">
            <form className="text-composer" onSubmit={submitTypedAnswer}>
              <label htmlFor="typed-answer">Type your answer</label>
              <textarea
                ref={typedAnswerRef}
                id="typed-answer"
                value={typedAnswer}
                onChange={(event) => setTypedAnswer(event.target.value)}
                placeholder="Answer the examiner in your own words…"
                maxLength={1000}
              />
              <button type="submit" disabled={!typedAnswer.trim() || status !== "listening"}>
                Send answer <Send size={17} />
              </button>
            </form>
          </div>
        </div>
      </div>

      <div className="audio-meter">
        <progress
          className="visually-hidden"
          aria-label="Microphone level"
          max={100}
          value={Math.round(level * 100)}
          aria-valuetext={`${Math.round(level * 100)} percent`}
        />
        <span>Audio level</span>
        <div>
          <i style={{ transform: `scaleX(${Math.max(0.04, level)})` }} />
        </div>
      </div>
    </>
  );
}
