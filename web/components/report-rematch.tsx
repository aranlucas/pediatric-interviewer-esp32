"use client";

import { useState } from "react";
import type { Rematch } from "@/lib/rematch";

export function ReportRematch({ casePresentation, turns }: Rematch) {
  const [index, setIndex] = useState(0);
  const [draft, setDraft] = useState("");
  const [compared, setCompared] = useState(false);
  const turn = turns[index];

  const previous = turns
    .slice(0, index)
    .flatMap((item) => [item.question, ...item.findings, ...item.extra]);

  const advance = () => {
    setIndex((index + 1) % turns.length);
    setDraft("");
    setCompared(false);
  };

  return (
    <article className="report-markdown rematch">
      <strong>
        Rematch · Prompt {index + 1} of {turns.length}
      </strong>
      <p>
        Practice privately. Your new answer stays on this page and is discarded when you move on. It
        won’t change the original grade.
      </p>
      <blockquote>{casePresentation}</blockquote>
      {previous.length > 0 && (
        <details>
          <summary>Earlier prompts and findings</summary>
          <p>{previous.join("\n\n")}</p>
        </details>
      )}
      <section aria-live="polite">
        <h2>{turn.question}</h2>
        {turn.findings.length > 0 && <p>{turn.findings.join("\n\n")}</p>}
        {compared ? (
          <>
            <div className="rematch-answers">
              <div>
                <h3>Original answer</h3>
                <p>{turn.answer}</p>
              </div>
              <div>
                <h3>This attempt</h3>
                <p>{draft}</p>
              </div>
            </div>
            {turn.extra.length > 0 && <p>{turn.extra.join("\n\n")}</p>}
            {turn.feedback && (
              <>
                <h3>Original examiner feedback</h3>
                <p>{turn.feedback}</p>
              </>
            )}
            {turn.idealResponse && (
              <details>
                <summary>Show model answer</summary>
                <p>{turn.idealResponse}</p>
              </details>
            )}
          </>
        ) : (
          <label>
            Your new answer
            <textarea
              value={draft}
              maxLength={4000}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
        )}
      </section>
      <button
        type="button"
        disabled={!compared && !draft.trim()}
        onClick={compared ? advance : () => setCompared(true)}
      >
        {compared
          ? index + 1 === turns.length
            ? "Practice again"
            : "Next prompt"
          : "Compare answers"}
      </button>
    </article>
  );
}
