import {
  interviewMessageText,
  parseInterviewMessage,
  parseInterviewStatus,
} from "@/lib/interview-messages";
import { useAgent } from "agents/react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrowserInterviewAudio, DEFAULT_OUTPUT_VOLUME } from "@/lib/browser-audio";
import {
  DEFAULT_DIFFICULTY,
  interviewHasAnswer,
  interviewKeepsScreenAwake,
  interviewLocksSetup,
  type InterviewDifficulty,
  type InterviewState,
  type InterviewStatus,
  questionCountForSelection,
  statusAfterRejectedTextAnswer,
  type TopicId,
  TOTAL_QUESTIONS,
} from "@/lib/interview";
import { holdScreenWakeLock, screenWakeLockWarning } from "@/lib/screen-wake-lock";
import { type ConnectionState } from "@/components/interview-controls";

type InterviewCaption = { role: "examiner" | "candidate"; text: string };

type InterviewCommand =
  | { type: "commit_turn" | "recover_report" | "end_call" }
  | { type: "candidate_text"; text: string }
  | {
      type: "start_call";
      topic_id?: string;
      topic_ids: readonly string[];
      question_count: number;
      difficulty: InterviewDifficulty;
    };

type AgentSocket = {
  OPEN?: number;
  bufferedAmount?: number;
  send: (data: string | ArrayBuffer) => void;
  readyState: number;
};

const EMPTY_STATE: InterviewState = {
  phase: "idle",
  topicId: "behavior_guidance",
  currentQuestion: "",
  exchanges: [],
  reportId: "",
};

