import type { JSONValue } from "hono/utils/types";
import { expect, it, vi } from "vitest";
import { testInterviewer } from "@test/interviewer-harness";
import type { InterviewFinalizationSnapshot } from "@/interview-finalization";
import type { PediatricInterviewerState } from "@/interviewer-core";
import { initialInterviewState } from "@/interviewer-core";

const presentation = "Here is your case. A seven-year-old has a toothache.";
const sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

function interview(failFirstReview = false) {
  const reviews: InterviewFinalizationSnapshot[] = [];
  let state: PediatricInterviewerState = initialInterviewState();

  const create = () =>
    testInterviewer(
      {
        generateOpeningCase: () => Promise.resolve(presentation),
        finalizeInterviewReport: (snapshot) => {
          reviews.push(snapshot);

          if (failFirstReview && reviews.length === 1) {
            return Promise.reject(new Error("Test storage failure"));
          }

          return Promise.resolve({
            evaluation: {
              outcome: "pass",
              examinerSummary: "Clear.",
              scoreSummary: [
                { skill: "remember", score: 3, skillset: "History", rationale: "Clear." },
              ],
              exchanges: [],
            },
            // SAFETY: the report handle is opaque to the interviewer.
            report: {} as never,
          });
        },
        addInterviewCheatsheet: () => Promise.reject(new Error("Synthetic test")),
      },
      {
        getName: () => "scored-0123456789abcdef0123456789abcdef",
        getState: () => state,
        setState: (next) => {
          state = structuredClone(next);
        },
      },
    );

  let core = create();

  const post = (path: string, data: JSONValue) =>
    core.onRequest(
      new Request("https://internal/gpt-live/" + path, {
        method: "POST",
        body: JSON.stringify(data),
      }),
    );

  return {
    reviews,
    start: () => post("sessions", { transport: { type: "webrtc", sdp } }),
    turn: (sequence: number, answer: string, examiner: string, finish = false) =>
      post("turns", { sequence, answer, examiner, finish }),
    restart: async () => {
      core = create();
      await core.onStart();
    },
  };
}

it("grades six distinct GPT-Live answers, retaining probes and disclosures across a restart and retries", async () => {
  using gateway = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ type: "answer", sdp }));

  const session = interview();
  expect((await session.start()).status).toBe(201);
  expect(gateway).toHaveBeenCalledOnce();
  const [url, init] = gateway.mock.calls[0];
  expect(await new Request(url, init).text()).toContain(presentation);
  await session.turn(1, "", "Question one?");
  expect((await session.turn(3, "Skipped", "Question three?")).status).toBe(409);
  await session.turn(2, "Is there swelling?", "Case information: no swelling.");
  await session.turn(3, "History", "Follow-up: why?");
  await session.restart();
  const next = () => session.turn(4, "Assess risk", "Question two?");
  await expect((await next()).json()).resolves.toMatchObject({ answerCount: 1 });
  await expect((await next()).json()).resolves.toMatchObject({ answerCount: 1 });
  await session.turn(5, "Two", "Question three?");
  await session.turn(6, "Three", "Question four?");
  await session.turn(7, "Four", "Question five?");
  await session.turn(8, "Five", "Question six?");
  expect(session.reviews).toHaveLength(0);
  const finish = () => session.turn(9, "Six", "Interview complete.", true);
  const result: unknown = await (await finish()).json();
  expect(result).toMatchObject({
    type: "interview_report",
    answerCount: 6,
    outcome: "pass",
    scoreSummary: [{ skillset: "History", score: 3, skill: "remember" }],
  });
  await expect((await finish()).json()).resolves.toEqual(result);
  expect(session.reviews).toHaveLength(1);
  const [review] = session.reviews;
  expect(review.casePresentation).toBe(presentation);
  expect(review.exchanges.map((item) => item.answer)).toEqual([
    "History",
    "Two",
    "Three",
    "Four",
    "Five",
    "Six",
  ]);
  expect(review.exchanges[0]).toEqual({
    question: "Question one?",
    answer: "History",
    followUps: [{ question: "Follow-up: why?", answer: "Assess risk" }],
    caseInformation: [
      {
        request: "Is there swelling?",
        response: "Case information: no swelling.",
        afterReplies: 0,
      },
    ],
  });
});

it("grades the last answer when the device stops before the next examiner reply", async () => {
  using gateway = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ type: "answer", sdp }));

  const session = interview();
  await session.start();
  expect(gateway).toHaveBeenCalledOnce();
  await session.turn(1, "", "What next?");
  await session.turn(2, "Review history", "", true);
  expect(session.reviews[0].exchanges).toEqual([
    { question: "What next?", answer: "Review history" },
  ]);
});

it("recovers a failed early review with the original report ID and a single copy of the answer", async () => {
  using gateway = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ type: "answer", sdp }));

  const session = interview(true);
  await session.start();
  expect(gateway).toHaveBeenCalledOnce();
  await session.turn(1, "", "What next?");
  const finish = () => session.turn(2, "Review history", "", true);
  await expect((await finish()).json()).resolves.toMatchObject({ phase: "evaluation_failed" });
  await session.restart();
  await expect((await finish()).json()).resolves.toMatchObject({
    phase: "complete",
    answerCount: 1,
    reportId: session.reviews[0].reportId,
  });
  expect(session.reviews[1].exchanges).toEqual([
    { question: "What next?", answer: "Review history" },
  ]);
});
