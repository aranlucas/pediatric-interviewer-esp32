import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveServerMessage } from "@google/genai/web";
import { z } from "zod";

import {
  CANDIDATE_TURN_TIMEOUT_MS,
  END_SETTLE_TIMEOUT_MS,
  type InterviewConnection,
  type InterviewServices,
} from "@/interviewer-core";
import { exchangeTurns } from "@/interview-report";
import { TURN_DISPOSITION_TOOL, type TurnDisposition } from "@/gemini-live-protocol";
import type { InterviewFinalizationSnapshot } from "@/interview-finalization";
import { fakeLiveSession, testInterviewer } from "@test/interviewer-harness";

const CASE = "Here is your case. A seven-year-old with a penicillin allergy has a toothache.";

const EVALUATION = {
  outcome: "pass" as const,
  examinerSummary: "Sound reasoning.",
  scoreSummary: [
    { skillset: "Diagnosis", skill: "remember" as const, score: 3, rationale: "Clear." },
  ],
  exchanges: [],
};

const frameSchema = z.record(z.string(), z.json());

/** One interview driven only through its client and provider sockets. */
async function startInterview(services: Partial<InterviewServices> = {}, questionCount = 3) {
  const session = fakeLiveSession();
  const connect = vi.fn<InterviewServices["connect"]>().mockResolvedValue(session);
  const snapshots: InterviewFinalizationSnapshot[] = [];

  const interviewer = testInterviewer({
    connect,
    generateOpeningCase: () => Promise.resolve(CASE),
    synthesizeOpeningSpeech: () =>
      Promise.resolve({ pcm: new Uint8Array([1, 0]), sampleRate: 24_000 }),
    finalizeInterviewReport: (snapshot) => {
      snapshots.push(snapshot);

      // SAFETY: only the evaluation and an opaque report handle cross this seam.
      return Promise.resolve({ evaluation: EVALUATION, report: {} as never });
    },
    addInterviewCheatsheet: () => Promise.reject(new Error("No synthetic cheat sheet")),
    ...services,
  });

  const frames: Array<z.infer<typeof frameSchema>> = [];

  const client: InterviewConnection = {
    id: "client",
    send: (payload) => {
      if (
        payload instanceof ArrayBuffer ||
        ArrayBuffer.isView(payload) ||
        payload instanceof Blob
      ) {
        return;
      }

      frames.push(frameSchema.parse(JSON.parse(payload)));
    },
  };

  const emit = async (message: Partial<LiveServerMessage>) => {
    connect.mock.calls
      .at(-1)?.[0]
      .callbacks.onmessage?.(Object.assign(new LiveServerMessage(), message));
    await vi.advanceTimersByTimeAsync(1);
  };

  const send = async (message: z.infer<typeof frameSchema>) => {
    const handled = interviewer.onMessage(client, JSON.stringify(message));
    await vi.advanceTimersByTimeAsync(1);
    await handled;
  };

  const speak = () => interviewer.onMessage(client, Uint8Array.from([1, 0]).buffer);

  /** What the provider returns once it holds a complete answer. */
  const reply = async (heard: string, disposition: TurnDisposition, examiner: string) => {
    await emit({ serverContent: { inputTranscription: { text: heard } } });
    await emit({
      toolCall: {
        functionCalls: [{ id: "1", name: TURN_DISPOSITION_TOOL, args: { disposition } }],
      },
    });
    await emit({ serverContent: { outputTranscription: { text: examiner } } });
    await emit({ serverContent: { generationComplete: true, turnComplete: true } });
  };

  const answer = async (heard: string, disposition: TurnDisposition, examiner: string) => {
    await speak();
    await send({ type: "commit_turn" });
    await reply(heard, disposition, examiner);
  };

  interviewer.onConnect(client);

  const started = interviewer.onMessage(
    client,
    JSON.stringify({ type: "start_call", question_count: questionCount }),
  );

  await vi.advanceTimersByTimeAsync(1);
  await started;
  await emit({ serverContent: { turnComplete: true } });
  await emit({ serverContent: { outputTranscription: { text: "What would you do first?" } } });
  await emit({ serverContent: { turnComplete: true } });

  /** The provider drops the connection; the runtime reconnects by itself. */
  const disconnect = async () => {
    connect.mock.calls.at(-1)?.[0].callbacks.onclose?.(new CloseEvent("close", { code: 1006 }));
    await vi.advanceTimersByTimeAsync(1);
  };

  return {
    interviewer,
    client,
    frames,
    snapshots,
    emit,
    send,
    speak,
    reply,
    answer,
    disconnect,
    session,
  };
}

