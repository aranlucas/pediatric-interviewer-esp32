"use client";

import { BookOpenText, ClipboardCheck, Headphones } from "lucide-react";
import { averageScore } from "@/lib/interview";
import { InterviewReview } from "@/components/interview-review";
import { BrowserSessionGate } from "@/components/browser-session-gate";

import { InterviewSetup } from "./interview-setup";
import { InterviewStage } from "./interview-stage";
import { useInterviewSession, type InterviewSessionOptions } from "./use-interview-session";

export function AngryCatApp() {
  return (
    <BrowserSessionGate>
      {({ connectionEnabled, room, sessionToken, refreshSession }) => (
        <InterviewExperience
          key={room}
          connectionEnabled={connectionEnabled}
          room={room}
          sessionToken={sessionToken}
          onRefreshSession={refreshSession}
        />
      )}
    </BrowserSessionGate>
  );
}

function InterviewExperience(props: InterviewSessionOptions) {
  const session = useInterviewSession(props);

  const {
    state,
    view,
    setView,
    questionCount,
    reviewPage,
    setReviewPage,
    connectionState,
    setupLocked,
    interviewViewAvailable,
  } = session;

  const evaluation = state.evaluation;
  const average = averageScore(evaluation);
  const reviewItems = evaluation?.scoreSummary ?? [];
  const reviewPageCount = Math.max(1, reviewItems.length + 1);

  return (
    <main className="app-shell">
      <InterviewSetup session={session} />
      <InterviewStage session={session} />

      <InterviewReview
        view={view}
        evaluation={evaluation}
        average={average}
        reviewItems={reviewItems}
        reviewPage={reviewPage}
        reviewPageCount={reviewPageCount}
        reportId={state.reportId}
        cheatsheetAvailable={Boolean(state.cheatsheetAvailable)}
        questionCount={questionCount}
        connectionState={connectionState}
        canBuildAnother={Boolean(evaluation) && !setupLocked}
        onClose={() => setView("interview")}
        onBuildAnother={() => setView("topics")}
        onReviewPage={setReviewPage}
      />

      <nav className="mobile-tabs" aria-label="App views">
        <button
          type="button"
          data-active={view === "topics"}
          aria-current={view === "topics" ? "page" : undefined}
          disabled={setupLocked}
          onClick={() => setView("topics")}
        >
          <BookOpenText aria-hidden="true" />
          Topics
        </button>
        <button
          type="button"
          data-active={view === "interview"}
          aria-current={view === "interview" ? "page" : undefined}
          disabled={!interviewViewAvailable}
          onClick={() => setView("interview")}
        >
          <Headphones aria-hidden="true" />
          Interview
        </button>
        <button
          type="button"
          data-active={view === "review"}
          aria-current={view === "review" ? "page" : undefined}
          disabled={!evaluation}
          onClick={() => setView("review")}
        >
          <ClipboardCheck aria-hidden="true" />
          Review
        </button>
      </nav>
    </main>
  );
}
