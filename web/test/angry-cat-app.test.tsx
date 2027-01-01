import { act, fireEvent, render, screen } from "@testing-library/react";
import { useAgent } from "agents/react";
import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as SessionTokenModule from "@/lib/session-token";

import type { AudioCallbacks } from "@/lib/browser-audio";

import { AngryCatApp } from "@/components/angry-cat-app";
import { requestBrowserSessionToken } from "@/lib/session-token";

vi.mock("agents/react", () => ({ useAgent: vi.fn() }));

vi.mock("@/lib/session-token", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionTokenModule>()),
  requestBrowserSessionToken: vi.fn(),
}));

const { mockAudio } = vi.hoisted(() => ({
  mockAudio: vi.fn(
    class {
      start = vi.fn().mockResolvedValue(true);
      stop = vi.fn();
      setListening = vi.fn();
      setPaused = vi.fn();
      setMuted = vi.fn();
      setVolume = vi.fn();
      interruptPlayback = vi.fn();
      playPcm16 = vi.fn().mockResolvedValue(undefined);
      finishAnswer = vi.fn();

      constructor(readonly callbacks: AudioCallbacks) {}
    },
  ),
}));

vi.mock("@/lib/browser-audio", () => ({
  DEFAULT_OUTPUT_VOLUME: 0.8,
  BrowserInterviewAudio: mockAudio,
}));

const socket = {
  OPEN: 1,
  readyState: 1,
  bufferedAmount: 0,
  binaryType: "blob" as const,
  send: vi.fn(),
};

function agentOptions() {
  const options = vi.mocked(useAgent).mock.lastCall?.[0];

  if (!options) {
    throw new Error("The interview has not connected");
  }

  return options;
}

function activeAudio() {
  const audio = mockAudio.mock.instances.at(-1);

  if (!audio) {
    throw new Error("The audio lifecycle has not started");
  }

  return audio;
}

async function renderConnectedApp() {
  const view = render(
    <StrictMode>
      <AngryCatApp />
    </StrictMode>,
  );

  await screen.findByRole("radiogroup", { name: "Difficulty level" });
  act(() => agentOptions().onOpen?.(new Event("open")));

  return view;
}

function receiveStatus(status: string) {
  act(() =>
    agentOptions().onMessage?.(
      new MessageEvent("message", { data: JSON.stringify({ type: "status", status }) }),
    ),
  );
}

function acknowledgeDraft(accepted: boolean) {
  act(() =>
    agentOptions().onMessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "candidate_text_ack", accepted }),
      }),
    ),
  );
}

const currentTab = (name: string) =>
  screen.getByRole("button", { name }).getAttribute("aria-current");

beforeEach(() => {
  vi.clearAllMocks();
  socket.readyState = socket.OPEN;
  vi.mocked(useAgent, { partial: true }).mockReturnValue(socket);
  vi.mocked(requestBrowserSessionToken).mockResolvedValue({
    room: "web-0123456789abcdef0123456789abcdef",
    token: "test-session-token",
    expiresAt: Date.now() + 120_000,
  });
});