beforeEach(() => {
  vi.useFakeTimers();

  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("answers the candidate gives", () => {
  it("records an answer submitted by the 90-second limit and moves on", async () => {
    const { interviewer, frames, speak, reply, answer } = await startInterview();
    // An earlier turn leaves its completion flags behind.
    await answer("I would take a history.", "advance_skillset", "What next?");
    frames.length = 0;

    await speak();
    await vi.advanceTimersByTimeAsync(CANDIDATE_TURN_TIMEOUT_MS);
    await reply("I would examine him.", "advance_skillset", "And then?");

    expect(interviewer.state.exchanges.map((exchange) => exchange.answer)).toEqual([
      "I would take a history.",
      "I would examine him.",
    ]);
    expect(frames.at(-1)).toMatchObject({ type: "turn_complete", answerCount: 2 });
    // The client clears its notice on every status, so the notice must follow.
    const thinking = frames.findIndex((frame) => frame.status === "thinking");
    const notice = frames.findIndex((frame) => frame.action === "auto_committed");
    expect(thinking).toBeGreaterThanOrEqual(0);
    expect(notice).toBeGreaterThan(thinking);
  });

  it("keeps the 90-second limit when the client reconnects while answering", async () => {
    const { interviewer, client, speak } = await startInterview();
    await speak();
    interviewer.onClose(client);
    const frames: Array<z.infer<typeof frameSchema>> = [];
    interviewer.onConnect({
      id: "replacement",
      send: (payload) => {
        frames.push(frameSchema.parse(JSON.parse(z.string().parse(payload))));
      },
    });
    await vi.advanceTimersByTimeAsync(CANDIDATE_TURN_TIMEOUT_MS);

    expect(frames).toContainEqual(expect.objectContaining({ action: "auto_committed" }));
  });

  it("does not reopen an answer that the limit submitted while the client was away", async () => {
    const { interviewer, client, session, speak } = await startInterview();
    await speak();
    vi.spyOn(client, "send").mockImplementation(() => {
      throw new Error("closed");
    });
    await vi.advanceTimersByTimeAsync(CANDIDATE_TURN_TIMEOUT_MS);

    vi.mocked(session.sendRealtimeInput).mockClear();
    const replacement: InterviewConnection = { id: "replacement", send: () => undefined };
    interviewer.onConnect(replacement);
    await interviewer.onMessage(replacement, Uint8Array.from([1, 0]).buffer);
    // More audio would replace the submitted answer that is being considered.
    expect(session.sendRealtimeInput).not.toHaveBeenCalled();
  });

  it("tells a client that submits nothing where the interview is", async () => {
    const { frames, send } = await startInterview();
    frames.length = 0;
    await send({ type: "commit_turn" });

    expect(frames).toEqual([{ type: "status", status: "listening" }]);
  });

  it("keeps a finding given partway through an answer in its place", async () => {
    const { interviewer, answer } = await startInterview();
    const unfinished = "Take your time—please continue.";
    await answer("I would give amoxicillin and", "advance_skillset", unfinished);
    await answer("Any allergies?", "provide_case_information", "Penicillin anaphylaxis.");
    await answer("then I would use clindamycin.", "advance_skillset", "What next?");

    expect(exchangeTurns(interviewer.state.exchanges[0]).map(({ text }) => text)).toEqual([
      "What would you do first?",
      "I would give amoxicillin and",
      "Any allergies?",
      "Penicillin anaphylaxis.",
      "then I would use clindamycin.",
    ]);
  });

  it("keeps a new finding that the examiner opens a question with", async () => {
    const { interviewer, answer } = await startInterview();
    const update = "Two days later he has facial swelling and a fever. What do you do now?";
    await answer("I would restore it.", "advance_skillset", update);
    // The device shows only the question, which is all it has room for.
    expect(interviewer.state.currentQuestion).toBe("What do you do now?");

    await answer("I would admit him.", "advance_skillset", "What next?");
    expect(interviewer.state.exchanges[1]).toEqual({
      question: update,
      answer: "I would admit him.",
    });
  });

  it("saves disclosed findings with the point at which they were given", async () => {
    const { interviewer, answer } = await startInterview();
    await answer("Is there swelling?", "provide_case_information", "Yes, over the molar.");
    await answer("It is an abscess.", "probe_current_answer", "Why?");
    await answer("Any fever?", "provide_case_information", "None. Please continue.");
    await answer("The swelling is localized.", "advance_skillset", "What next?");

    expect(interviewer.state.exchanges).toEqual([
      {
        question: "What would you do first?",
        answer: "It is an abscess.",
        followUps: [{ question: "Why?", answer: "The swelling is localized." }],
        caseInformation: [
          { request: "Is there swelling?", response: "Yes, over the molar.", afterReplies: 0 },
          { request: "Any fever?", response: "None. Please continue.", afterReplies: 1 },
        ],
      },
    ]);
  });

  it("joins an unfinished answer to the rest of it, but not unrelated speech", async () => {
    const { interviewer, answer } = await startInterview();
    const redirect = "Please answer the clinical question.";
    await answer("I would first check his", "advance_skillset", "Take your time—please continue.");
    await answer("Did you feed the dog?", "advance_skillset", redirect);
    await answer("airway and swelling.", "advance_skillset", "What next?");

    expect(interviewer.state.exchanges).toEqual([
      {
        question: "What would you do first?",
        answer: "I would first check his airway and swelling.",
      },
    ]);
  });

  it("restores the whole unanswered turn after the runtime restarts", async () => {
    const first = await startInterview();
    const update = "He is now febrile. What do you do?";
    await first.answer("I would restore it.", "advance_skillset", update);
    await first.answer("Is he drinking?", "provide_case_information", "No.");
    await first.answer("Then I would", "advance_skillset", "Take your time—please continue.");

    const second = await startInterview();
    second.interviewer.closeGeminiSession("synthetic restart");
    second.interviewer.resetTurnState();
    second.interviewer.state = first.interviewer.state;
    await second.interviewer.onStart();
    expect(second.interviewer.authoritativeRecoveryQuestion()).toBe(update);

    second.interviewer.recordAnswerToActiveQuestion("admit him.");
    expect(second.interviewer.pendingSavedExchange).toEqual({
      question: update,
      answer: "Then I would admit him.",
      caseInformation: [{ request: "Is he drinking?", response: "No.", afterReplies: 0 }],
    });
  });
});

describe("ending while an answer is being considered", () => {
  it("waits for the spoken answer, then grades it", async () => {
    const { interviewer, snapshots, frames, speak, send, emit } = await startInterview();
    await speak();
    await send({ type: "commit_turn" });
    frames.length = 0;
    await send({ type: "end_call" });
    expect(snapshots).toHaveLength(0);

    // The provider can still be transcribing after it finishes generating.
    await emit({ serverContent: { inputTranscription: { text: "I would" } } });
    await emit({ serverContent: { generationComplete: true } });
    await emit({ serverContent: { inputTranscription: { text: " admit him." } } });
    await emit({ serverContent: { turnComplete: true } });

    expect(snapshots[0].exchanges).toEqual([
      { question: "What would you do first?", answer: "I would admit him." },
    ]);
    expect(interviewer.state.phase).toBe("complete");
    // The next question must not reach a candidate who has stopped.
    expect(frames.map((frame) => frame.status)).not.toContain("speaking");
    expect(frames.map((frame) => frame.status)).not.toContain("listening");
  });

  it("grades a typed answer when ending during a provider reconnect", async () => {
    const { interviewer, snapshots, send, disconnect } = await startInterview();
    await send({ type: "candidate_text", text: "I would admit him." });
    await disconnect();
    await send({ type: "end_call" });

    expect(snapshots[0].exchanges.map((exchange) => exchange.answer)).toEqual([
      "I would admit him.",
    ]);
    expect(interviewer.state.phase).toBe("complete");
  });

  it.each([
    ["before", true],
    ["after", false],
  ])("replays a spoken answer when the provider drops %s ending", async (_when, dropFirst) => {
    const { snapshots, speak, send, disconnect, emit } = await startInterview();
    await speak();
    await send({ type: "commit_turn" });

    if (dropFirst) {
      await disconnect();
      await send({ type: "end_call" });
    } else {
      await send({ type: "end_call" });
      await disconnect();
    }

    expect(snapshots).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS / 2);
    await emit({ serverContent: { inputTranscription: { text: "I would admit him." } } });
    await emit({ serverContent: { turnComplete: true } });

    expect(snapshots[0].exchanges.map((exchange) => exchange.answer)).toEqual([
      "I would admit him.",
    ]);
  });

  it("falls back to what was heard before a drop when the replay never finishes", async () => {
    const { snapshots, speak, send, emit, disconnect } = await startInterview();
    await speak();
    await send({ type: "commit_turn" });
    await emit({ serverContent: { inputTranscription: { text: "I would admit him." } } });
    await disconnect();
    await send({ type: "end_call" });
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS / 2);
    // The replay repeats the answer from the start; it must not be appended.
    await emit({ serverContent: { inputTranscription: { text: "I would" } } });
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS);

    expect(snapshots[0].exchanges.map((exchange) => exchange.answer)).toEqual([
      "I would admit him.",
    ]);
  });

  it("keeps the fuller transcript when the replay is heard less completely", async () => {
    const { interviewer, speak, send, emit, reply, disconnect } = await startInterview();
    await speak();
    await send({ type: "commit_turn" });
    await emit({ serverContent: { inputTranscription: { text: "I would admit him." } } });
    await disconnect();
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS / 2);
    await reply("I would", "advance_skillset", "What next?");

    expect(interviewer.state.exchanges.map((exchange) => exchange.answer)).toEqual([
      "I would admit him.",
    ]);
  });

  it("trusts the replay's classification over the one before the drop", async () => {
    const { snapshots, speak, send, emit, disconnect } = await startInterview();

    const classify = (disposition: TurnDisposition) =>
      emit({
        toolCall: {
          functionCalls: [{ id: "1", name: TURN_DISPOSITION_TOOL, args: { disposition } }],
        },
      });

    await speak();
    await send({ type: "commit_turn" });
    await emit({ serverContent: { inputTranscription: { text: "I would admit him." } } });
    await classify("provide_case_information");
    await disconnect();
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS / 2);
    await emit({ serverContent: { inputTranscription: { text: "I would admit him." } } });
    await classify("advance_skillset");
    await send({ type: "end_call" });
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS);

    expect(snapshots[0]?.exchanges).toHaveLength(1);
  });

  it("remembers across a drop that the examiner did not treat the speech as an answer", async () => {
    const { interviewer, snapshots, speak, send, emit, disconnect } = await startInterview();
    await speak();
    await send({ type: "commit_turn" });
    await emit({ serverContent: { inputTranscription: { text: "Did you feed the dog?" } } });
    await emit({
      serverContent: { outputTranscription: { text: "Please answer the clinical question." } },
    });
    await disconnect();
    await send({ type: "end_call" });
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS / 2);
    await emit({ serverContent: { inputTranscription: { text: "Did you feed the dog?" } } });
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS);

    expect(snapshots).toHaveLength(0);
    expect(interviewer.state.phase).toBe("idle");
  });

  it("does not grade unrelated speech that was being considered", async () => {
    const { interviewer, snapshots, speak, send, reply } = await startInterview();
    await speak();
    await send({ type: "commit_turn" });
    await send({ type: "end_call" });
    await reply(
      "Did you feed the dog?",
      "advance_skillset",
      "Please answer the clinical question.",
    );

    expect(snapshots).toHaveLength(0);
    expect(interviewer.state.phase).toBe("idle");
  });

  it("keeps a typed answer when the provider never replies", async () => {
    const { interviewer, snapshots, send } = await startInterview();
    await send({ type: "candidate_text", text: "I would admit him." });
    await send({ type: "end_call" });
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS);

    expect(snapshots[0].exchanges.map((exchange) => exchange.answer)).toEqual([
      "I would admit him.",
    ]);
    expect(interviewer.state.phase).toBe("complete");
  });

  it("returns to idle when there turns out to be nothing to grade", async () => {
    const { interviewer, snapshots, speak, send } = await startInterview();
    await speak();
    await send({ type: "commit_turn" });
    await send({ type: "end_call" });
    await vi.advanceTimersByTimeAsync(END_SETTLE_TIMEOUT_MS);

    expect(snapshots).toHaveLength(0);
    expect(interviewer.state.phase).toBe("idle");
  });
});

