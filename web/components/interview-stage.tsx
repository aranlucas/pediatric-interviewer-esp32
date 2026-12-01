import Image from "next/image";
import { CircleAlert, ClipboardCheck, Mic, Stethoscope } from "lucide-react";
import { useState } from "react";
import { statusCopy, TOPICS, topicSelectionLabel } from "@/lib/interview";
import { ConnectionIndicator, QuestionProgress, Waveform } from "@/components/interview-controls";

import type { InterviewSessionProps } from "./use-interview-session";

import { AnswerControls } from "./answer-controls";

type ExaminerPromptProps = InterviewSessionProps & { captions: boolean };

type VoiceStatusProps = InterviewSessionProps & { questionCount: number };

function VoiceStatus({ session, questionCount }: VoiceStatusProps) {
  const { status, level, browserSpeaking, error, audioAvailable } = session;
  const copy = statusCopy(status, questionCount);

  const statusDetail =
    error ||
    (!audioAvailable && status === "listening"
      ? "Microphone unavailable. Type your answer below."
      : copy.detail);

  return (
    <output className="voice-state" data-status={status} aria-live="polite" aria-atomic="true">
      <span className="voice-icon">
        {status === "evaluating" ? (
          <ClipboardCheck />
        ) : status === "error" ? (
          <CircleAlert />
        ) : (
          <Mic />
        )}
      </span>
      <span>
        <strong>{copy.label}</strong>
        <span className="voice-state-detail">{statusDetail}</span>
      </span>
      <Waveform
        level={status === "listening" ? level : browserSpeaking ? 0.72 : 0.18}
        active={status !== "idle"}
      />
    </output>
  );
}

function ExaminerPrompt({ session, captions }: ExaminerPromptProps) {
  const {
    state,
    questionCount,
    selectedTopics,
    status,
    browserSpeaking,
    setView,
    setupLocked,
    wakeLockWarning,
    caption,
  } = session;

  const activeTopic = TOPICS.find((topic) => selectedTopics.includes(topic.id)) ?? TOPICS[0];
  const activeTopicLabel = topicSelectionLabel(selectedTopics);

  const plannedQuestionCount =
    state.phase === "idle" ? questionCount : (state.questionCount ?? questionCount);

  const questionNumber =
    state.phase === "idle" ? 0 : Math.min(state.exchanges.length + 1, plannedQuestionCount);

  const catIsTalking = status === "speaking" || browserSpeaking;

  return (
    <>
      <div className="stage-topline">
        <button
          type="button"
          className="domain-button"
          onClick={() => setView("topics")}
          disabled={setupLocked}
          aria-label={`Edit selected topics: ${activeTopicLabel}`}
        >
          <Stethoscope size={18} />
          <span>{activeTopicLabel}</span>
        </button>
        <QuestionProgress current={questionNumber} total={plannedQuestionCount} />
      </div>

      <div className="cat-stage" data-status={status} data-talking={catIsTalking}>
        <div className="cat-glow" />
        <div className="cat-art">
          <Image
            className="cat-image"
            src="/angry-cat-examiner-tuxedo.png"
            alt="Tuxedo Angry Cat, your pediatric dentistry examiner"
            width={1311}
            height={1200}
            sizes="(max-width: 640px) 185px, (max-height: 850px) 235px, 310px"
            fetchPriority="high"
          />
          <svg className="cat-mouth" viewBox="0 0 88 56" aria-hidden="true">
            <path
              className="cat-mouth-cavity"
              d="M5 8C15 2 28 1 44 1s29 1 39 7c-2 26-17 43-39 43S7 34 5 8Z"
            />
            <path
              className="cat-mouth-teeth"
              d="M12 9c9-3 19-4 32-4s23 1 32 4c-8 7-19 10-32 10S20 16 12 9Z"
            />
            <path
              className="cat-mouth-tongue"
              d="M21 43c6-10 14-15 23-15s17 5 23 15c-6 6-14 9-23 9s-17-3-23-9Z"
            />
            <path className="cat-mouth-tongue-line" d="M44 31v16" />
          </svg>
          <div className="cat-voice-marks" aria-hidden="true">
            <i />
            <i />
            <i />
          </div>
        </div>
      </div>

      <section className="question-panel">
        <p className="domain-label">
          {selectedTopics.length > 1 ? activeTopicLabel : activeTopic.label}
        </p>
        <h2>
          {state.currentQuestion ||
            "Angry Cat is preparing a new oral-board vignette for your selected topic."}
        </h2>
        <VoiceStatus session={session} questionCount={plannedQuestionCount} />
        {wakeLockWarning && (
          <output className="screen-wake-warning">
            <CircleAlert size={18} aria-hidden="true" />
            <span>{wakeLockWarning}</span>
          </output>
        )}
      </section>

      {captions && caption && (
        <section className="caption-strip" aria-label="Live captions">
          <span>{caption.role === "candidate" ? "You" : "Examiner"}</span>
          <p>{caption.text}</p>
        </section>
      )}
    </>
  );
}

export function InterviewStage({ session }: InterviewSessionProps) {
  const [captions, setCaptions] = useState(true);

  return (
    <section
      className="interview-stage"
      data-audio-playing={session.browserSpeaking}
      data-connection={session.connectionState}
    >
      <header className="mobile-header">
        <div className="brand-mark small">AC</div>
        <strong>Angry Cat Oral Boards</strong>
        <ConnectionIndicator state={session.connectionState} />
      </header>

      {session.view === "topics" && (
        <div className="mobile-topic-intro">
          <Image
            src="/angry-cat-examiner-tuxedo.png"
            alt="Tuxedo Angry Cat examiner"
            width={1311}
            height={1200}
            fetchPriority="high"
          />
          <h2>Build your practice case</h2>
          <p>
            Select one or more topics, then choose the question count and difficulty before
            starting.
          </p>
        </div>
      )}

      {session.view !== "topics" && (
        <>
          <ExaminerPrompt session={session} captions={captions} />
          <AnswerControls
            session={session}
            captions={captions}
            onToggleCaptions={() => setCaptions((current) => !current)}
          />
        </>
      )}
    </section>
  );
}
