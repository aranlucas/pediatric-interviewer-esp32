import { AccountButton } from "./account-button";
import Link from "next/link";
import {
  Activity,
  BookOpenText,
  Check,
  ClipboardCheck,
  HeartPulse,
  MessageCircleMore,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  X,
} from "lucide-react";
import {
  DIFFICULTY_OPTIONS,
  QUESTION_COUNT_OPTIONS,
  questionCountForSelection,
  TOPICS,
} from "@/lib/interview";
import { ConnectionIndicator } from "@/components/interview-controls";

import type { InterviewSession, InterviewSessionProps } from "./use-interview-session";

const topicIcons = [
  Sparkles,
  Activity,
  ShieldCheck,
  Stethoscope,
  HeartPulse,
  Check,
  Sparkles,
  HeartPulse,
  MessageCircleMore,
  ClipboardCheck,
];

function interviewStartLabel({
  starting,
  status,
  state,
  setupLocked,
  connectionState,
  selectedTopics,
  questionCount,
}: InterviewSession): string {
  if (starting) {
    return "Starting interview…";
  }

  if (status === "evaluating") {
    return "Preparing review…";
  }

  if (state.phase === "evaluation_failed") {
    return "Retry review to continue";
  }

  if (setupLocked) {
    return status === "error" ? "End current interview first" : "Interview in progress";
  }

  if (connectionState !== "connected") {
    return "Waiting for connection…";
  }

  if (selectedTopics.length === 0) {
    return "Select a topic to start";
  }

  return `Start ${questionCount}-question ${selectedTopics.length > 1 ? "combo" : "interview"}`;
}

export function InterviewSetup({ session }: InterviewSessionProps) {
  const {
    interviewViewAvailable,
    setView,
    state,
    selectedTopics,
    toggleTopic,
    setupLocked,
    questionCount,
    setQuestionCount,
    difficulty,
    setDifficulty,
    startInterview,
    connectionState,
    error,
    retryConnection,
  } = session;

  const difficultyDetail =
    DIFFICULTY_OPTIONS.find((option) => option.id === difficulty)?.detail ?? "";

  const startButtonLabel = interviewStartLabel(session);

  return (
    <aside className="topic-rail" aria-label="Study topics">
      <div className="brand-lockup">
        <div className="brand-mark" aria-hidden="true">
          AC
        </div>
        <div>
          <h1>Angry Cat</h1>
          <p>Oral Boards</p>
        </div>
      </div>

      <div className="rail-heading">
        <span>Select one or more topics</span>
        {interviewViewAvailable && (
          <button
            type="button"
            className="mobile-close"
            onClick={() => setView(state.evaluation ? "review" : "interview")}
            aria-label="Close topics"
          >
            <X size={18} />
          </button>
        )}
      </div>
      <nav className="topic-list" aria-label="Interview topics">
        {TOPICS.map((topic, index) => {
          const Icon = topicIcons[index];
          const selected = selectedTopics.includes(topic.id);

          return (
            <button
              type="button"
              className="topic-button"
              data-selected={selected}
              key={topic.id}
              onClick={() => toggleTopic(topic.id)}
              aria-pressed={selected}
              disabled={setupLocked}
            >
              <span className="topic-check" aria-hidden="true">
                {selected ? <Check size={14} strokeWidth={3} /> : index + 1}
              </span>
              <Icon size={20} strokeWidth={1.9} aria-hidden="true" />
              <span>{topic.short}</span>
            </button>
          );
        })}
      </nav>

      <section className="interview-setup" aria-label="Interview settings">
        <div className="setup-heading">
          <strong>Interview setup</strong>
          <span>{selectedTopics.length || 0} selected</span>
        </div>
        <label className="question-count-field">
          <span>Questions</span>
          <select
            value={questionCount}
            onChange={(event) =>
              setQuestionCount(
                questionCountForSelection(Number(event.target.value), selectedTopics.length),
              )
            }
            disabled={setupLocked}
          >
            {QUESTION_COUNT_OPTIONS.map((count) => (
              <option key={count} value={count} disabled={count < selectedTopics.length}>
                {count}
              </option>
            ))}
          </select>
        </label>
        <div className="difficulty-field">
          <span>Difficulty</span>
          <div role="radiogroup" aria-label="Difficulty level">
            {DIFFICULTY_OPTIONS.map((option) => (
              <label
                data-selected={difficulty === option.id}
                data-disabled={setupLocked}
                key={option.id}
              >
                <input
                  className="visually-hidden"
                  type="radio"
                  name="difficulty"
                  value={option.id}
                  checked={difficulty === option.id}
                  disabled={setupLocked}
                  onChange={() => setDifficulty(option.id)}
                />
                {option.label}
              </label>
            ))}
          </div>
          <small>{difficultyDetail}</small>
        </div>
        <button
          type="button"
          className="start-interview-button"
          onClick={() => {
            startInterview().catch((reason) => window.reportError(reason));
          }}
          disabled={connectionState !== "connected" || selectedTopics.length === 0 || setupLocked}
        >
          {startButtonLabel}
        </button>
        <div className="setup-connection">
          <ConnectionIndicator state={connectionState} />
          {connectionState !== "connected" && error && <p role="alert">{error}</p>}
          {connectionState === "error" && (
            <button type="button" className="retry-connection-button" onClick={retryConnection}>
              <RotateCcw size={15} aria-hidden="true" /> Retry connection
            </button>
          )}
        </div>
      </section>
      <div className="rail-note">
        <BookOpenText size={19} />
        <span>
          Multiple selections become one coherent combo case. Each selected domain gets a question
          target.
        </span>
      </div>
      <div className="rail-privacy-note">
        <ShieldCheck size={18} aria-hidden="true" />
        <span>
          Practice data only: never enter real patient, child, guardian, or identifying information.{" "}
          <Link href="/privacy">Privacy and data use</Link>
        </span>
      </div>
      <AccountButton />
      <Link
        className="reports-hub-link"
        href="/reports"
        aria-disabled={setupLocked}
        tabIndex={setupLocked ? -1 : undefined}
        onClick={(event) => {
          if (setupLocked) {
            event.preventDefault();
          }
        }}
      >
        <ClipboardCheck size={18} aria-hidden="true" />
        Open report library
      </Link>
    </aside>
  );
}