describe("interview experience lifecycle", () => {
  it("uses native difficulty radios and sends their selected value", async () => {
    await renderConnectedApp();
    const hard = screen.getByRole<HTMLInputElement>("radio", { name: "Hard" });
    const standard = screen.getByRole<HTMLInputElement>("radio", { name: "Standard" });

    expect(standard.checked).toBe(true);
    fireEvent.click(hard);
    expect(hard.checked).toBe(true);
    expect(standard.checked).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start 6-question interview" }));
      await Promise.resolve();
    });

    expect(hard.disabled).toBe(true);
    expect(socket.send).toHaveBeenCalledWith(
      JSON.stringify({
        type: "start_call",
        topic_id: "behavior_guidance",
        topic_ids: ["behavior_guidance"],
        question_count: 6,
        difficulty: "hard",
      }),
    );
  });

  it("interrupts a response on disconnect even before the first state snapshot", async () => {
    await renderConnectedApp();
    const audio = activeAudio();
    const first = new Blob([new ArrayBuffer(4)]);
    const next = new ArrayBuffer(8);

    act(() => agentOptions().onMessage?.(new MessageEvent("message", { data: first })));
    expect(audio.playPcm16).toHaveBeenCalledWith(first);
    await act(async () => {
      agentOptions().onClose?.(new CloseEvent("close"));
      await Promise.resolve();
    });
    expect(requestBrowserSessionToken).toHaveBeenLastCalledWith(
      "web-0123456789abcdef0123456789abcdef",
      1,
    );
    expect(audio.interruptPlayback).toHaveBeenCalledOnce();

    act(() => agentOptions().onOpen?.(new Event("open")));
    act(() => agentOptions().onMessage?.(new MessageEvent("message", { data: next })));
    expect(audio.playPcm16).toHaveBeenLastCalledWith(next);
  });

  it("replaces Strict Mode audio instances and stops the active one on unmount", async () => {
    const { unmount } = await renderConnectedApp();

    const instances = mockAudio.mock.instances;

    expect(instances).toHaveLength(2);
    expect(vi.spyOn(instances[0], "stop")).toHaveBeenCalledOnce();
    expect(vi.spyOn(instances[1], "stop")).not.toHaveBeenCalled();
    unmount();
    expect(vi.spyOn(instances[1], "stop")).toHaveBeenCalledOnce();
  });

  it("does not start an interview after microphone setup is cancelled", async () => {
    await renderConnectedApp();
    const audio = activeAudio();
    const pending = Promise.withResolvers<boolean>();
    vi.spyOn(audio, "start").mockReturnValueOnce(pending.promise);

    fireEvent.click(screen.getByRole("button", { name: "Start 6-question interview" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel start" }));
    await act(async () => {
      pending.resolve(true);
      await pending.promise;
    });

    expect(vi.spyOn(audio, "stop")).toHaveBeenCalledOnce();
    expect(socket.send).not.toHaveBeenCalled();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Start 6-question interview" })
        .disabled,
    ).toBe(false);
  });

  const interviewing = {
    phase: "interviewing",
    topicId: "behavior_guidance",
    currentQuestion: "What is your diagnosis?",
    exchanges: [],
    reportId: "",
    pendingExchange: {
      question: "",
      answer: "",
      followUps: [],
      activeQuestion: "What is your diagnosis?",
    },
  };

  const complete = {
    ...interviewing,
    phase: "complete",
    pendingExchange: undefined,
    exchanges: [{ question: "What is your diagnosis?", answer: "Pulpitis." }],
    reportId: "report-1",
    cheatsheetAvailable: false,
    evaluation: { outcome: "pass", examinerSummary: "Good.", scoreSummary: [] },
  };

  it("stays where the candidate went when the cheat sheet arrives after the result", async () => {
    await renderConnectedApp();
    act(() => agentOptions().onStateUpdate?.(complete, "server"));
    expect(currentTab("Review")).toBe("page");
    expect(screen.queryByRole("button", { name: "Download cheat sheet" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Topics" }));
    const hard = screen.getByRole<HTMLInputElement>("radio", { name: "Hard" });
    fireEvent.click(hard);
    act(() => agentOptions().onStateUpdate?.({ ...complete, cheatsheetAvailable: true }, "server"));

    expect(currentTab("Topics")).toBe("page");
    expect(hard.checked).toBe(true);
    expect(screen.getByRole("button", { name: "Download cheat sheet" })).toBeDefined();
  });

  it("waits for a review when ending while the first answer is being considered", async () => {
    await renderConnectedApp();
    act(() => agentOptions().onStateUpdate?.(interviewing, "server"));
    fireEvent.click(screen.getByRole("button", { name: "Interview" }));
    receiveStatus("thinking");
    fireEvent.click(screen.getByRole("button", { name: "End interview" }));

    expect(currentTab("Interview")).toBe("page");
    expect(screen.getAllByRole("button", { name: "Preparing review…" })).not.toHaveLength(0);

    receiveStatus("idle");
    expect(currentTab("Topics")).toBe("page");
  });

  it("returns to setup when ending before anything was answered", async () => {
    await renderConnectedApp();
    act(() => agentOptions().onStateUpdate?.(interviewing, "server"));
    fireEvent.click(screen.getByRole("button", { name: "Interview" }));
    receiveStatus("listening");
    fireEvent.click(screen.getByRole("button", { name: "End interview" }));

    expect(currentTab("Topics")).toBe("page");
  });

  async function submitDraft() {
    await renderConnectedApp();
    act(() => agentOptions().onStateUpdate?.(interviewing, "server"));
    fireEvent.click(screen.getByRole("button", { name: "Interview" }));
    receiveStatus("listening");
    fireEvent.click(screen.getByRole("button", { name: "Type answer" }));
    const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Type your answer" });
    fireEvent.change(draft, { target: { value: "My first answer." } });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect(socket.send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: "candidate_text", text: "My first answer." }),
    );

    return draft;
  }

  it("keeps a rejected answer for retry and clears it once accepted", async () => {
    const draft = await submitDraft();
    acknowledgeDraft(false);
    expect(draft.value).toBe("My first answer.");
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect(socket.send).toHaveBeenCalledTimes(2);
    acknowledgeDraft(true);
    expect(draft.value).toBe("");
  });

  it("keeps edits made while the submitted answer awaits acceptance", async () => {
    const draft = await submitDraft();
    fireEvent.change(draft, { target: { value: "A newer draft." } });
    acknowledgeDraft(true);
    expect(draft.value).toBe("A newer draft.");
  });

  it("keeps an unconfirmed answer across reconnection without resending it", async () => {
    const draft = await submitDraft();
    act(() => agentOptions().onClose?.(new CloseEvent("close")));
    act(() => agentOptions().onOpen?.(new Event("open")));
    receiveStatus("listening");
    acknowledgeDraft(true); // A late acknowledgement from the old socket.
    expect(draft.value).toBe("My first answer.");
    expect(socket.send).toHaveBeenCalledOnce();
  });

  it("starts the next interview with a blank draft", async () => {
    await submitDraft();
    acknowledgeDraft(false);
    act(() => agentOptions().onStateUpdate?.(complete, "server"));
    fireEvent.click(screen.getByRole("button", { name: "Topics" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start 6-question interview" }));
      await Promise.resolve();
    });
    receiveStatus("listening");
    fireEvent.click(screen.getByRole("button", { name: "Type answer" }));
    expect(
      screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Type your answer" }).value,
    ).toBe("");
  });

  it("pauses, but does not abandon, a spoken answer while reconnecting", async () => {
    await renderConnectedApp();
    const audio = activeAudio();
    act(() => agentOptions().onStateUpdate?.(interviewing, "server"));
    receiveStatus("listening");
    vi.mocked(audio.setListening).mockClear();

    await act(async () => {
      agentOptions().onClose?.(new CloseEvent("close"));
      await Promise.resolve();
    });
    expect(audio.setPaused).toHaveBeenLastCalledWith(true);

    act(() => agentOptions().onOpen?.(new Event("open")));
    // The server may have submitted the answer in the meantime.
    expect(audio.setPaused).toHaveBeenLastCalledWith(true);
    receiveStatus("listening");
    expect(audio.setPaused).toHaveBeenLastCalledWith(false);
    // `false` would discard the answer that the server still has open.
    expect(audio.setListening).not.toHaveBeenCalledWith(false);
  });

  it("drops the recovery notice once the recovered review is complete", async () => {
    await renderConnectedApp();

    const answered = {
      ...interviewing,
      phase: "evaluating" as const,
      exchanges: [{ question: "How would you begin?", answer: "I would greet the child." }],
    };

    act(() => agentOptions().onStateUpdate?.(answered, "server"));
    act(() => agentOptions().onClose?.(new CloseEvent("close")));
    act(() => agentOptions().onOpen?.(new Event("open")));
    fireEvent.click(screen.getByRole("button", { name: "Interview" }));
    expect(screen.getByText(/Recovering your saved interview review/u)).toBeTruthy();

    act(() =>
      agentOptions().onStateUpdate?.(
        {
          ...answered,
          phase: "complete",
          reportId: "12345678-1234-4234-8234-123456789abc",
        },
        "server",
      ),
    );

    expect(screen.queryByText(/Recovering your saved interview review/u)).toBeNull();
    expect(screen.getByText("Your review is ready and published in Reports.")).toBeTruthy();
  });

  it("recovers a review when the only saved answer was still being probed", async () => {
    await renderConnectedApp();

    const probed = {
      ...interviewing,
      phase: "evaluating",
      pendingExchange: {
        question: "What is your diagnosis?",
        answer: "Pulpitis.",
        followUps: [],
        activeQuestion: "Which findings support that?",
      },
    };

    act(() => agentOptions().onStateUpdate?.(probed, "server"));
    act(() => agentOptions().onClose?.(new CloseEvent("close")));
    act(() => agentOptions().onOpen?.(new Event("open")));
    act(() => agentOptions().onStateUpdate?.(probed, "server"));

    expect(socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "recover_report" }));
  });

  it("keeps the reason on screen when the interview could not start", async () => {
    await renderConnectedApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start 6-question interview" }));
      await Promise.resolve();
    });
    const message = "The examiner could not start. Please retry in a moment.";
    act(() =>
      agentOptions().onMessage?.(
        new MessageEvent("message", { data: JSON.stringify({ type: "error", message }) }),
      ),
    );
    // The Worker then reports that the room is idle again.
    receiveStatus("idle");
    expect(screen.getByText(message)).toBeDefined();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start 6-question interview" }));
      await Promise.resolve();
    });
    expect(screen.queryByText(message)).toBeNull();
  });

  it("offers Done speaking only once the candidate has started answering", async () => {
    await renderConnectedApp();
    act(() => agentOptions().onStateUpdate?.(interviewing, "server"));
    fireEvent.click(screen.getByRole("button", { name: "Interview" }));
    receiveStatus("listening");
    const done = screen.getByRole<HTMLButtonElement>("button", { name: "Done speaking" });
    expect(done.disabled).toBe(true);

    const callbacks = mockAudio.mock.lastCall?.[0];
    act(() => callbacks?.onAnswerStartedChange(true));
    expect(done.disabled).toBe(false);
    fireEvent.click(done);
    expect(vi.spyOn(activeAudio(), "finishAnswer")).toHaveBeenCalledOnce();
    act(() => callbacks?.onAnswerFinished());

    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "commit_turn" }));
    expect(done.disabled).toBe(true);
  });

  it("closes typed answers and disables capture when evaluation begins", async () => {
    await renderConnectedApp();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start 6-question interview" }));
      await Promise.resolve();
    });
    act(() =>
      agentOptions().onMessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "status", status: "listening" }),
        }),
      ),
    );
    const typeAnswer = screen.getByRole("button", { name: "Type answer" });
    fireEvent.click(typeAnswer);
    expect(typeAnswer.getAttribute("aria-expanded")).toBe("true");

    act(() =>
      agentOptions().onMessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "status", status: "evaluating" }),
        }),
      ),
    );

    expect(typeAnswer.getAttribute("aria-expanded")).toBe("false");
    expect(vi.spyOn(activeAudio(), "setListening")).toHaveBeenLastCalledWith(false);
  });
});
