"use client";

import { useState } from "react";
import type { Rematch } from "@/lib/rematch";

export function ReportRematch({ casePresentation, turns }: Rematch) {
  const [index, setIndex] = useState(0);
  const [draft, setDraft] = useState("");
  const [compared, setCompared] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const turn = turns[index];

  const previous = turns
    .slice(0, index)
    .flatMap((item) => [item.question, ...item.findings, ...item.extra]);

  const practice = (next: number) => {
    setChoosing(false);
    setIndex(next);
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
      <button type="button" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
        {choosing ? "Hide prompt list" : "Choose a prompt"}
      </button>
      {choosing && (
        <ol aria-label="Prompts and original examiner feedback">
          {turns.map((item, position) => (
            // The saved prompt order is immutable and questions can repeat.
            // eslint-disable-next-line react/no-array-index-key
            <li key={position}>
              <p>{item.question}</p>
              {item.feedback && <p>Original examiner feedback — {item.feedback}</p>}
              <button type="button" onClick={() => practice(position)}>
                Practice prompt {position + 1}
              </button>
            </li>
          ))}
        </ol>
      )}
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
        onClick={compared ? () => practice((index + 1) % turns.length) : () => setCompared(true)}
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