const AGENT_HOST = (process.env.NEXT_PUBLIC_AGENT_HOST ?? "esp32.lucasarango.space")
  .replace(/^wss?:\/\//u, "")
  .replace(/^https?:\/\//u, "")
  .replace(/\/+$/u, "");

const MAX_AUDIO_BUFFERED_BYTES = 256_000;

export type InterviewSessionOptions = {
  connectionEnabled: boolean;
  room: string;
  sessionToken: string;
  onRefreshSession: () => void;
};

export function useInterviewSession({
  connectionEnabled,
  room,
  sessionToken,
  onRefreshSession,
}: InterviewSessionOptions) {
  const [view, setView] = useState<"topics" | "interview" | "review">("topics");
  const [state, setState] = useState<InterviewState>(EMPTY_STATE);
  const [status, setStatus] = useState<InterviewStatus>("idle");
  const [connected, setConnected] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const [audioAvailable, setAudioAvailable] = useState(true);
  const [selectedTopics, setSelectedTopics] = useState<TopicId[]>(["behavior_guidance"]);
  const [questionCount, setQuestionCount] = useState(TOTAL_QUESTIONS);
  const [difficulty, setDifficulty] = useState<InterviewDifficulty>(DEFAULT_DIFFICULTY);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(DEFAULT_OUTPUT_VOLUME);
  const [level, setLevel] = useState(0);
  const [caption, setCaption] = useState<InterviewCaption>();
  const [typedAnswer, setTypedAnswer] = useState("");
  const [textComposerOpen, setTextComposerOpen] = useState(false);
  const [error, setError] = useState("");
  const [reviewPage, setReviewPage] = useState(0);
  const [browserSpeaking, setBrowserSpeaking] = useState(false);
  const [answerStarted, setAnswerStarted] = useState(false);
  const [starting, setStarting] = useState(false);
  const [endPending, setEndPending] = useState(false);
  const [wakeLockWarning, setWakeLockWarning] = useState("");
  const agentRef = useRef<AgentSocket | undefined>(undefined);
  const audioRef = useRef<BrowserInterviewAudio | undefined>(undefined);
  const statusRef = useRef<InterviewStatus>("idle");
  const serverStatusRef = useRef<InterviewStatus>("idle");
  const textComposerOpenRef = useRef(false);
  const serverReadyRef = useRef(false);
  const stateRef = useRef<InterviewState>(EMPTY_STATE);
  const hadConnectionRef = useRef(false);
  const recoveryPendingRef = useRef(false);
  const submittedDraftRef = useRef<string | undefined>(undefined);
  const pendingEndRef = useRef(false);
  const startingRef = useRef(false);
  const startGenerationRef = useRef(0);

  const updateTextComposerOpen = useCallback((open: boolean) => {
    textComposerOpenRef.current = open;
    setTextComposerOpen(open);
    audioRef.current?.setPaused(open || !serverReadyRef.current);
  }, []);

  /**
   * A dropped socket pauses the open answer, because the server still holds it.
   * Capture resumes on the first status after reconnecting, which says whether
   * the server is still listening.
   */
  const updateServerReady = useCallback((ready: boolean) => {
    serverReadyRef.current = ready;
    audioRef.current?.setPaused(textComposerOpenRef.current || !ready);
  }, []);

  const updateStatus = useCallback(
    (next: InterviewStatus) => {
      statusRef.current = next;
      setStatus(next);

      if (next === "evaluating" || next === "complete") {
        updateTextComposerOpen(false);
      }
    },
    [updateTextComposerOpen],
  );

  const sendJson = useCallback((message: InterviewCommand): boolean => {
    const socket = agentRef.current;

    if (!socket || socket.readyState !== (socket.OPEN ?? 1)) {
      return false;
    }

    try {
      socket.send(JSON.stringify(message));

      return true;
    } catch {
      return false;
    }
  }, []);

  const sendAudio = useCallback((data: ArrayBuffer) => {
    const socket = agentRef.current;

    if (
      !socket ||
      socket.readyState !== (socket.OPEN ?? 1) ||
      (socket.bufferedAmount ?? 0) > MAX_AUDIO_BUFFERED_BYTES
    ) {
      return;
    }

    try {
      socket.send(data);
    } catch {
      // Audio frames are ephemeral. A dropped frame is safer than a queued stale frame.
    }
  }, []);

  useEffect(() => {
    const audio = new BrowserInterviewAudio({
      onCaptureUnavailable: () => {
        setAudioAvailable(false);
        updateTextComposerOpen(true);
        setError(
          "Microphone disconnected. Continue with typed answers; reconnect it before your next interview.",
        );
      },
      onLevel: setLevel,
      onAnswerStartedChange: setAnswerStarted,
      onAnswerFinished: () => {
        if (sendJson({ type: "commit_turn" })) {
          updateStatus("thinking");
        } else {
          setError("Your answer could not be submitted while reconnecting. Please try again.");
        }
      },
      onSpeakingChange: setBrowserSpeaking,
    });

    audioRef.current = audio;

    return () => {
      startGenerationRef.current += 1;
      startingRef.current = false;
      pendingEndRef.current = false;
      audio.stop();
      audioRef.current = undefined;
    };
  }, [sendJson, updateStatus, updateTextComposerOpen]);

  const updateCaption = useCallback((role: InterviewCaption["role"], text: string) => {
    const clean = text.replaceAll(/\s+/g, " ").trim();

    if (!clean) {
      return;
    }

    setCaption({ role, text: clean });
  }, []);

  const handleMessage = useCallback(
    (event: MessageEvent<string | ArrayBuffer | Blob>) => {
      const data = event.data;

      if (data instanceof ArrayBuffer || data instanceof Blob) {
        audioRef.current?.playPcm16(data).catch(() => {
          setAudioAvailable(false);
          setError(
            "Examiner audio was interrupted. Continue with typed answers or retry the interview.",
          );
        });

        return;
      }

      try {
        const message = parseInterviewMessage(data);
        const parsedStatus = parseInterviewStatus(message.status);

        if (message.type === "status" && parsedStatus !== null) {
          const next = parsedStatus;
          serverStatusRef.current = next;

          // The server returns to idle right after an error that ended the interview.
          if (next !== "error" && !(next === "idle" && statusRef.current === "error")) {
            setError("");
          }

          if (next === "idle" && statusRef.current === "evaluating") {
            // Ending found no answer to grade after all.
            setView("topics");
          }

          updateStatus(next);
          audioRef.current?.setListening(next === "listening");
          updateServerReady(true);
        } else if (message.type === "playback_interrupt") {
          audioRef.current?.interruptPlayback();
        } else if (message.type === "transcript" && message.role === "user") {
          updateCaption("candidate", interviewMessageText(message.text));
        } else if (message.type === "transcript_end" && message.role === "assistant") {
          updateCaption("examiner", interviewMessageText(message.text));
        } else if (message.type === "error") {
          audioRef.current?.interruptPlayback();
          audioRef.current?.setListening(false);
          setError(interviewMessageText(message.message, "The interviewer encountered an error."));
          updateStatus("error");
        } else if (message.type === "turn_recovery") {
          audioRef.current?.interruptPlayback();
          audioRef.current?.setListening(false);
          updateStatus("thinking");
          setError(
            interviewMessageText(
              message.message,
              "The examiner connection is recovering. Your saved progress is safe.",
            ),
          );
        } else if (
          message.type === "candidate_text_ack" &&
          (message.accepted === true || message.accepted === false)
        ) {
          const submitted = submittedDraftRef.current;
          submittedDraftRef.current = undefined;

          if (submitted === undefined) {
            return;
          }

          if (message.accepted) {
            setTypedAnswer((draft) => (draft === submitted ? "" : draft));

            return;
          }

          const next = statusAfterRejectedTextAnswer(serverStatusRef.current, statusRef.current);

          updateStatus(next);
          audioRef.current?.setListening(next === "listening");
          updateTextComposerOpen(true);
          setError("The typed answer arrived outside the listening window. Please try again.");
        }
      } catch {
        // The Agents SDK also sends its own protocol messages through this socket.
      }
    },
    [updateCaption, updateServerReady, updateStatus, updateTextComposerOpen],
  );

  const agentQuery = useMemo(() => ({ token: sessionToken }), [sessionToken]);
  const openedWith = useRef<string | null>(null);

  const agent = useAgent<InterviewState>({
    agent: "PediatricInterviewer",
    name: room,
    host: AGENT_HOST,
    query: agentQuery,
    enabled: connectionEnabled,
    connectionTimeout: 10_000,
    minReconnectionDelay: 1_000,
    maxReconnectionDelay: 30_000,
    reconnectionDelayGrowFactor: 1.8,
    onOpen: () => {
      openedWith.current = sessionToken;
      const reconnecting = hadConnectionRef.current;
      hadConnectionRef.current = true;
      setConnected(true);
      setConnectionState("connected");

      const persistedEvaluation =
        stateRef.current.phase === "evaluating" || stateRef.current.phase === "evaluation_failed";

      if (pendingEndRef.current) {
        setError("Connection restored. Ending your interview safely…");
        audioRef.current?.interruptPlayback();
        audioRef.current?.setListening(false);
      } else if (
        reconnecting &&
        persistedEvaluation &&
        interviewHasAnswer(stateRef.current, "evaluating")
      ) {
        recoveryPendingRef.current = true;
        setError("Connection restored. Recovering your saved interview review…");
        updateStatus("evaluating");
        audioRef.current?.interruptPlayback();
        audioRef.current?.setListening(false);
      } else if (reconnecting && stateRef.current.phase === "interviewing") {
        // A transient socket loss should not turn a live interview into a report.
        // Preserve the current status and let the Worker restore the active turn.
        setError("Connection restored. Continuing your interview…");
      } else {
        setError("");
      }
    },
    onClose: (event) => {
      submittedDraftRef.current = undefined;

      if (connectionEnabled && (event.code === 4001 || openedWith.current === sessionToken)) {
        openedWith.current = null;
        onRefreshSession();
      }

      setConnected(false);
      updateServerReady(false);
      audioRef.current?.interruptPlayback();
      setConnectionState(hadConnectionRef.current ? "reconnecting" : "connecting");

      if (pendingEndRef.current) {
        setError("Reconnecting to finish ending your interview…");
      } else if (stateRef.current.phase !== "idle" && stateRef.current.phase !== "complete") {
        setError("Connection interrupted. Reconnecting; your saved answers are being preserved…");
      } else {
        setError(
          hadConnectionRef.current
            ? "Connection interrupted. Retrying automatically…"
            : "The interviewer is taking longer to connect. Retrying automatically…",
        );
      }
    },
    onMessage: handleMessage,
    onStateUpdate: (next) => {
      const previous = stateRef.current;
      stateRef.current = next;
      setState(next);

      // A finished review only gains its cheat sheet. The candidate may already
      // be setting up, or starting, their next interview.
      if (
        previous.phase === "complete" &&
        next.phase === "complete" &&
        previous.reportId === next.reportId
      ) {
        return;
      }

      if (next.phase !== "idle") {
        setSelectedTopics(next.topicIds?.length ? next.topicIds : [next.topicId]);
        setQuestionCount(next.questionCount ?? TOTAL_QUESTIONS);
        setDifficulty(next.difficulty ?? DEFAULT_DIFFICULTY);
      }

      if (next.phase === "complete") {
        recoveryPendingRef.current = false;
        setError("");
        updateStatus("complete");
        setView("review");
      } else if (next.phase === "evaluating") {
        updateStatus("evaluating");
      } else if (next.phase === "evaluation_failed") {
        updateStatus("error");
        setError("Your answers are safe, but the review was not saved. Retry the review.");
      }

      if (
        recoveryPendingRef.current &&
        interviewHasAnswer(next, "evaluating") &&
        ["evaluating", "evaluation_failed"].includes(next.phase)
      ) {
        recoveryPendingRef.current = false;

        if (!sendJson({ type: "recover_report" })) {
          setError("Connection restored, but report recovery could not be sent. Please retry.");
          updateStatus("error");
        }
      }
    },
    onConnectionError: (connectionError) => {
      setConnected(false);
      updateServerReady(false);
      audioRef.current?.interruptPlayback();
      setConnectionState("error");
      setError(
        connectionError.reason
          ? "The secure interviewer connection was rejected. Retry to request a fresh session."
          : "Could not connect to the interviewer.",
      );
      updateStatus("error");
    },
  });

  useEffect(() => {
    agentRef.current = agent;
    // The SDK returns a mutable WebSocket; binaryType configures its external transport.
    // eslint-disable-next-line react/immutability
    agent.binaryType = "arraybuffer";
  }, [agent]);

  const showEndedInterview = useCallback(() => {
    const expectsReview = interviewHasAnswer(stateRef.current, statusRef.current);
    updateStatus(expectsReview ? "evaluating" : "idle");

    if (!expectsReview) {
      setView("topics");
    }
  }, [updateStatus]);

  useEffect(() => {
    if (!connected || !pendingEndRef.current) {
      return;
    }

    if (!sendJson({ type: "end_call" })) {
      // Reconcile the queued request with external WebSocket readiness after reconnect.
      // eslint-disable-next-line react/set-state-in-effect
      setError(
        "Connection returned, but ending the interview could not be sent. Retry connection.",
      );

      return;
    }

    pendingEndRef.current = false;
    setEndPending(false);
    setError("");
    showEndedInterview();
  }, [connected, sendJson, showEndedInterview]);

  const keepScreenAwake = interviewKeepsScreenAwake(status);
  useEffect(() => {
    if (!keepScreenAwake) {
      return undefined;
    }

    return holdScreenWakeLock({
      onStateChange: (wakeLockState) => {
        setWakeLockWarning(
          screenWakeLockWarning(wakeLockState, {
            maxTouchPoints: navigator.maxTouchPoints,
            standalone: "standalone" in navigator && navigator.standalone === true,
            userAgent: navigator.userAgent,
          }),
        );
      },
    });
  }, [keepScreenAwake]);

  const setupLocked = interviewLocksSetup(status, state.phase, starting);

  function toggleTopic(topicId: TopicId) {
    const next = selectedTopics.includes(topicId)
      ? selectedTopics.filter((id) => id !== topicId)
      : [...selectedTopics, topicId];

    setSelectedTopics(next);
    setQuestionCount((count) => questionCountForSelection(count, next.length));
  }

  const startInterview = useCallback(async () => {
    if (selectedTopics.length === 0 || !connected || setupLocked) {
      return;
    }

    const generation = startGenerationRef.current + 1;
    startGenerationRef.current = generation;
    startingRef.current = true;
    setStarting(true);
    pendingEndRef.current = false;
    setEndPending(false);
    setError("");
    setWakeLockWarning("");
    setCaption(undefined);
    setReviewPage(0);
    submittedDraftRef.current = undefined;
    setTypedAnswer("");
    updateTextComposerOpen(false);
    setView("interview");
    updateStatus("thinking");
    let microphoneReady = false;

    try {
      microphoneReady = (await audioRef.current?.start(sendAudio)) ?? false;
      setAudioAvailable(microphoneReady);

      if (!microphoneReady) {
        updateTextComposerOpen(true);
        setError("Microphone access was unavailable. You can still listen and type answers.");
      }
    } catch {
      setAudioAvailable(false);
      updateTextComposerOpen(true);
      setError("Browser audio is unavailable. Continue with typed answers and live captions.");
    }

    if (generation !== startGenerationRef.current || !startingRef.current) {
      return;
    }

    if (
      !sendJson({
        type: "start_call",
        topic_id: selectedTopics[0],
        topic_ids: selectedTopics,
        question_count: questionCount,
        difficulty,
      })
    ) {
      startingRef.current = false;
      setStarting(false);
      audioRef.current?.stop();
      setError("The interviewer connection is not ready. Retry before starting again.");
      updateStatus("error");
      setView("topics");

      return;
    }

    startingRef.current = false;
    setStarting(false);

    if (!microphoneReady) {
      audioRef.current?.setListening(false);
    }
  }, [
    connected,
    difficulty,
    questionCount,
    selectedTopics,
    sendAudio,
    sendJson,
    setupLocked,
    updateStatus,
    updateTextComposerOpen,
  ]);

  const endInterview = useCallback(() => {
    audioRef.current?.setListening(false);

    if (startingRef.current) {
      startGenerationRef.current += 1;
      startingRef.current = false;
      setStarting(false);
      audioRef.current?.stop();
      setError("");
      updateStatus("idle");
      setView("topics");

      return;
    }

    const currentState = stateRef.current;

    if (currentState.phase === "evaluation_failed") {
      if (sendJson({ type: "recover_report" })) {
        setError("");
        updateStatus("evaluating");
      } else {
        setError("The connection is not ready. Reconnect before retrying the review.");
      }

      return;
    }

    if (!sendJson({ type: "end_call" })) {
      pendingEndRef.current = true;
      setEndPending(true);
      audioRef.current?.interruptPlayback();
      setError(
        "Connection interrupted. Your request to end will be sent automatically after reconnecting.",
      );

      return;
    }

    pendingEndRef.current = false;
    setEndPending(false);
    showEndedInterview();
  }, [sendJson, showEndedInterview, updateStatus]);

  function toggleMute() {
    audioRef.current?.setMuted(!muted);
    setMuted(!muted);
  }

  const updateVolume = useCallback((next: number) => {
    setVolume(next);
    audioRef.current?.setVolume(next);
  }, []);

  const finishSpokenAnswer = useCallback(() => audioRef.current?.finishAnswer(), []);

  const submitTypedAnswer = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const text = typedAnswer.trim();

      if (!text || statusRef.current !== "listening") {
        return;
      }

      if (!sendJson({ type: "candidate_text", text })) {
        setError("The interviewer connection is not ready. Please retry your answer.");

        return;
      }

      // Socket delivery is uncertain until the Worker accepts this answer.
      submittedDraftRef.current = typedAnswer;
      updateStatus("thinking");
      updateTextComposerOpen(true);
    },
    [sendJson, typedAnswer, updateStatus, updateTextComposerOpen],
  );

  const retryConnection = useCallback(() => {
    setError("");
    setConnectionState("connecting");
    onRefreshSession();
  }, [onRefreshSession]);

  return {
    view,
    setView,
    state,
    status,
    connectionState,
    audioAvailable,
    selectedTopics,
    questionCount,
    setQuestionCount,
    difficulty,
    setDifficulty,
    muted,
    volume,
    level,
    caption,
    typedAnswer,
    setTypedAnswer,
    textComposerOpen,
    toggleTextComposer: () => updateTextComposerOpen(!textComposerOpenRef.current),
    error,
    reviewPage,
    setReviewPage,
    browserSpeaking,
    answerStarted,
    starting,
    endPending,
    wakeLockWarning: keepScreenAwake ? wakeLockWarning : "",
    setupLocked,
    interviewViewAvailable: state.phase !== "idle" || starting,
    toggleTopic,
    startInterview,
    endInterview,
    toggleMute,
    updateVolume,
    finishSpokenAnswer,
    submitTypedAnswer,
    retryConnection,
  };
}

export type InterviewSession = ReturnType<typeof useInterviewSession>;

export type InterviewSessionProps = { session: InterviewSession };