async function finish(addInterviewCheatsheet: InterviewServices["addInterviewCheatsheet"]) {
  const interview = await startInterview({ addInterviewCheatsheet });
  await interview.answer("I would admit him.", "advance_skillset", "What next?");
  await interview.send({ type: "end_call" });

  return interview;
}

describe("the optional cheat sheet", () => {
  it("delivers the result first and offers the sheet once it is saved", async () => {
    const sheet = Promise.withResolvers<never>();
    const { interviewer, frames } = await finish(() => sheet.promise);
    expect(interviewer.state).toMatchObject({ phase: "complete", cheatsheetAvailable: false });
    expect(frames).toContainEqual(expect.objectContaining({ type: "interview_report" }));

    // SAFETY: the runtime uses only the fact that the sheet was saved.
    sheet.resolve({} as never);
    await vi.advanceTimersByTimeAsync(1);
    expect(interviewer.state).toMatchObject({ phase: "complete", cheatsheetAvailable: true });
  });

  it("leaves the finished review alone when the sheet fails", async () => {
    const { interviewer } = await finish(() => Promise.reject(new Error("provider down")));
    await vi.advanceTimersByTimeAsync(1);
    expect(interviewer.state).toMatchObject({
      phase: "complete",
      evaluation: EVALUATION,
      cheatsheetAvailable: false,
    });
  });

  it("does not mark a newer interview when an old sheet arrives late", async () => {
    const sheet = Promise.withResolvers<never>();
    const { interviewer, client } = await finish(() => sheet.promise);
    const restarted = interviewer.onMessage(client, JSON.stringify({ type: "start_call" }));
    await vi.advanceTimersByTimeAsync(1);
    await restarted;
    expect(interviewer.state.phase).toBe("interviewing");

    // SAFETY: the runtime uses only the fact that the sheet was saved.
    sheet.resolve({} as never);
    await vi.advanceTimersByTimeAsync(1);
    expect(interviewer.state).toMatchObject({ phase: "interviewing", cheatsheetAvailable: false });
  });
});
