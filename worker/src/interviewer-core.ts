import { z } from "zod";
import { dispositionForReply, scoredInstructions, scoredTurn } from "./gpt-live";
import { exchangeLiveOffer, liveOfferSchema } from "./zerorouter";
import type { Connection } from "agents";
import {
  FunctionResponse,
  LiveSendToolResponseParameters,
  type LiveConnectParameters,
  type LiveServerMessage,
  type Session,
} from "@google/genai/web";

import { PEDIATRIC_TOPICS, type PediatricTopicId } from "./interview-content";
import {
  buildInterviewTopic,
  DEFAULT_INTERVIEW_DIFFICULTY,
  DEFAULT_INTERVIEW_QUESTION_COUNT,
  normalizeDifficulty,
  normalizeQuestionCount,
  resolveInterviewConfiguration,
  type InterviewDifficulty,
  type InterviewConfiguration,
} from "./interview-config";
import { openingPresentationForDisplay, questionForDisplay } from "./interview-display";
import { parseInterviewerDeviceMessage, type DeviceStatus } from "./interviewer-protocol";
import {
  EVALUATION_MODEL,
  MAX_CASE_INFORMATION_PER_EXCHANGE,
  MAX_FOLLOW_UPS_PER_EXCHANGE,
  type CaseInformation,
  type InterviewEvaluation,
  type InterviewExchange,
  type InterviewFollowUp,
  type ReportStore,
  type StoredInterviewReport,
} from "./interview-report";
import {
  cloneInterviewExchanges,
  type addInterviewCheatsheet,
  type finalizeInterviewReport,
  type InterviewFinalizationSnapshot,
  type InterviewRetry,
} from "./interview-finalization";
import { isResponseComplete, shouldEndTurn } from "./turn-completion";
import {
  appendBoundedTranscript,
  isBoundedProviderAudio,
  isValidPcm16Input,
  liveReconnectDelayMs,
  MAX_INPUT_PCM_BYTES,
  PcmInputRateGuard,
} from "./live-session-lifecycle";
import {
  OPENING_TTS_MODEL,
  type OpeningSpeech,
  type synthesizeOpeningSpeech,
} from "./opening-speech";
import { CLOUDFLARE_TTS_MODEL, type synthesizeCloudflareSpeech } from "./cloudflare-speech";
import { OPENING_CASE_MODEL, type generateOpeningCase } from "./opening-case";
import {
  GEMINI_LIVE_MODEL,
  geminiFirstQuestionTurn,
  geminiLiveConfig,
  geminiReconnectTurn,
  geminiWarmUpTurn,
  turnDispositionToolOutput,
  TURN_DISPOSITION_TOOL,
  type TurnDisposition,
  type LiveRecoveryContext,
} from "./gemini-live-protocol";
import { decodeBase64, encodeBase64, PcmFramer, resamplePcm16 } from "./pcm-audio";
import { workerLog, type WorkerLogLevel } from "./log";

export { PEDIATRIC_TOPICS };

export const DEVICE_SAMPLE_RATE = 24_000;

const GEMINI_OUTPUT_SAMPLE_RATE = 24_000;

// The device accepts arbitrary even-length PCM payloads and drains them in
// 20 ms I2S chunks. Sending one WebSocket message per 20 ms caused hundreds of
// TLS/WebSocket callbacks for a single prompt and destabilized the ESP32. Batch
// five chunks per message while preserving Gemini's native 24 kHz mono stream.
export const OUTPUT_PCM_FRAME_BYTES = 4_800;

const MAX_OPENING_AUDIO_RETRIES = 1;

const MAX_LIVE_RECONNECT_ATTEMPTS = 3;

const LIVE_RECONNECT_DELAY_MS = 1_000;

const CLIENT_RECONNECT_GRACE_MS = 20_000;

export const PROVIDER_RESPONSE_TIMEOUT_MS = 45_000;

export const GEMINI_CONNECT_TIMEOUT_MS = 15_000;

export const CANDIDATE_TURN_TIMEOUT_MS = 90_000;

/** How long ending waits for an answer that was submitted just before it. */
export const END_SETTLE_TIMEOUT_MS = 10_000;

const MAX_REPLAYABLE_CANDIDATE_AUDIO_BYTES = 4_320_000;

const PCM16_BYTES_PER_SECOND = DEVICE_SAMPLE_RATE * 2;

/**
 * The opening sequence is runtime-owned: absorb the Live cold-start turn,
 * play the prevalidated case, then ask the first clinical question. There is
 * no model-owned readiness gate between the case and scored interview.
 */
export type OpeningStage = "warming_up" | "presenting_case" | "asking_first_question" | "complete";

type OpeningPlaybackResult = "played" | "failed" | "stale" | "unavailable";

type ClientContentTurn = { turns: string; turnComplete: true };

type CandidateAudioTurn = {
  id: number;
  kind: "candidate_audio";
  chunks: ArrayBuffer[];
  bytes: number;
  committed: boolean;
  replayable: boolean;
};

type InterviewStatePatch = Partial<Omit<PediatricInterviewerState, "openingStage">> & {
  openingStage?: OpeningStage;
};

type StartLiveSessionRequest = {
  topic_id?: string;
  topic_ids?: string[];
  question_count?: number;
  difficulty?: InterviewDifficulty;
};

export type PendingProviderTurn =
  | {
      id: number;
      kind: "client_content";
      turn: ClientContentTurn;
    }
  | {
      id: number;
      kind: "candidate_text";
      text: string;
    }
  | CandidateAudioTurn;

type DeferredTransportFailure = {
  connection?: InterviewConnection;
  generation: number;
  reason: string;
};

const OPENING_SEQUENCE_STAGES: ReadonlySet<OpeningStage> = new Set([
  "warming_up",
  "presenting_case",
  "asking_first_question",
]);

const OPENING_STAGES: ReadonlySet<OpeningStage> = new Set([...OPENING_SEQUENCE_STAGES, "complete"]);

type ReconnectRequest = {
  connection?: InterviewConnection;
  reason: string;
  interviewGeneration: string;
  epoch: number;
};

type ReconnectTask = ReconnectRequest & {
  promise: Promise<void>;
};

export type InterviewerEnv = {
  AI?: Ai;
  ZEROROUTER_API_KEY: string;
  INTERVIEW_REPORTS: ReportStore;
};

export type InterviewPhase =
  | "idle"
  | "interviewing"
  | "evaluating"
  | "evaluation_failed"
  | "complete";

/**
 * Durable interview state. Completed progress is derived from `exchanges`;
 * `pendingExchange` retains an answered exchange while Gemini is still asking
 * probes so interruption recovery cannot lose candidate work.
 */
export type PediatricInterviewerState = {
  phase: InterviewPhase;
  /** Stable identity for one interview, used to scope Live metadata. */
  interviewGeneration: string;
  liveSequence?: number;
  topicId: PediatricTopicId;
  topicIds: PediatricTopicId[];
  questionCount: number;
  difficulty: InterviewDifficulty;
  /** Safe, durable opening checkpoint used to recover after DO hibernation. */
  openingStage?: OpeningStage | "asking_readiness" | "awaiting_confirmation";
  /** The already-presented case is public interview content, not hidden rubric data. */
  casePresentation?: string;
  currentQuestion: string;
  /**
   * The current exchange, retained across a Durable Object restart. `answer` is
   * empty until the candidate has answered the primary question.
   */
  pendingExchange?: {
    question: string;
    answer: string;
    followUps: InterviewFollowUp[];
    /** The examiner's whole unanswered turn, including any new finding in it. */
    activeQuestion: string;
    caseInformation?: CaseInformation[];
    /** An unfinished answer the examiner told the candidate to continue. */
    partialAnswer?: string;
  };
  exchanges: InterviewExchange[];
  reportId: string;
  cheatsheetAvailable?: boolean;
  evaluation?: InterviewEvaluation;
};

function normalizeTranscript(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim().slice(0, 4_000);
}

export type InterviewConnection = Pick<Connection, "id" | "send">;

type SqlValue = string | number | boolean | null;

type SqlRow = Record<string, SqlValue>;

export type InterviewSql = (strings: TemplateStringsArray, ...values: SqlValue[]) => SqlRow[];

export type LiveSession = Pick<Session, "sendRealtimeInput" | "sendToolResponse" | "close">;

export type LiveMessage = Pick<
  LiveServerMessage,
  "goAway" | "serverContent" | "sessionResumptionUpdate" | "toolCall" | "toolCallCancellation"
>;

type ReportReadyMessage = {
  type: "interview_report";
  reportId: string;
  outcome: InterviewEvaluation["outcome"];
  reviewPath: string;
  cheatsheetPath?: string;
};

type InterviewStateMessage = {
  type: "interview_state";
  phase: InterviewPhase;
  questionNumber: number;
  answerCount: number;
  totalQuestions: number;
  difficulty: InterviewDifficulty;
  domain: string;
  question: string;
  reportId?: string;
};

export interface InterviewHost {
  getState(): PediatricInterviewerState;
  env: InterviewerEnv;
  getName(): string;
  setState(state: PediatricInterviewerState): void;
  sql: InterviewSql;
  keepAlive(): Promise<() => void>;
  keepAliveWhile<T>(operation: () => Promise<T>): Promise<T>;
  retry: InterviewRetry;
}

export interface InterviewServices {
  connect(options: LiveConnectParameters): Promise<LiveSession>;
  generateOpeningCase: typeof generateOpeningCase;
  synthesizeOpeningSpeech: typeof synthesizeOpeningSpeech;
  synthesizeCloudflareSpeech: typeof synthesizeCloudflareSpeech;
  finalizeInterviewReport: typeof finalizeInterviewReport;
  addInterviewCheatsheet: typeof addInterviewCheatsheet;
}

export function initialInterviewState(): PediatricInterviewerState {
  return {
    phase: "idle",
    interviewGeneration: "",
    topicId: "behavior_guidance",
    topicIds: ["behavior_guidance"],
    questionCount: DEFAULT_INTERVIEW_QUESTION_COUNT,
    difficulty: DEFAULT_INTERVIEW_DIFFICULTY,
    openingStage: "complete",
    casePresentation: "",
    currentQuestion: "",
    exchanges: [],
    reportId: "",
    cheatsheetAvailable: false,
  };
}

/** Internal lifecycle engine. Platform ownership remains in the Durable Object adapter. */
/**
 * The examiner's two fixed redirections. An unfinished answer is part of the one
 * that follows it; unrelated speech is not an answer at all.
 */
function redirectionKind(examinerSpeech: string): "unfinished" | "unrelated" | undefined {
  if (/^take your time\s*[—-]?\s*please continue[.!]?$/i.test(examinerSpeech)) {
    return "unfinished";
  }

  return /^please answer the clinical question[.!]?$/i.test(examinerSpeech)
    ? "unrelated"
    : undefined;
}

type ObservedTurn = { answer: string; disposition: TurnDisposition; examinerSpeech: string };

type DeferredEnd = { connection: InterviewConnection; timer: ReturnType<typeof setTimeout> };

export class InterviewerCore {
  constructor(
    readonly host: InterviewHost,
    readonly services: InterviewServices,
  ) {}
  get state() {
    return this.host.getState();
  }
  set state(next: PediatricInterviewerState) {
    this.host.setState(next);
  }
  get env() {
    return this.host.env;
  }
  get name() {
    return this.host.getName();
  }
  get sql() {
    return this.host.sql;
  }
  set sql(next: InterviewSql) {
    this.host.sql = next;
  }
  setState(next: PediatricInterviewerState) {
    this.host.setState(next);
  }
  keepAlive() {
    return this.host.keepAlive();
  }
  keepAliveWhile<T>(operation: () => Promise<T>) {
    return this.host.keepAliveWhile(operation);
  }
  retry: InterviewRetry = (operation, options) => this.host.retry(operation, options);

  initialState = initialInterviewState();

  gemini?: LiveSession;
  connecting = false;
  /** Only the current startup may release its asynchronous setup guard. */
  startupOwner?: object;
  device?: InterviewConnection;
  private scoreRecipient?: InterviewConnection;
  disconnectedDeviceId?: string;
  clientGraceTimer?: ReturnType<typeof setTimeout>;
  releaseKeepAlive?: () => void;
  reconnectTask?: ReconnectTask;
  /** The reconnect task currently inside an async provider connect attempt. */
  reconnectConnectingTask?: ReconnectTask;
  pendingReconnect?: ReconnectRequest;
  reconnectEpoch = 0;
  reconnectAttempts = 0;
  finalizationPromise?: Promise<void>;
  resumptionHandleUsable = true;
  inputTranscript = "";
  outputTranscript = "";
  readonly outputAudio = new PcmFramer(OUTPUT_PCM_FRAME_BYTES);
  readonly inputAudioRate = new PcmInputRateGuard();
  lastPcmRateLimitLogAt = 0;
  turnProducedAudio = false;
  turnAudioDeliveryFailed = false;
  /** The last status sent to the device; also gates candidate input and
   * de-duplicates the `speaking` transition. */
  lastStatus: DeviceStatus = "idle";
  closingGemini = false;
  interruptedGeneration = false;
  candidateActivityStarted = false;
  responseCompletionHandled = false;
  providerTurnSequence = 0;
  providerResponseTimer?: ReturnType<typeof setTimeout>;
  candidateTurnTimer?: ReturnType<typeof setTimeout>;
  pendingProviderTurn?: PendingProviderTurn;
  /** What a dropped connection had already heard, by the ID of the turn it interrupted. */
  observedTurns = new Map<number, ObservedTurn>();
  turnFinalizationGeneration?: number;
  deferredTransportFailure?: DeferredTransportFailure;
  liveGeneration = 0;
  turnDisposition: TurnDisposition = "advance_skillset";
  /** Whether the provider chose `turnDisposition`, rather than it being the default. */
  turnClassified = false;
  awaitingToolContinuation = false;
  openingStage: OpeningStage = "complete";
  openingAudioRetryCount = 0;
  openingCaseText = "";
  openingCaseSpeechText = "";
  openingCaseSpeech?: OpeningSpeech;
  openingCaseSpeechPromise?: Promise<OpeningSpeech>;
  lastOpeningTranscript = "";
  pendingQuestion = "";
  pendingAnswer = "";
  pendingFollowUps: InterviewFollowUp[] = [];
  pendingCaseInformation: CaseInformation[] = [];
  pendingPartialAnswer = "";
  /** Set while an ended interview waits for its last submitted answer. */
  deferredEnd?: DeferredEnd;
  /**
   * The question the candidate is answering right now: the primary question of
   * the exchange, or the latest probe. Tracked separately from
   * `state.currentQuestion` because a case-information reply overwrites the
   * display without changing what is actually being answered.
   */
  activeQuestion = "";

  /**
   * The Agent SDK's protocol state messages remain enabled for the web client,
   * but this interviewer never accepts state writes from a WebSocket peer.
   * Runtime progress must be authored by this class so the answer-count
   * invariant cannot be bypassed with a `cf_agent_state` frame.
   *
   * Do not mark the whole connection readonly: Agents SDK also applies that
   * flag to server-authored `setState()` calls running inside the connection's
   * message context, which would prevent `start_call` from entering the
   * interviewing phase.
   */
  validateStateChange(
    _nextState: PediatricInterviewerState,
    source: InterviewConnection | "server",
  ): void {
    if (source !== "server") {
      throw new Error("Client state updates are not allowed.");
    }
  }

  durableOpeningStage(): OpeningStage {
    const persistedStage: string | undefined = this.state.openingStage;

    const recognized = [...OPENING_STAGES].find((stage) => stage === persistedStage);

    if (recognized) {
      return recognized;
    }

    if (this.hasSavedCandidateWork) {
      return "complete";
    }

    // Migrate sessions persisted by the removed readiness handshake. They have
    // a durable case but no scored work, so the only safe next action is to ask
    // the first clinical question.
    if (
      persistedStage === "asking_readiness" ||
      persistedStage === "awaiting_confirmation" ||
      /are you ready to begin\??\s*$/iu.test(this.state.currentQuestion)
    ) {
      return "asking_first_question";
    }

    if (/generating a new oral-board vignette/iu.test(this.state.currentQuestion)) {
      return "warming_up";
    }

    if (this.state.currentQuestion.trim()) {
      return "presenting_case";
    }

    return "complete";
  }

  /**
   * Agents SDK calls this on every Durable Object wake. Provider sockets and
   * in-flight PCM are process-local, so a persisted interview deliberately
   * discards its old provider handle and resumes from the durable opening/
   * question checkpoint instead of guessing at a lost turn.
   */
  // oxlint-disable-next-line eslint/require-await -- lifecycle hooks must reject asynchronously on startup failures
  async onStart(): Promise<void> {
    if (this.state.phase !== "interviewing") {
      return;
    }

    const openingStage = this.durableOpeningStage();
    const casePresentation = normalizeTranscript(this.state.casePresentation ?? "");
    this.clearPendingProviderTurn();
    this.resetLiveBuffers();
    this.openingStage = openingStage;
    this.openingCaseText = casePresentation;
    this.lastOpeningTranscript = "";
    const pending = this.state.pendingExchange;
    this.pendingQuestion = normalizeTranscript(pending?.question ?? "");
    this.pendingAnswer = normalizeTranscript(pending?.answer ?? "");
    this.pendingFollowUps = (pending?.followUps ?? [])
      .slice(0, MAX_FOLLOW_UPS_PER_EXCHANGE)
      .map((followUp) => ({
        question: normalizeTranscript(followUp.question),
        answer: normalizeTranscript(followUp.answer),
      }));
    this.pendingCaseInformation = (pending?.caseInformation ?? []).map((item) => ({ ...item }));
    this.pendingPartialAnswer = normalizeTranscript(pending?.partialAnswer ?? "");
    this.activeQuestion =
      normalizeTranscript(pending?.activeQuestion ?? "") || this.state.currentQuestion;
    this.lastStatus = "thinking";
    this.resumptionHandleUsable = true;
    this.clearResumptionHandle(this.currentInterviewGeneration());

    if (
      this.state.openingStage !== openingStage ||
      (this.state.casePresentation ?? "") !== casePresentation
    ) {
      this.setState({
        ...this.state,
        openingStage,
        casePresentation,
      });
    }
  }

  /** Answers recorded so far; the configured target owns normal completion. */
  get answerCount(): number {
    return this.state.exchanges.length;
  }

  /**
   * Converts durable probe-in-progress state into a reportable exchange. The
   * answer is the authority for saved work; question fallbacks only protect a
   * migrated/corrupt legacy row from making that answer unrecoverable.
   */
  get pendingSavedExchange(): InterviewExchange | undefined {
    const pending = this.state.pendingExchange;
    const answer = normalizeTranscript(pending?.answer ?? "");

    if (!pending || !answer) {
      return undefined;
    }

    const question =
      normalizeTranscript(pending.question ?? "") ||
      normalizeTranscript(this.state.currentQuestion) ||
      "Interrupted oral-board question";

    const followUps = (pending.followUps ?? [])
      .slice(0, MAX_FOLLOW_UPS_PER_EXCHANGE)
      .map((followUp) => ({
        question: normalizeTranscript(followUp.question) || "Follow-up question",
        answer: normalizeTranscript(followUp.answer),
      }))
      .filter((followUp) => followUp.answer.length > 0);

    // An unfinished reply still belongs to the exchange it was continuing. A
    // fragment with no completed answer before it is not worth grading alone.
    const partial = normalizeTranscript(pending.partialAnswer ?? "");

    if (partial && followUps.length < MAX_FOLLOW_UPS_PER_EXCHANGE) {
      followUps.push({
        question: normalizeTranscript(pending.activeQuestion ?? "") || "Follow-up question",
        answer: partial,
      });
    }

    const exchange: InterviewExchange = { question, answer };

    if (followUps.length > 0) {
      exchange.followUps = followUps;
    }

    if (pending.caseInformation?.length) {
      exchange.caseInformation = pending.caseInformation.map((item) => ({ ...item }));
    }

    return exchange;
  }

  get hasSavedCandidateWork(): boolean {
    return this.answerCount > 0 || Boolean(this.pendingSavedExchange);
  }

  durableTurnProgressFingerprint(): string {
    return JSON.stringify({
      phase: this.state.phase,
      openingStage: this.state.openingStage,
      currentQuestion: this.state.currentQuestion,
      exchanges: this.state.exchanges,
      pendingExchange: this.state.pendingExchange,
    });
  }

  get plannedQuestionCount(): number {
    return normalizeQuestionCount(this.state.questionCount, this.state.topicIds?.length || 1);
  }

  get selectedTopicIds(): PediatricTopicId[] {
    return (
      resolveInterviewConfiguration({
        topicIds: this.state.topicIds,
        legacyTopicId: this.state.topicId,
        questionCount: this.state.questionCount,
        difficulty: this.state.difficulty,
      })?.topicIds ?? [this.state.topicId]
    );
  }

  get interviewDifficulty(): InterviewDifficulty {
    return normalizeDifficulty(this.state.difficulty);
  }

  /** One-based number of the question currently on screen. */
  get questionNumber(): number {
    return Math.min(this.answerCount + 1, this.plannedQuestionCount);
  }

  get openingSequenceInProgress(): boolean {
    return OPENING_SEQUENCE_STAGES.has(this.openingStage);
  }

  /** Adds the durable progress needed to understand any lifecycle record. */
  log(level: WorkerLogLevel, event: string, fields: Parameters<typeof workerLog>[2] = {}): void {
    workerLog(level, event, {
      interviewGeneration: this.currentInterviewGeneration(),
      phase: this.state.phase,
      openingStage: this.openingStage,
      answerCount: this.answerCount,
      questionNumber: this.questionNumber,
      questionCount: this.plannedQuestionCount,
      ...fields,
    });
  }

  currentInterviewGeneration(): string | undefined {
    const generation = this.state.interviewGeneration?.trim();

    return generation || undefined;
  }

  /**
   * Older Durable Object state predates `interviewGeneration`. Assigning one
   * here makes those sessions safe to reconnect, but deliberately cannot reuse
   * an unscoped legacy Live handle.
   */
  ensureInterviewGeneration(): string | undefined {
    const current = this.currentInterviewGeneration();

    if (current || this.state.phase !== "interviewing") {
      return current;
    }

    const generated = crypto.randomUUID();
    this.setState({ ...this.state, interviewGeneration: generated });

    return generated;
  }

  ensureLiveMetadataStore(): void {
    this.sql`CREATE TABLE IF NOT EXISTS pediatric_interviewer_live_metadata (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      interview_generation TEXT NOT NULL DEFAULT '',
      resumption_handle TEXT,
      updated_at INTEGER NOT NULL
    )`;

    const columns = this.sql`
      PRAGMA table_info(pediatric_interviewer_live_metadata)
    `;

    if (!columns.some((column) => column.name === "interview_generation")) {
      this.sql`
        ALTER TABLE pediatric_interviewer_live_metadata
        ADD COLUMN interview_generation TEXT NOT NULL DEFAULT ''
      `;
    }
  }

  /** The resumption handle is private DO metadata, never part of public state. */
  readResumptionHandle(interviewGeneration: string | undefined): string | undefined {
    if (!interviewGeneration || !this.resumptionHandleUsable) {
      return undefined;
    }

    try {
      this.ensureLiveMetadataStore();

      const rows = this.sql`
        SELECT resumption_handle
        FROM pediatric_interviewer_live_metadata
        WHERE id = 1 AND interview_generation = ${interviewGeneration}
      `;

      const handle = z.string().nullable().optional().parse(rows[0]?.resumption_handle);

      return handle === "" ? undefined : (handle ?? undefined);
    } catch (error) {
      this.resumptionHandleUsable = false;
      this.log("error", "live_metadata_read_failed", {
        error: String(error).slice(0, 160),
      });

      return undefined;
    }
  }

  writeResumptionHandle(interviewGeneration: string | undefined, handle: string): boolean {
    if (!interviewGeneration || !this.resumptionHandleUsable) {
      return false;
    }

    try {
      this.ensureLiveMetadataStore();
      this.sql`
        INSERT OR REPLACE INTO pediatric_interviewer_live_metadata
          (id, interview_generation, resumption_handle, updated_at)
        VALUES (1, ${interviewGeneration}, ${handle}, ${Date.now()})
      `;

      return true;
    } catch (error) {
      this.resumptionHandleUsable = false;
      this.log("error", "live_metadata_write_failed", {
        error: String(error).slice(0, 160),
      });

      return false;
    }
  }

  clearResumptionHandle(interviewGeneration?: string): boolean {
    try {
      this.ensureLiveMetadataStore();

      if (interviewGeneration) {
        this.sql`
          DELETE FROM pediatric_interviewer_live_metadata
          WHERE id = 1 AND interview_generation = ${interviewGeneration}
        `;
      } else {
        this.sql`DELETE FROM pediatric_interviewer_live_metadata WHERE id = 1`;
      }

      return true;
    } catch (error) {
      this.resumptionHandleUsable = false;
      this.log("error", "live_metadata_clear_failed", {
        error: String(error).slice(0, 160),
      });

      return false;
    }
  }

  detachedConnection(id: string): InterviewConnection {
    return { id, send: () => undefined };
  }

  statusForState(): DeviceStatus {
    if (this.state.phase === "complete") {
      return "complete";
    }

    if (this.state.phase === "evaluating") {
      return "evaluating";
    }

    if (this.state.phase === "evaluation_failed") {
      return "error";
    }

    if (this.state.phase === "interviewing") {
      return this.gemini && this.lastStatus !== "idle" ? this.lastStatus : "thinking";
    }

    return "idle";
  }

  claimConnection(connection: InterviewConnection): void {
    if (this.clientGraceTimer) {
      clearTimeout(this.clientGraceTimer);
    }

    this.clientGraceTimer = undefined;
    this.disconnectedDeviceId = undefined;

    if (this.scoreRecipient !== connection) {
      this.scoreRecipient = undefined;
    }

    this.device = connection;
  }

  runProtected(operation: () => Promise<void>, event: string): void {
    void this.keepAliveWhile(operation).catch((error) => {
      this.log("error", event, { error: String(error).slice(0, 240) });
    });
  }

  clearProviderResponseTimer(): void {
    if (this.providerResponseTimer) {
      clearTimeout(this.providerResponseTimer);
    }

    this.providerResponseTimer = undefined;
  }

  clearCandidateTurnTimer(): void {
    if (this.candidateTurnTimer) {
      clearTimeout(this.candidateTurnTimer);
    }

    this.candidateTurnTimer = undefined;
  }

  clearPendingProviderTurn(): void {
    this.clearProviderResponseTimer();
    this.clearCandidateTurnTimer();
    this.pendingProviderTurn = undefined;
    this.observedTurns.clear();
  }

  nextProviderTurnId(): number {
    this.providerTurnSequence += 1;

    return this.providerTurnSequence;
  }

  beginClientContentTurn(turn: ClientContentTurn): PendingProviderTurn {
    this.clearPendingProviderTurn();

    const pending: PendingProviderTurn = {
      id: this.nextProviderTurnId(),
      kind: "client_content",
      turn,
    };

    this.pendingProviderTurn = pending;

    return pending;
  }

  beginCandidateAudioTurn(): CandidateAudioTurn {
    this.clearPendingProviderTurn();

    const pending: CandidateAudioTurn = {
      id: this.nextProviderTurnId(),
      kind: "candidate_audio",
      chunks: [],
      bytes: 0,
      committed: false,
      replayable: true,
    };

    this.pendingProviderTurn = pending;

    return pending;
  }

  /** Bound to the answer, not the client, so a reconnected client keeps the limit. */
  armCandidateTurnDeadline(
    pending: CandidateAudioTurn,
    connection: InterviewConnection,
    generation = this.liveGeneration,
  ): void {
    this.clearCandidateTurnTimer();
    this.candidateTurnTimer = setTimeout(() => {
      this.candidateTurnTimer = undefined;

      if (
        this.pendingProviderTurn?.id !== pending.id ||
        generation !== this.liveGeneration ||
        !this.candidateActivityStarted ||
        this.state.phase !== "interviewing"
      ) {
        return;
      }

      const target = this.device ?? connection;

      if (!this.submitCandidateAudio(target, "candidate_turn_timeout")) {
        return;
      }

      // Sent after the status, because clients clear their notice on a status.
      this.sendJSON(target, {
        type: "turn_recovery",
        action: "auto_committed",
        message: "The 90-second answer limit was reached, so your answer was submitted.",
      });
    }, CANDIDATE_TURN_TIMEOUT_MS);
  }

  beginCandidateTextTurn(text: string): PendingProviderTurn {
    this.clearPendingProviderTurn();

    const pending: PendingProviderTurn = {
      id: this.nextProviderTurnId(),
      kind: "candidate_text",
      text,
    };

    this.pendingProviderTurn = pending;

    return pending;
  }

  armProviderResponseDeadline(
    pending: PendingProviderTurn,
    generation = this.liveGeneration,
  ): void {
    this.clearProviderResponseTimer();
    this.providerResponseTimer = setTimeout(() => {
      this.providerResponseTimer = undefined;

      if (
        this.pendingProviderTurn?.id !== pending.id ||
        generation !== this.liveGeneration ||
        this.state.phase !== "interviewing"
      ) {
        return;
      }

      const target = this.device;
      this.log("error", "gemini_response_timeout", {
        turnKind: pending.kind,
        timeoutMs: PROVIDER_RESPONSE_TIMEOUT_MS,
      });
      this.sendJSON(target, { type: "playback_interrupt" });
      this.sendJSON(target, {
        type: "turn_recovery",
        action: "retrying",
        message: "The examiner paused unexpectedly. Reconnecting and retrying this turn…",
      });
      this.handleGeminiTransportFailure(target, generation, "response_timeout");
    }, PROVIDER_RESPONSE_TIMEOUT_MS);
  }

  /** Treat the response deadline as an inactivity timeout while Gemini is making progress. */
  refreshProviderResponseDeadline(generation: number): void {
    const pending = this.pendingProviderTurn;

    if (
      !pending ||
      generation !== this.liveGeneration ||
      this.state.phase !== "interviewing" ||
      (pending.kind === "candidate_audio" && !pending.committed)
    ) {
      return;
    }

    this.armProviderResponseDeadline(pending, generation);
  }

  /**
   * Keeps an unfinished turn only when it can be replayed exactly. A resumable
   * provider handle is deliberately discarded in that case: resuming and
   * replaying against the same provider history could score one answer twice.
   */
  preparePendingTurnForReconnect(connection: InterviewConnection | undefined): void {
    this.clearProviderResponseTimer();
    const pending = this.pendingProviderTurn;

    if (!pending) {
      return;
    }

    // Every in-flight turn invalidates the provider handle before reconnect.
    // In particular, an uncommitted/over-limit audio turn is discarded below;
    // resuming its handle would retain a partial input that the client is told
    // to repeat, allowing the provider to score both copies.
    this.clearResumptionHandle(this.currentInterviewGeneration());

    const incompleteAudio =
      pending.kind === "candidate_audio" && (!pending.committed || !pending.replayable);

    if (incompleteAudio) {
      this.pendingProviderTurn = undefined;
      this.sendJSON(this.device ?? connection, {
        type: "turn_recovery",
        action: "repeat_required",
        message: pending.replayable
          ? "The connection changed before your answer finished. Please repeat it."
          : "That answer was too long to retry safely. Please give it again more briefly.",
      });
    }
  }

  replayPendingProviderTurn(
    session: LiveSession,
    connection: InterviewConnection | undefined,
    generation: number,
    pending: PendingProviderTurn,
  ): boolean {
    if (
      this.pendingProviderTurn?.id !== pending.id ||
      generation !== this.liveGeneration ||
      session !== this.gemini ||
      this.state.phase !== "interviewing"
    ) {
      return false;
    }

    this.responseCompletionHandled = false;

    if (connection) {
      this.sendStatus(connection, "thinking");
    }

    let sent = false;

    if (pending.kind === "client_content") {
      sent = this.safeGeminiSend(session, "replay_realtime_text", (live) => {
        live.sendRealtimeInput({ text: pending.turn.turns });
      });
    } else if (pending.kind === "candidate_text") {
      this.inputTranscript = pending.text;
      sent = this.safeGeminiSend(session, "replay_candidate_text", (live) => {
        live.sendRealtimeInput({ text: pending.text });
      });
    } else if (pending.committed && pending.replayable && pending.chunks.length > 0) {
      sent = this.safeGeminiSend(session, "replay_activity_start", (live) => {
        live.sendRealtimeInput({ activityStart: {} });
      });

      for (const chunk of pending.chunks) {
        if (!sent) {
          break;
        }

        sent = this.safeGeminiSend(session, "replay_audio", (live) => {
          live.sendRealtimeInput({
            audio: {
              data: encodeBase64(chunk),
              mimeType: `audio/pcm;rate=${DEVICE_SAMPLE_RATE}`,
            },
          });
        });
      }

      if (sent) {
        sent = this.safeGeminiSend(session, "replay_activity_end", (live) => {
          live.sendRealtimeInput({ activityEnd: {} });
        });
      }
    }

    if (!sent) {
      return false;
    }

    this.armProviderResponseDeadline(pending, generation);
    this.log("info", "gemini_turn_replayed", {
      turnKind: pending.kind,
      audioBytes: pending.kind === "candidate_audio" ? pending.bytes : undefined,
    });

    return true;
  }

  /** Cancels queued/backoff reconnect work without waiting for its timer. */
  cancelReconnectTask(): void {
    // A task may be awaiting `openGeminiSession` while its public task token is
    // cancelled by a new interview or finalization. Release only the flag
    // owned by that task; an unrelated initial-start attempt must remain
    // protected from a stale retry's cleanup.
    if (this.reconnectConnectingTask) {
      this.connecting = false;
      this.reconnectConnectingTask = undefined;
    }

    ++this.reconnectEpoch;
    this.pendingReconnect = undefined;
    this.reconnectTask = undefined;
  }

  isReconnectRequestValid(task: ReconnectRequest): boolean {
    return (
      task.epoch === this.reconnectEpoch &&
      this.state.phase === "interviewing" &&
      this.currentInterviewGeneration() === task.interviewGeneration
    );
  }

  isReconnectTaskCurrent(task: ReconnectRequest): boolean {
    return this.reconnectTask === task && this.isReconnectRequestValid(task);
  }

  markDeviceDisconnected(connection: InterviewConnection): void {
    if (this.device?.id !== connection.id) {
      return;
    }

    this.device = undefined;
    this.scoreRecipient = undefined;
    this.disconnectedDeviceId = connection.id;

    if (this.clientGraceTimer) {
      clearTimeout(this.clientGraceTimer);
    }

    this.clientGraceTimer = setTimeout(() => {
      this.clientGraceTimer = undefined;

      if (this.device || this.disconnectedDeviceId !== connection.id) {
        return;
      }

      this.disconnectedDeviceId = undefined;
      this.closeGeminiSession("device reconnect grace expired");

      if (this.state.phase === "interviewing" && this.hasSavedCandidateWork) {
        this.runProtected(
          () =>
            this.salvageInterview(
              this.detachedConnection("disconnected-report"),
              "device disconnected",
            ),
          "disconnected_salvage_failed",
        );
      } else if (this.state.phase === "interviewing") {
        this.setState({
          ...this.state,
          phase: "idle",
          openingStage: "complete",
          casePresentation: "",
          currentQuestion: "",
        });
      }
    }, CLIENT_RECONNECT_GRACE_MS);
  }

  safeDeviceSend(
    connection: InterviewConnection | undefined,
    payload: string | ArrayBuffer | Uint8Array,
  ): boolean {
    if (!connection) {
      return false;
    }

    try {
      connection.send(payload);

      return true;
    } catch (error) {
      this.log("error", "device_send_failed", {
        connectionId: connection.id,
        error: String(error).slice(0, 160),
      });
      this.markDeviceDisconnected(connection);

      return false;
    }
  }

  safeGeminiSend(
    session: LiveSession | undefined,
    operation: string,
    send: (session: LiveSession) => void,
  ): boolean {
    if (!session || session !== this.gemini || this.closingGemini) {
      return false;
    }

    try {
      send(session);

      return true;
    } catch (error) {
      this.log("error", "gemini_send_failed", {
        operation,
        error: String(error).slice(0, 200),
      });
      this.handleGeminiTransportFailure(this.device, this.liveGeneration, operation);

      return false;
    }
  }

  handleGeminiTransportFailure(
    connection: InterviewConnection | undefined,
    generation: number,
    reason: string,
  ): void {
    if (generation !== this.liveGeneration || this.closingGemini) {
      return;
    }

    // Once the candidate has ended, reconnecting is only worthwhile to replay an
    // answer that has not been heard back yet. The settle timer still bounds it.
    if (this.deferredEnd && !this.awaitingReplayableSpeech) {
      this.settleDeferredEnd();

      return;
    }

    // Terminal content is persisted asynchronously after the provider callback
    // returns. Let that callback finish against the current generation before
    // invalidating its buffers; otherwise a GoAway/onclose immediately after
    // turnComplete can erase an answer that was already fully received.
    if (this.turnFinalizationGeneration === generation) {
      this.deferredTransportFailure = { connection, generation, reason };

      return;
    }

    this.preparePendingTurnForReconnect(connection);
    this.invalidateGeminiForReconnect(reason);

    if (this.state.phase === "interviewing") {
      // Store the request even while startup/reconnect owns `connecting`; the
      // operation's finally block drains it after the guard is released.
      this.scheduleGeminiReconnect(connection ?? this.device, reason);
    }
  }

  startPendingReconnect(): void {
    const request = this.pendingReconnect;

    if (
      !request ||
      this.reconnectTask ||
      this.connecting ||
      this.gemini ||
      !this.isReconnectRequestValid(request)
    ) {
      return;
    }

    this.pendingReconnect = undefined;

    const task: ReconnectTask = {
      ...request,
      promise: Promise.resolve(),
    };

    this.reconnectTask = task;

    const promise = this.keepAliveWhile(() => this.reconnectGemini(task))
      .catch((error) => {
        if (!this.isReconnectTaskCurrent(task)) {
          return;
        }

        this.log("error", "gemini_reconnect_exhausted", {
          reason: task.reason.slice(0, 100),
          error: String(error).slice(0, 220),
        });
        this.finalizeAfterLiveFailure(task.connection, "Gemini Live reconnect failed");
      })
      .finally(() => {
        if (this.reconnectTask !== task) {
          return;
        }

        this.reconnectTask = undefined;

        if (this.pendingReconnect) {
          queueMicrotask(() => this.startPendingReconnect());
        }
      });

    task.promise = promise;
  }

  resyncConnection(connection: InterviewConnection): void {
    if (this.state.phase === "interviewing" && this.gemini) {
      this.sendJSON(connection, {
        type: "audio_config",
        format: "pcm16",
        sampleRate: DEVICE_SAMPLE_RATE,
      });
    }

    this.sendInterviewState(connection);
    this.sendStatus(connection, this.statusForState());

    if (this.state.phase === "complete") {
      this.notifyCompletedReport(connection);
    }
  }

  private async scoredSession(request: Request): Promise<Response> {
    const offer = liveOfferSchema.safeParse(await request.json().catch(() => null));

    const config = resolveInterviewConfiguration({
      legacyTopicId: request.headers.get("X-Interview-Topic") ?? undefined,
    });

    if (!offer.success || !config) {
      return Response.json({ error: "invalid_live_offer" }, { status: 400 });
    }

    if (this.connecting || this.state.phase !== "idle") {
      return Response.json({ error: "session_in_use" }, { status: 409 });
    }

    this.connecting = true;

    try {
      const presentation = await this.services.generateOpeningCase(
        this.env.ZEROROUTER_API_KEY,
        buildInterviewTopic(config.topicIds),
        config.difficulty,
      );

      const answer = await exchangeLiveOffer(
        this.env.ZEROROUTER_API_KEY,
        offer.data.transport.sdp,
        scoredInstructions(config, presentation),
      );

      this.updateInterview(this.detachedConnection("gpt-live"), {
        ...config,
        topicId: config.topicIds[0],
        interviewGeneration: crypto.randomUUID(),
        phase: "interviewing",
        openingStage: "complete",
        casePresentation: presentation,
        liveSequence: 0,
      });

      return Response.json(answer, { status: 201 });
    } catch {
      return Response.json({ error: "live_exchange_failed" }, { status: 502 });
    } finally {
      this.connecting = false;
    }
  }

  private async scoredTurnRequest(request: Request): Promise<Response> {
    const parsed = scoredTurn.safeParse(await request.json().catch(() => null));

    if (!parsed.success) {
      return Response.json({ error: "invalid_turn" }, { status: 400 });
    }

    const { sequence, examiner, answer, finish } = parsed.data;
    const previous = this.state.liveSequence;
    const connection = this.detachedConnection("gpt-live");

    if (previous === undefined || sequence > previous + 1 || sequence < previous) {
      return Response.json({ error: "unexpected_sequence" }, { status: 409 });
    }

    if (sequence > previous && this.state.phase === "interviewing") {
      if ((!previous && (answer || !examiner)) || (previous && !finish && (!answer || !examiner))) {
        return Response.json({ error: "incomplete_turn" }, { status: 400 });
      }

      this.setState({ ...this.state, liveSequence: sequence });

      if (!previous) {
        this.beginExchange(examiner);
        this.updateInterview(connection, {
          currentQuestion: questionForDisplay(examiner),
          pendingExchange: this.pendingExchangeState(),
        });
      } else if (answer) {
        this.turnDisposition = dispositionForReply(examiner);
        await this.recordExaminerTurn(connection, answer, examiner);
      }

      if (finish && this.state.phase === "interviewing") {
        await this.endInterview(connection);
      }
    } else if (
      this.state.phase === "evaluation_failed" ||
      (this.state.phase === "evaluating" && !this.finalizationPromise)
    ) {
      await this.finishInterview(connection);
    }

    const { phase, evaluation, reportId, liveSequence } = this.state;

    const progress = {
      phase,
      sequence: liveSequence,
      answerCount: this.answerCount,
      questionCount: this.plannedQuestionCount,
    };

    if (phase !== "complete" || !evaluation) {
      return Response.json(progress);
    }

    return Response.json({
      ...progress,
      type: "interview_report",
      reportId,
      outcome: evaluation.outcome,
      scoreSummary: evaluation.scoreSummary.map(({ skill, skillset, score }) => ({
        skill,
        skillset,
        score,
      })),
    });
  }

  async onRequest(request: Request): Promise<Response> {
    if (request.method === "POST" && this.name.startsWith("scored-")) {
      const path = new URL(request.url).pathname;

      if (path === "/gpt-live/sessions") {
        return this.scoredSession(request);
      }

      if (path === "/gpt-live/turns") {
        return this.scoredTurnRequest(request);
      }
    }

    if (request.method !== "POST" || new URL(request.url).pathname !== "/recover-report") {
      return new Response("Not found", { status: 404 });
    }

    if (
      !this.hasSavedCandidateWork ||
      !["interviewing", "evaluating", "evaluation_failed"].includes(this.state.phase)
    ) {
      return Response.json({ error: "no_interrupted_interview" }, { status: 409 });
    }

    if (
      this.finalizationPromise ||
      this.gemini ||
      this.connecting ||
      this.reconnectTask ||
      this.device
    ) {
      return Response.json({ error: "interview_still_active" }, { status: 409 });
    }

    const connection = this.detachedConnection("recovery");
    this.updateInterview(connection, { phase: "evaluating" });
    await this.keepAliveWhile(() => this.finishInterview(connection));

    return Response.json({ ok: this.state.phase === "complete", reportId: this.state.reportId });
  }

  onConnect(connection: InterviewConnection): void {
    this.sendJSON(connection, { type: "welcome", protocol_version: 1 });
    // A newly established socket supersedes the old one. The old socket may
    // close after this callback; its close event must not tear down this live
    // session or steal the completion notification from the new client.
    this.claimConnection(connection);

    if (
      this.state.phase === "interviewing" &&
      this.openingStage === "presenting_case" &&
      this.openingCaseText
    ) {
      this.prewarmOpeningCaseSpeech(this.openingCaseText);
    }

    this.resyncConnection(connection);

    if (this.state.phase === "interviewing" && !this.gemini) {
      this.scheduleGeminiReconnect(connection, "client reconnected");
    }
  }

  async onMessage(connection: InterviewConnection, message: string | ArrayBuffer): Promise<void> {
    if (message instanceof ArrayBuffer) {
      this.forwardAudio(connection, message);

      return;
    }

    const parsed = parseInterviewerDeviceMessage(message);

    if (!parsed) {
      return;
    }

    if (parsed.type === "start_call") {
      await this.startLiveSession(connection, parsed);
    } else if (parsed.type === "recover_report") {
      await this.recoverReport(connection);
    } else if (parsed.type === "end_call") {
      if (this.device?.id !== connection.id) {
        return;
      }

      if (this.deferredEnd) {
        return;
      }

      if (this.answerAwaitingProvider) {
        this.deferEnd(connection);

        return;
      }

      if (this.state.phase === "interviewing") {
        await this.endInterview(connection);

        return;
      }

      if (this.state.phase === "evaluating" || this.state.phase === "evaluation_failed") {
        await this.keepAliveWhile(() => this.finishInterview(connection));

        return;
      }

      if (this.state.phase === "complete") {
        this.notifyCompletedReport(connection);

        return;
      }

      await this.endInterview(connection);
    } else if (parsed.type === "commit_turn") {
      this.commitAudioTurn(connection);
    } else if (parsed.type === "candidate_text") {
      this.forwardCandidateText(connection, parsed.text);
    }
  }

  /**
   * Stopping the device is a valid end-of-session boundary. Preserve any answers
   * already persisted and file an early report instead of discarding them.
   */
  async endInterview(connection: InterviewConnection): Promise<void> {
    if (this.state.phase === "interviewing" && this.hasSavedCandidateWork) {
      this.updateInterview(connection, { phase: "evaluating" });
      this.closeGeminiSession("device ended call");
      this.sendStatus(connection, "evaluating");
      await this.keepAliveWhile(() => this.finishInterview(connection));

      return;
    }

    this.closeGeminiSession("device ended call");
    this.updateInterview(connection, {
      phase: "idle",
      openingStage: "complete",
      casePresentation: "",
      currentQuestion: "",
      pendingExchange: undefined,
    });
    this.sendStatus(connection, "idle");
  }

  /** The candidate has submitted an answer that is not saved yet. */
  get answerAwaitingProvider(): boolean {
    const pending = this.pendingProviderTurn;

    return (
      this.state.phase === "interviewing" &&
      (pending?.kind === "candidate_text" ||
        (pending?.kind === "candidate_audio" && pending.committed))
    );
  }

  /** A submitted spoken answer exists only as audio that can be sent again. */
  get awaitingReplayableSpeech(): boolean {
    const pending = this.pendingProviderTurn;

    return (
      pending?.kind === "candidate_audio" &&
      pending.committed &&
      pending.replayable &&
      !this.inputTranscript
    );
  }

  /**
   * Ending while an answer is being considered would close the provider before
   * its transcript arrives and lose the answer. Wait for the reply, but not for
   * long: the candidate has asked to stop.
   */
  deferEnd(connection: InterviewConnection): void {
    this.sendJSON(connection, { type: "playback_interrupt" });
    this.sendStatus(connection, "evaluating");
    this.deferredEnd = {
      connection,
      timer: setTimeout(() => this.settleDeferredEnd(), END_SETTLE_TIMEOUT_MS),
    };

    // While reconnecting, a typed answer is already complete.
    if (!this.gemini && !this.awaitingReplayableSpeech) {
      this.settleDeferredEnd();
    }
  }

  clearDeferredEnd(): void {
    clearTimeout(this.deferredEnd?.timer);
    this.deferredEnd = undefined;
  }

  settleDeferredEnd(): void {
    const deferred = this.deferredEnd;

    if (!deferred) {
      return;
    }

    this.clearDeferredEnd();
    this.saveSubmittedAnswer();
    this.runProtected(
      () => this.endInterview(this.device ?? deferred.connection),
      "deferred_end_failed",
    );
  }

  /** Files an answer whose turn will not finish normally, by the same rules. */
  saveSubmittedAnswer(): void {
    const { answer, disposition, examinerSpeech } = this.observeSubmittedTurn();

    if (!answer || disposition === "provide_case_information") {
      return;
    }

    const redirection = redirectionKind(examinerSpeech);

    if (redirection === "unfinished") {
      this.keepUnfinishedAnswer(answer);
    } else if (!redirection) {
      this.recordAnswerToActiveQuestion(answer);
    }
  }

  /**
   * Everything known about the submitted answer, including what was heard before
   * a disconnect cleared the live buffers. A replay repeats the same answer, so
   * the more complete of the two transcripts is used and they are never joined.
   */
  observeSubmittedTurn(): ObservedTurn {
    const pending = this.pendingProviderTurn;
    const before = this.observedTurns.get(pending?.id ?? 0);
    const typed = pending?.kind === "candidate_text" ? pending.text : "";
    const heard = normalizeTranscript(this.inputTranscript || typed);
    const examinerSpeech = normalizeTranscript(this.outputTranscript);
    const answered = Boolean(examinerSpeech) || this.turnClassified;

    return {
      answer: before && before.answer.length > heard.length ? before.answer : heard,
      disposition: before && !answered ? before.disposition : this.turnDisposition,
      examinerSpeech: before && !answered ? before.examinerSpeech : examinerSpeech,
    };
  }

  onClose(connection: InterviewConnection): void {
    if (this.device?.id !== connection.id) {
      return;
    }

    // Keep the provider alive for a short reconnect window. Browser reloads
    // and ESP32 Wi-Fi handoffs otherwise look identical to an intentional end.
    this.markDeviceDisconnected(connection);
  }

  sendJSON(
    connection: InterviewConnection | undefined,
    message: z.infer<ReturnType<typeof z.json>>,
  ): boolean {
    return this.safeDeviceSend(connection, JSON.stringify(message));
  }

  sendStatus(connection: InterviewConnection, status: DeviceStatus): void {
    // The client already shows that its interview is ending.
    if (this.deferredEnd) {
      return;
    }

    if (this.sendJSON(connection, { type: "status", status })) {
      this.lastStatus = status;
    }
  }

  /** Persists a state change and mirrors it to the device's prompt view. */
  updateInterview(connection: InterviewConnection, patch: InterviewStatePatch): void {
    if (patch.openingStage) {
      this.openingStage = patch.openingStage;
    }

    if (patch.casePresentation !== undefined) {
      this.openingCaseText = normalizeTranscript(patch.casePresentation);
    }

    this.setState({ ...this.state, ...patch });
    this.sendInterviewState(connection);
  }

  /**
   * Drives the next scripted turn of the opening sequence. Re-arms the
   * completion guard so Gemini's reply to this prompt is treated as a new turn.
   */
  askGemini(connection: InterviewConnection, turn: ClientContentTurn): void {
    this.responseCompletionHandled = false;
    const pending = this.beginClientContentTurn(turn);
    this.sendStatus(connection, "thinking");

    const sent = this.safeGeminiSend(this.gemini, "realtime_text", (session) => {
      session.sendRealtimeInput({ text: turn.turns });
    });

    if (sent) {
      this.armProviderResponseDeadline(pending);
    }
  }

  /** Plays the exact durable case without asking Live to rewrite its boundary. */
  async presentPersistedOpeningCase(
    connection: InterviewConnection,
    generation: number,
  ): Promise<void> {
    if (!this.openingCaseText) {
      this.failOpening(
        connection,
        generation,
        "missing opening case",
        "The saved case was unavailable. Please restart the interview.",
      );

      return;
    }

    const playback = await this.playOpeningSpeechFallback("case", this.openingCaseText, generation);

    if (playback === "stale") {
      return;
    }

    if (playback === "unavailable") {
      this.deferOpeningPlaybackUntilReconnect("case playback client disconnected");

      return;
    }

    if (playback === "failed") {
      this.failOpeningAudio(connection, generation, "case");

      return;
    }

    if (!this.openingPlaybackIsCurrent(generation, "case")) {
      return;
    }

    const target = this.device ?? connection;
    this.sendAssistantTranscript(target, this.openingCaseText);
    this.updateInterview(target, {
      openingStage: "asking_first_question",
      casePresentation: this.openingCaseText,
      currentQuestion: openingPresentationForDisplay(this.openingCaseText),
    });
    this.askGemini(target, geminiFirstQuestionTurn());
  }

  /** Replays the exact durable checkpoint when a provider handle is unavailable. */
  resumeFreshGeminiSession(connection: InterviewConnection): void {
    if (this.openingStage === "warming_up") {
      this.askGemini(connection, geminiWarmUpTurn());

      return;
    }

    if (this.openingStage === "presenting_case") {
      this.runProtected(
        () => this.presentPersistedOpeningCase(connection, this.liveGeneration),
        "case_playback_failed",
      );

      return;
    }

    if (this.openingStage === "asking_first_question") {
      this.askGemini(connection, geminiFirstQuestionTurn());

      return;
    }

    this.askGemini(
      connection,
      geminiReconnectTurn(
        this.authoritativeRecoveryQuestion(),
        this.answerCount,
        this.plannedQuestionCount,
      ),
    );
  }

  /** Returns the unanswered prompt, not a transient case-information display. */
  authoritativeRecoveryQuestion(): string {
    return (
      normalizeTranscript(this.activeQuestion) ||
      normalizeTranscript(this.state.pendingExchange?.activeQuestion ?? "") ||
      normalizeTranscript(this.state.currentQuestion)
    );
  }

  async openGeminiSession(
    connection: InterviewConnection | undefined,
    topic: ReturnType<typeof buildInterviewTopic>,
    configuration: InterviewConfiguration,
    generation: number,
    sessionResumptionHandle?: string,
    recoveryContext?: LiveRecoveryContext,
  ): Promise<LiveSession> {
    const connectPromise = this.services.connect({
      model: GEMINI_LIVE_MODEL,
      config: geminiLiveConfig(topic, {
        questionCount: configuration.questionCount,
        difficulty: configuration.difficulty,
        sessionResumptionHandle,
        recoveryContext,
      }),
      callbacks: {
        onmessage: (message) => this.handleGeminiMessageSafely(message, generation, connection),
        onerror: (event) => {
          this.runGeminiCallbackSafely("error", generation, connection, () => {
            this.log("error", "gemini_live_error", {
              error: String(event.error ?? event.message).slice(0, 200),
            });
            this.handleGeminiTransportFailure(connection, generation, "sdk_error");
          });
        },
        onclose: (event) => {
          this.runGeminiCallbackSafely("close", generation, connection, () => {
            this.log("warn", "gemini_live_close", {
              code: event.code,
              reason: event.reason,
              clean: event.wasClean,
            });

            if (this.closingGemini) {
              return;
            }

            this.handleGeminiTransportFailure(
              connection ?? this.device,
              generation,
              `close_${event.code}`,
            );
          });
        },
      },
    });

    let timedOut = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;

    const timeout = new Promise<never>((_resolve, reject) => {
      connectTimer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`Gemini Live setup exceeded ${GEMINI_CONNECT_TIMEOUT_MS} ms.`));
      }, GEMINI_CONNECT_TIMEOUT_MS);
    });

    let session: LiveSession;

    try {
      session = await Promise.race([connectPromise, timeout]);
    } catch (error) {
      if (timedOut) {
        void connectPromise.then(
          (lateSession) => {
            try {
              lateSession.close();
            } catch {
              // A late setup can close itself before the timeout cleanup runs.
            }

            return undefined;
          },
          () => undefined,
        );
      }

      throw error;
    } finally {
      if (connectTimer) {
        clearTimeout(connectTimer);
      }
    }

    if (generation !== this.liveGeneration || this.closingGemini) {
      try {
        session.close();
      } catch {
        // A stale session may already have closed while connect was resolving.
      }

      throw new Error("stale Gemini Live connection");
    }

    this.gemini = session;

    return session;
  }

  invalidateGeminiForReconnect(reason: string): void {
    const session = this.gemini;

    if (this.pendingProviderTurn && this.answerAwaitingProvider) {
      this.observedTurns.set(this.pendingProviderTurn.id, this.observeSubmittedTurn());
    }

    this.gemini = undefined;
    ++this.liveGeneration;
    this.resetLiveBuffers();
    this.releaseKeepAlive?.();
    this.releaseKeepAlive = undefined;
    this.closingGemini = true;
    this.log("warn", "gemini_live_reconnect", { reason: reason.slice(0, 120) });

    try {
      session?.close();
    } catch {
      // Closing an already closed provider socket is harmless.
    }

    this.closingGemini = false;
  }

  scheduleGeminiReconnect(connection: InterviewConnection | undefined, reason: string): void {
    const interviewGeneration = this.ensureInterviewGeneration();

    if (this.state.phase !== "interviewing" || this.gemini || !interviewGeneration) {
      return;
    }

    this.pendingReconnect = {
      connection,
      reason,
      interviewGeneration,
      epoch: this.reconnectEpoch,
    };
    this.startPendingReconnect();
  }

  async reconnectGemini(task: ReconnectTask): Promise<void> {
    for (let attempt = 1; attempt <= MAX_LIVE_RECONNECT_ATTEMPTS; attempt += 1) {
      if (!this.isReconnectTaskCurrent(task)) {
        return;
      }

      this.reconnectAttempts = attempt;
      // oxlint-disable-next-line eslint/no-await-in-loop -- reconnect attempts must wait for their individual backoff
      await new Promise<void>((resolve) => {
        setTimeout(resolve, liveReconnectDelayMs(attempt, LIVE_RECONNECT_DELAY_MS));
      });

      if (!this.isReconnectTaskCurrent(task)) {
        return;
      }

      const configuration = resolveInterviewConfiguration({
        topicIds: this.state.topicIds,
        legacyTopicId: this.state.topicId,
        questionCount: this.state.questionCount,
        difficulty: this.state.difficulty,
      });

      if (!configuration) {
        throw new Error("saved interview configuration is invalid");
      }

      const target = this.device ?? task.connection;
      const generation = ++this.liveGeneration;
      const pendingTurn = this.pendingProviderTurn;

      const handle = pendingTurn ? undefined : this.readResumptionHandle(task.interviewGeneration);

      const recoveryContext = handle
        ? undefined
        : {
            casePresentation: this.openingCaseText.slice(0, 4_000),
            currentQuestion:
              this.openingStage === "complete"
                ? this.authoritativeRecoveryQuestion().slice(0, 4_000)
                : "",
            persistedAnswerCount: this.answerCount,
            plannedQuestionCount: this.plannedQuestionCount,
          };

      this.connecting = true;
      this.reconnectConnectingTask = task;
      this.closingGemini = false;

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- reconnect attempts must complete before the next attempt starts
        const session = await this.openGeminiSession(
          target,
          buildInterviewTopic(configuration.topicIds),
          configuration,
          generation,
          handle,
          recoveryContext,
        );

        if (
          !this.isReconnectTaskCurrent(task) ||
          generation !== this.liveGeneration ||
          this.gemini !== session
        ) {
          return;
        }

        // `keepAliveWhile` protects only this reconnect operation. A Live
        // WebSocket also needs a long-lived hold after reconnect succeeds or
        // the Durable Object can hibernate and stop receiving SDK callbacks.
        // oxlint-disable-next-line eslint/no-await-in-loop -- hold the successfully reconnected session before completing this attempt
        const releaseKeepAlive = await this.keepAlive();

        if (
          !this.isReconnectTaskCurrent(task) ||
          generation !== this.liveGeneration ||
          this.gemini !== session
        ) {
          releaseKeepAlive();

          return;
        }

        this.releaseKeepAlive?.();
        this.releaseKeepAlive = releaseKeepAlive;
        // Both provider setup and keep-alive acquisition can outlive a client
        // socket. Prefer the current sink, retaining offline replay behavior
        // when the client is still inside its reconnect grace period.
        const activeConnection = this.device ?? target;

        if (pendingTurn) {
          if (!this.replayPendingProviderTurn(session, activeConnection, generation, pendingTurn)) {
            throw new Error("failed to replay pending provider turn");
          }
        } else if (!handle && activeConnection) {
          this.resumeFreshGeminiSession(activeConnection);
        }

        this.reconnectAttempts = 0;

        if (activeConnection) {
          this.resyncConnection(activeConnection);
        }

        this.pendingReconnect = undefined;
        this.log("info", "gemini_reconnected", {
          reason: task.reason.slice(0, 100),
          resumed: Boolean(handle),
        });

        return;
      } catch (error) {
        if (!this.isReconnectTaskCurrent(task)) {
          return;
        }

        this.invalidateGeminiForReconnect(`reconnect attempt ${attempt} failed`);

        // Resumption handles are opaque and can expire or be rejected. Do not
        // spend every retry presenting the same bad handle; the next attempt
        // starts a fresh Live transport and replays the persisted question.
        if (handle) {
          this.clearResumptionHandle(task.interviewGeneration);
        }

        if (attempt === MAX_LIVE_RECONNECT_ATTEMPTS) {
          throw error;
        }
      } finally {
        if (this.reconnectConnectingTask === task) {
          this.reconnectConnectingTask = undefined;

          if (this.reconnectTask === task && task.epoch === this.reconnectEpoch) {
            this.connecting = false;
          }
        }

        if (this.pendingReconnect) {
          this.startPendingReconnect();
        }
      }
    }
  }

  finalizeAfterLiveFailure(connection: InterviewConnection | undefined, reason: string): void {
    this.cancelReconnectTask();
    const target = this.device ?? connection ?? this.detachedConnection("live-failure");

    if (this.answerAwaitingProvider) {
      this.saveSubmittedAnswer();
    }

    this.closeGeminiSession(reason, true);

    if (this.state.phase === "interviewing" && this.hasSavedCandidateWork) {
      this.runProtected(() => this.salvageInterview(target, reason), "live_salvage_failed");

      return;
    }

    if (this.state.phase === "interviewing") {
      this.updateInterview(target, {
        phase: "idle",
        openingStage: "complete",
        casePresentation: "",
        currentQuestion: "",
      });
      this.sendJSON(target, { type: "error", message: "Gemini Live closed the interview." });
      this.sendStatus(target, "idle");
    }
  }

  async startLiveSession(
    connection: InterviewConnection,
    request: StartLiveSessionRequest,
  ): Promise<void> {
    if (this.finalizationPromise) {
      this.sendJSON(connection, {
        type: "error",
        message: "The previous review is still being prepared. Please wait a moment.",
      });

      return;
    }

    if (this.state.phase === "interviewing") {
      this.claimConnection(connection);
      this.resyncConnection(connection);

      if (!this.gemini && !this.connecting) {
        this.scheduleGeminiReconnect(connection, "start_call reattach");
      }

      return;
    }

    // A new interview supersedes any old reconnect backoff. The old task may
    // still be sleeping, but its epoch check prevents it from touching this
    // interview or its Gemini session.
    this.cancelReconnectTask();

    if (this.gemini || this.connecting) {
      return;
    }

    const configuration = resolveInterviewConfiguration({
      topicIds: request.topic_ids,
      legacyTopicId: request.topic_id,
      questionCount: request.question_count,
      difficulty: request.difficulty,
    });

    if (!configuration) {
      this.sendJSON(connection, {
        type: "error",
        message: "Select one or more valid pediatric oral-board topics.",
      });

      return;
    }

    const topic = buildInterviewTopic(configuration.topicIds);

    if (!this.env.ZEROROUTER_API_KEY.trim()) {
      this.sendJSON(connection, { type: "error", message: "Gemini Live is not configured." });

      return;
    }

    this.claimConnection(connection);
    this.scoreRecipient = this.name.startsWith("esp32") ? connection : undefined;
    const interviewGeneration = crypto.randomUUID();
    this.resumptionHandleUsable = true;
    // A failed delete cannot make the next interview reuse the old row: every
    // handle read is additionally scoped to this newly generated identity.
    this.clearResumptionHandle();
    const generation = ++this.liveGeneration;
    this.resetTurnState();
    this.inputAudioRate.reset();
    this.lastPcmRateLimitLogAt = 0;
    this.resetOutputAudio();
    this.closingGemini = false;
    this.lastStatus = "idle";
    this.openingStage = "warming_up";
    const startupOwner = {};
    this.startupOwner = startupOwner;
    this.connecting = true;
    this.reconnectAttempts = 0;
    this.updateInterview(connection, {
      phase: "interviewing",
      interviewGeneration,
      topicId: configuration.topicIds[0],
      topicIds: configuration.topicIds,
      questionCount: configuration.questionCount,
      difficulty: configuration.difficulty,
      openingStage: "warming_up",
      casePresentation: "",
      currentQuestion: "Generating a new oral-board vignette...",
      pendingExchange: undefined,
      exchanges: [],
      reportId: "",
      cheatsheetAvailable: false,
      evaluation: undefined,
    });
    this.log("info", "interview_started", {
      topicIds: configuration.topicIds,
      difficulty: configuration.difficulty,
    });

    try {
      const releaseKeepAlive = await this.keepAlive();

      if (generation !== this.liveGeneration || this.startupOwner !== startupOwner) {
        releaseKeepAlive();

        return;
      }

      this.releaseKeepAlive = releaseKeepAlive;

      // Generate the clinical content through a schema-constrained text model
      // before Live connects. Live then receives and speaks the exact durable
      // case instead of being asked to invent content and obey an audio turn
      // boundary simultaneously—a behavior that proved stochastic in
      // production even with retries.
      const openingCaseText = await this.services.generateOpeningCase(
        this.env.ZEROROUTER_API_KEY,
        topic,
        configuration.difficulty,
      );

      if (
        generation !== this.liveGeneration ||
        this.state.interviewGeneration !== interviewGeneration
      ) {
        return;
      }

      // The exact case is already validated. Start its audio generation while
      // Gemini Live connects and completes its cold-session warm-up so the
      // candidate does not pay those independent network latencies serially.
      this.prewarmOpeningCaseSpeech(openingCaseText);
      this.updateInterview(connection, {
        casePresentation: openingCaseText,
        currentQuestion: openingPresentationForDisplay(openingCaseText),
      });
      this.log("info", "opening_case_ready", {
        characters: openingCaseText.length,
      });
      const target = this.device;

      if (!target) {
        return;
      }

      await this.openGeminiSession(target, topic, configuration, generation, undefined, {
        casePresentation: openingCaseText,
        currentQuestion: "",
        persistedAnswerCount: 0,
        plannedQuestionCount: configuration.questionCount,
      });

      if (generation !== this.liveGeneration) {
        return;
      }

      // Setup belongs to this interview generation, not the socket that
      // started it. A replacement must receive the first provider turn; with
      // no socket, release the idle transport so reconnect can replay it.
      const activeConnection = this.device;

      if (!activeConnection) {
        this.deferOpeningPlaybackUntilReconnect("client disconnected during setup");

        return;
      }

      this.sendJSON(activeConnection, {
        type: "audio_config",
        format: "pcm16",
        sampleRate: DEVICE_SAMPLE_RATE,
      });
      this.askGemini(activeConnection, geminiWarmUpTurn());
    } catch (error) {
      if (generation !== this.liveGeneration) {
        return;
      }

      this.log("error", "gemini_live_start_failed", {
        error: String(error).slice(0, 240),
      });
      this.closeGeminiSession("Gemini Live startup failed", true);
      this.sendJSON(connection, {
        type: "error",
        message: "The examiner could not start. Please retry in a moment.",
      });
      this.updateInterview(connection, {
        phase: "idle",
        openingStage: "complete",
        casePresentation: "",
        currentQuestion: "",
      });
      this.sendStatus(connection, "idle");
    } finally {
      if (this.startupOwner === startupOwner) {
        this.startupOwner = undefined;
        this.connecting = false;
        this.startPendingReconnect();
      }
    }
  }

  /**
   * Clears everything scoped to the conversation rather than to the socket, so
   * that starting a session and tearing one down cannot drift apart.
   */
  resetTurnState(): void {
    this.clearPendingProviderTurn();
    this.turnFinalizationGeneration = undefined;
    this.deferredTransportFailure = undefined;
    this.resetLiveBuffers();
    this.openingStage = "complete";
    this.openingAudioRetryCount = 0;
    this.openingCaseText = "";
    this.openingCaseSpeechText = "";
    this.openingCaseSpeech = undefined;
    this.openingCaseSpeechPromise = undefined;
    this.lastOpeningTranscript = "";
    this.pendingQuestion = "";
    this.pendingAnswer = "";
    this.pendingFollowUps = [];
    this.pendingCaseInformation = [];
    this.pendingPartialAnswer = "";
    this.activeQuestion = "";
  }

  resetLiveBuffers(): void {
    this.inputTranscript = "";
    this.outputTranscript = "";
    this.interruptedGeneration = false;
    this.candidateActivityStarted = false;
    this.responseCompletionHandled = false;
    this.turnDisposition = "advance_skillset";
    this.turnClassified = false;
    this.awaitingToolContinuation = false;
    this.resetOutputAudio();
  }

  closeGeminiSession(
    reason: string,
    preserveResumptionHandle = false,
    interviewGeneration = this.currentInterviewGeneration(),
  ): void {
    this.cancelReconnectTask();
    this.clearDeferredEnd();
    this.clearPendingProviderTurn();
    this.turnFinalizationGeneration = undefined;
    this.deferredTransportFailure = undefined;
    this.closingGemini = true;
    this.log("info", "gemini_live_closed", { reason: reason.slice(0, 100) });
    const session = this.gemini;
    this.gemini = undefined;
    ++this.liveGeneration;
    this.startupOwner = undefined;
    this.connecting = false;
    this.reconnectAttempts = MAX_LIVE_RECONNECT_ATTEMPTS;
    this.resetLiveBuffers();
    this.lastStatus = "idle";
    this.inputAudioRate.reset();
    this.lastPcmRateLimitLogAt = 0;
    this.releaseKeepAlive?.();
    this.releaseKeepAlive = undefined;

    if (!preserveResumptionHandle) {
      this.clearResumptionHandle(interviewGeneration);
    }

    try {
      session?.close();
    } catch {
      // Closing an already closed provider socket is harmless.
    }

    this.closingGemini = false;
  }

  resetOutputAudio(): void {
    this.outputAudio.clear();
    this.turnProducedAudio = false;
    this.turnAudioDeliveryFailed = false;
  }

  closeLiveSession(reason: string, ownerConnection?: InterviewConnection): void {
    this.cancelReconnectTask();
    this.closeGeminiSession(reason);

    const replacementAttached = Boolean(
      this.device && ownerConnection && this.device.id !== ownerConnection.id,
    );

    if (!replacementAttached) {
      if (this.clientGraceTimer) {
        clearTimeout(this.clientGraceTimer);
      }

      this.clientGraceTimer = undefined;
      this.disconnectedDeviceId = undefined;
      this.device = undefined;
    }
  }

  /**
   * Replays evaluation for an interrupted interview without opening Gemini.
   * This is intentionally a device-protocol escape hatch for recovering a
   * report after a transport or UI interruption; it never resets exchanges.
   */
  async recoverReport(connection: InterviewConnection): Promise<void> {
    if (
      this.finalizationPromise ||
      this.connecting ||
      this.reconnectTask ||
      (this.gemini && this.state.phase === "interviewing")
    ) {
      this.sendJSON(connection, {
        type: "error",
        message: "The interview is still connected; stop it before recovering the report.",
      });

      return;
    }

    if (
      !this.hasSavedCandidateWork ||
      !["interviewing", "evaluating", "evaluation_failed"].includes(this.state.phase)
    ) {
      this.sendJSON(connection, {
        type: "error",
        message: "No interrupted interview with saved answers is available.",
      });

      return;
    }

    this.claimConnection(connection);
    this.updateInterview(connection, { phase: "evaluating" });
    this.sendStatus(connection, "evaluating");
    await this.keepAliveWhile(() => this.finishInterview(connection));
  }

  forwardAudio(connection: InterviewConnection, audio: ArrayBuffer): void {
    if (
      this.device?.id !== connection.id ||
      this.state.phase !== "interviewing" ||
      !this.gemini ||
      this.connecting ||
      this.lastStatus !== "listening"
    ) {
      return;
    }

    if (!isValidPcm16Input(audio)) {
      this.log("warn", "invalid_pcm_frame", {
        connectionId: connection.id,
        bytes: audio.byteLength,
      });

      return;
    }

    if (!this.inputAudioRate.accept(audio.byteLength)) {
      const now = Date.now();

      if (now - this.lastPcmRateLimitLogAt >= 1_000) {
        this.lastPcmRateLimitLogAt = now;
        this.log("warn", "pcm_rate_limited", {
          connectionId: connection.id,
          bytes: audio.byteLength,
        });
      }

      return;
    }

    if (!this.candidateActivityStarted) {
      const pending = this.beginCandidateAudioTurn();

      if (
        !this.safeGeminiSend(this.gemini, "activity_start", (session) => {
          session.sendRealtimeInput({ activityStart: {} });
        })
      ) {
        return;
      }

      this.candidateActivityStarted = true;
      this.armCandidateTurnDeadline(pending, connection);
    }

    const pending = this.pendingProviderTurn;

    if (pending?.kind === "candidate_audio" && pending.replayable) {
      if (pending.bytes + audio.byteLength <= MAX_REPLAYABLE_CANDIDATE_AUDIO_BYTES) {
        const lastIndex = pending.chunks.length - 1;
        const last = pending.chunks[lastIndex];

        if (last && last.byteLength + audio.byteLength <= MAX_INPUT_PCM_BYTES) {
          const combined = new Uint8Array(last.byteLength + audio.byteLength);
          combined.set(new Uint8Array(last), 0);
          combined.set(new Uint8Array(audio), last.byteLength);
          pending.chunks[lastIndex] = combined.buffer;
        } else {
          pending.chunks.push(audio.slice(0));
        }

        pending.bytes += audio.byteLength;
      } else {
        pending.chunks = [];
        pending.bytes += audio.byteLength;
        pending.replayable = false;
      }
    }

    this.safeGeminiSend(this.gemini, "audio", (session) => {
      session.sendRealtimeInput({
        audio: {
          data: encodeBase64(audio),
          mimeType: `audio/pcm;rate=${DEVICE_SAMPLE_RATE}`,
        },
      });
    });
  }

  commitAudioTurn(connection: InterviewConnection): void {
    if (this.device?.id !== connection.id) {
      return;
    }

    if (!this.gemini || !this.candidateActivityStarted) {
      // The answer was already submitted or discarded, for example while the
      // client was reconnecting. Tell it where the interview is now.
      this.sendStatus(connection, this.statusForState());

      return;
    }

    this.submitCandidateAudio(connection, "activity_end");
  }

  /** A new answer needs a new classification and its own completion signal. */
  expectCandidateResponse(): void {
    this.responseCompletionHandled = false;
    this.turnDisposition = "advance_skillset";
    this.turnClassified = false;
    this.awaitingToolContinuation = false;
  }

  /** Closes the open microphone turn, whether the candidate or the clock ended it. */
  submitCandidateAudio(connection: InterviewConnection, operation: string): boolean {
    this.expectCandidateResponse();

    if (
      !this.safeGeminiSend(this.gemini, operation, (session) => {
        session.sendRealtimeInput({ activityEnd: {} });
      })
    ) {
      return false;
    }

    this.clearCandidateTurnTimer();
    this.candidateActivityStarted = false;
    const pending = this.pendingProviderTurn;

    if (pending?.kind === "candidate_audio") {
      pending.committed = true;
      this.armProviderResponseDeadline(pending);
    }

    // Close the input window even if the client is not there to be told.
    this.lastStatus = "thinking";
    this.sendStatus(connection, "thinking");

    return true;
  }

  forwardCandidateText(connection: InterviewConnection, text: string): void {
    const gemini = this.gemini;

    const rejectionReason =
      this.device?.id !== connection.id
        ? "device_mismatch"
        : this.state.phase !== "interviewing"
          ? "interview_not_active"
          : !gemini
            ? "gemini_not_connected"
            : this.lastStatus !== "listening"
              ? "interviewer_not_listening"
              : null;

    if (rejectionReason) {
      this.sendJSON(connection, {
        type: "candidate_text_ack",
        accepted: false,
        reason: rejectionReason,
      });

      return;
    }

    if (!gemini) {
      return;
    }

    // Close the input window before anything can be sent back, so a second
    // typed answer cannot slip in ahead of the `thinking` status below.
    this.lastStatus = "thinking";
    this.expectCandidateResponse();
    this.inputTranscript = text;
    const replacesAudioTurn = this.candidateActivityStarted;
    this.candidateActivityStarted = false;
    const pending = this.beginCandidateTextTurn(text);

    if (
      !this.safeGeminiSend(gemini, "candidate_text", (session) => {
        session.sendRealtimeInput({ text });

        // Realtime text received while manual audio activity is open belongs to
        // that same candidate turn. Close it after the text so Gemini produces
        // one response instead of leaving the ambient microphone turn active.
        if (replacesAudioTurn) {
          session.sendRealtimeInput({ activityEnd: {} });
        }
      })
    ) {
      this.sendJSON(connection, {
        type: "candidate_text_ack",
        accepted: true,
        recovering: true,
      });

      return;
    }

    this.armProviderResponseDeadline(pending);
    this.sendJSON(connection, {
      type: "candidate_text_ack",
      accepted: true,
      turnComplete: true,
    });
    this.sendStatus(connection, "thinking");
  }

  handleGeminiMessage(message: LiveMessage, generation: number): void {
    if (generation !== this.liveGeneration) {
      return;
    }

    const resumption = message.sessionResumptionUpdate;

    if (resumption) {
      const interviewGeneration = this.ensureInterviewGeneration();

      if (resumption.resumable && resumption.newHandle) {
        this.writeResumptionHandle(interviewGeneration, resumption.newHandle);
      } else if (resumption.resumable === false) {
        this.clearResumptionHandle(interviewGeneration);
      }
    }

    if (message.goAway) {
      this.log("warn", "gemini_live_go_away", {
        timeLeft: message.goAway.timeLeft,
      });
      this.handleGeminiTransportFailure(
        this.device,
        generation,
        `go_away_${message.goAway.timeLeft ?? "unknown"}`,
      );

      return;
    }

    // Provider messages remain authoritative during the client grace window.
    // Use a no-op connection so a completed turn can still be persisted and a
    // replacement socket can receive the durable state on reconnect.
    const connection = this.device ?? this.detachedConnection("offline-client");

    if (message.toolCall?.functionCalls?.length) {
      this.refreshProviderResponseDeadline(generation);

      const responses = message.toolCall.functionCalls.map((call) => {
        let output = "Continue with the spoken examiner response.";

        if (call.name === TURN_DISPOSITION_TOOL) {
          const disposition = call.args?.disposition;

          if (
            disposition === "advance_skillset" ||
            disposition === "probe_current_answer" ||
            disposition === "provide_case_information"
          ) {
            const probeCapReached =
              disposition === "probe_current_answer" &&
              Boolean(this.pendingQuestion) &&
              this.pendingFollowUps.length >= MAX_FOLLOW_UPS_PER_EXCHANGE - 1;

            this.turnDisposition = probeCapReached ? "advance_skillset" : disposition;
            this.turnClassified = true;

            if (probeCapReached) {
              this.log("info", "probe_limit_reached", {
                completedFollowUps: this.pendingFollowUps.length,
                answeringFinalFollowUp: true,
              });
            }

            output = turnDispositionToolOutput(
              this.turnDisposition,
              this.answerCount,
              this.plannedQuestionCount,
            );
          }

          this.awaitingToolContinuation = true;
        }

        const response = new FunctionResponse();
        response.id = call.id;
        response.name = call.name;
        response.response = { output };

        return response;
      });

      this.safeGeminiSend(this.gemini, "tool_response", (session) => {
        const params = new LiveSendToolResponseParameters();
        params.functionResponses = responses;
        session.sendToolResponse(params);
      });

      return;
    }

    if (message.toolCallCancellation) {
      this.refreshProviderResponseDeadline(generation);
      this.awaitingToolContinuation = false;
      this.log("warn", "gemini_tool_call_cancelled", {
        ids: message.toolCallCancellation.ids,
      });
    }

    const content = message.serverContent;

    if (!content) {
      return;
    }

    const parts = content.modelTurn?.parts ?? [];

    if (
      content.inputTranscription?.text ||
      content.outputTranscription?.text ||
      parts.some((part) => Boolean(part.text) || Boolean(part.inlineData?.data)) ||
      content.generationComplete ||
      content.turnComplete ||
      content.interrupted
    ) {
      this.refreshProviderResponseDeadline(generation);
    }

    if (content.interrupted) {
      this.log("info", "gemini_generation_interrupted", {
        answerCharacters: this.inputTranscript.length,
      });
      this.interruptedGeneration = true;
      this.resetOutputAudio();
      this.outputTranscript = "";
      this.sendJSON(connection, { type: "playback_interrupt" });
      this.sendStatus(connection, "listening");

      return;
    }

    if (content.inputTranscription?.text) {
      this.inputTranscript = appendBoundedTranscript(
        this.inputTranscript,
        content.inputTranscription.text,
      );
      // Transcription is a partial observation, not an input-state boundary.
      // The explicit commit path owns the listening -> thinking transition.
    }

    if (content.outputTranscription?.text) {
      this.awaitingToolContinuation = false;
      this.outputTranscript = appendBoundedTranscript(
        this.outputTranscript,
        content.outputTranscription.text,
      );
    }

    for (const part of content.modelTurn?.parts ?? []) {
      const inline = part.inlineData;

      if (!inline?.data) {
        continue;
      }

      if (!isBoundedProviderAudio(inline.data)) {
        this.log("error", "gemini_audio_chunk_rejected", {
          encodedCharacters: inline.data.length,
        });
        this.handleGeminiTransportFailure(connection, generation, "oversized_audio_chunk");

        return;
      }

      this.awaitingToolContinuation = false;
      const rate = inline.mimeType?.includes("rate=16000") ? 16_000 : GEMINI_OUTPUT_SAMPLE_RATE;
      const pcm = resamplePcm16(decodeBase64(inline.data), rate, DEVICE_SAMPLE_RATE);
      this.queueOutputAudio(pcm, connection);

      if (this.lastStatus !== "speaking") {
        this.sendStatus(connection, "speaking");
      }
    }

    const responseComplete = isResponseComplete(content);

    if (responseComplete && this.awaitingToolContinuation) {
      return;
    }

    if (this.deferredEnd) {
      // The rest of the answer's transcript can follow `generationComplete`.
      if (shouldEndTurn(content)) {
        this.settleDeferredEnd();
      }

      return;
    }

    if (responseComplete && this.interruptedGeneration) {
      this.interruptedGeneration = false;
      this.clearPendingProviderTurn();
      this.sendStatus(connection, "listening");

      return;
    }

    if (!shouldEndTurn(content)) {
      return;
    }

    if (this.responseCompletionHandled) {
      return;
    }

    this.responseCompletionHandled = true;
    const completedProviderTurn = this.pendingProviderTurn;
    const durableProgressBeforeFinalization = this.durableTurnProgressFingerprint();

    if (this.answerAwaitingProvider) {
      // A replay can be transcribed less completely than the original was.
      this.inputTranscript = this.observeSubmittedTurn().answer;
    }

    this.clearPendingProviderTurn();
    const audioDrained = this.flushOutputAudio(connection);
    this.turnFinalizationGeneration = generation;
    this.runProtected(async () => {
      try {
        await audioDrained;

        if (generation !== this.liveGeneration) {
          return;
        }

        // A client socket is an output sink, not the authority for the Gemini
        // turn. During the reconnect grace period the provider can finish a
        // response while no socket is attached; persist that turn against the
        // no-op connection so the replacement client receives the updated state.
        await this.finishGeminiTurn(connection, generation);
        const activeConnection = this.device;

        if (generation === this.liveGeneration && activeConnection) {
          this.sendJSON(activeConnection, {
            type: "turn_complete",
            answerCount: this.answerCount,
            questionNumber: this.questionNumber,
          });
        }
      } catch (error) {
        this.log("error", "turn_finalization_failed", {
          error: String(error).slice(0, 240),
        });

        if (generation === this.liveGeneration) {
          if (
            completedProviderTurn &&
            this.durableTurnProgressFingerprint() === durableProgressBeforeFinalization
          ) {
            this.pendingProviderTurn = completedProviderTurn;
            this.clearResumptionHandle(this.currentInterviewGeneration());
            this.sendJSON(this.device ?? connection, {
              type: "turn_recovery",
              action: "retrying",
              message: "That turn could not be saved. Reconnecting and retrying it safely…",
            });
          }

          this.deferredTransportFailure = {
            connection,
            generation,
            reason: "turn_finalization_failed",
          };
        }
      } finally {
        if (this.turnFinalizationGeneration === generation) {
          this.turnFinalizationGeneration = undefined;
          const deferred = this.deferredTransportFailure;
          this.deferredTransportFailure = undefined;

          if (deferred?.generation === generation && generation === this.liveGeneration) {
            this.handleGeminiTransportFailure(deferred.connection, generation, deferred.reason);
          }
        }
      }
    }, "turn_finalization_failed");
  }

  /** Provider callbacks must never be able to tear down the client socket. */
  handleGeminiMessageSafely(
    message: LiveMessage,
    generation: number,
    connection?: InterviewConnection,
  ): void {
    this.runGeminiCallbackSafely("message", generation, connection, () => {
      this.handleGeminiMessage(message, generation);
    });
  }

  runGeminiCallbackSafely(
    operation: "message" | "error" | "close",
    generation: number,
    connection: InterviewConnection | undefined,
    callback: () => void,
  ): void {
    if (generation !== this.liveGeneration) {
      return;
    }

    try {
      callback();
    } catch (error) {
      if (generation !== this.liveGeneration) {
        return;
      }

      this.log("error", `gemini_${operation}_callback_failed`, {
        error: String(error).slice(0, 240),
      });

      try {
        this.handleGeminiTransportFailure(
          this.device ?? connection,
          generation,
          `${operation}_callback_failed`,
        );
      } catch (recoveryError) {
        this.log("error", "gemini_callback_recovery_failed", {
          operation,
          error: String(recoveryError).slice(0, 240),
        });
      }
    }
  }

  /**
   * Plays exact opening text through Gemini TTS when the Live model returns a
   * transcript-only turn. Frames are paced at their PCM duration so the ESP32
   * jitter queue and browser playback queue see the same realtime envelope as
   * native Live audio.
   */
  openingPlaybackIsCurrent(generation: number, stage: "case" | "first_question"): boolean {
    const expectedStage = stage === "case" ? "presenting_case" : "asking_first_question";

    return (
      generation === this.liveGeneration &&
      this.state.phase === "interviewing" &&
      this.openingStage === expectedStage
    );
  }

  async playOpeningSpeechFallback(
    stage: "case" | "first_question",
    text: string,
    generation: number,
  ): Promise<OpeningPlaybackResult> {
    if (!this.openingPlaybackIsCurrent(generation, stage)) {
      return "stale";
    }

    try {
      const speech =
        stage === "case"
          ? await this.openingCaseSpeechForPlayback(text)
          : await this.synthesizeReliableOpeningSpeech(text);

      if (!this.openingPlaybackIsCurrent(generation, stage)) {
        return "stale";
      }

      const pcm = resamplePcm16(speech.pcm, speech.sampleRate, DEVICE_SAMPLE_RATE);
      const target = this.device;

      if (!target) {
        return "unavailable";
      }

      this.sendStatus(target, "speaking");
      const framer = new PcmFramer(OUTPUT_PCM_FRAME_BYTES);
      let sentBytes = 0;

      const sendFrame = async (
        frame: Uint8Array,
      ): Promise<Exclude<OpeningPlaybackResult, "played"> | null> => {
        if (!this.openingPlaybackIsCurrent(generation, stage)) {
          return "stale";
        }

        if (this.device?.id !== target.id || !this.safeDeviceSend(target, frame)) {
          return "unavailable";
        }

        sentBytes += frame.byteLength;

        const playbackMs = Math.max(
          1,
          Math.round((frame.byteLength / PCM16_BYTES_PER_SECOND) * 1_000),
        );

        await new Promise<void>((resolve) => {
          setTimeout(resolve, playbackMs);
        });

        return null;
      };

      for (const frame of framer.write(pcm)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- audio frames must preserve ordering and real-time playback pacing
        const issue = await sendFrame(frame);

        if (issue) {
          return issue;
        }
      }

      const tail = framer.flush();

      if (tail) {
        const issue = await sendFrame(tail);

        if (issue) {
          return issue;
        }
      }

      if (!this.openingPlaybackIsCurrent(generation, stage)) {
        return "stale";
      }

      if (this.device?.id !== target.id) {
        return "unavailable";
      }

      if (sentBytes === 0) {
        return "failed";
      }

      this.sendJSON(target, {
        type: "opening_audio_fallback",
        stage,
        bytes: sentBytes,
      });
      this.log("info", "opening_audio_fallback_played", {
        stage,
        bytes: sentBytes,
      });

      return "played";
    } catch (error) {
      if (!this.openingPlaybackIsCurrent(generation, stage)) {
        return "stale";
      }

      this.log("error", "opening_audio_fallback_failed", {
        stage,
        error: String(error).slice(0, 200),
      });

      return "failed";
    }
  }

  /**
   * Keep exact opening speech available when either provider is rate-limited.
   * Cloudflare's native binding is primary because it returns the device's raw
   * PCM format directly; ZeroRouter's Gemini voice is fallback.
   */
  async synthesizeReliableOpeningSpeech(text: string): Promise<OpeningSpeech> {
    if (this.env.AI) {
      try {
        return await this.services.synthesizeCloudflareSpeech(this.env.AI, text);
      } catch (error) {
        this.log("warn", "cloudflare_opening_tts_failed", {
          error: String(error).slice(0, 180),
        });
      }
    }

    return this.services.synthesizeOpeningSpeech(this.env.ZEROROUTER_API_KEY, text);
  }

  async openingCaseSpeechForPlayback(text: string): Promise<OpeningSpeech> {
    const normalized = normalizeTranscript(text);

    if (!normalized) {
      throw new Error("Opening case speech input is empty.");
    }

    if (this.openingCaseSpeechText !== normalized) {
      this.openingCaseSpeechText = normalized;
      this.openingCaseSpeech = undefined;
      this.openingCaseSpeechPromise = undefined;
    }

    if (this.openingCaseSpeech) {
      return this.openingCaseSpeech;
    }

    const pending =
      this.openingCaseSpeechPromise ?? this.synthesizeReliableOpeningSpeech(normalized);

    this.openingCaseSpeechPromise = pending;

    try {
      const speech = await pending;

      if (this.openingCaseSpeechText === normalized) {
        this.openingCaseSpeech = speech;
      }

      return speech;
    } finally {
      if (this.openingCaseSpeechPromise === pending) {
        this.openingCaseSpeechPromise = undefined;
      }
    }
  }

  prewarmOpeningCaseSpeech(text: string): void {
    const normalized = normalizeTranscript(text);

    if (!normalized) {
      return;
    }

    if (this.openingCaseSpeechText === normalized && this.openingCaseSpeech) {
      return;
    }

    this.runProtected(
      () => this.openingCaseSpeechForPlayback(normalized).then(() => undefined),
      "opening_case_prewarm_failed",
    );
  }

  sendAssistantTranscript(connection: InterviewConnection, text: string): void {
    const normalized = normalizeTranscript(text);

    if (
      !normalized ||
      (this.openingSequenceInProgress && normalized === this.lastOpeningTranscript)
    ) {
      return;
    }

    this.sendJSON(connection, { type: "transcript_start", role: "assistant" });
    this.sendJSON(connection, {
      type: "transcript_end",
      role: "assistant",
      text: normalized,
    });

    if (this.openingSequenceInProgress) {
      this.lastOpeningTranscript = normalized;
    }
  }

  deferOpeningPlaybackUntilReconnect(reason: string): void {
    const replacement = this.device;
    this.openingAudioRetryCount = 0;
    this.closeGeminiSession(reason);

    if (replacement) {
      this.scheduleGeminiReconnect(replacement, reason);
    }
  }

  failOpeningAudio(
    connection: InterviewConnection,
    generation: number,
    stage: "case" | "first_question",
  ): void {
    if (!this.openingPlaybackIsCurrent(generation, stage)) {
      return;
    }

    this.failOpening(
      connection,
      generation,
      "opening audio unavailable",
      `The ${stage.replace("_", " ")} audio could not play. Please retry the interview.`,
    );
  }

  failOpening(
    connection: InterviewConnection,
    generation: number,
    reason: string,
    message: string,
  ): void {
    if (generation !== this.liveGeneration || this.state.phase !== "interviewing") {
      return;
    }

    const target = this.device ?? connection;
    this.closeGeminiSession(reason);
    this.openingStage = "complete";
    this.openingAudioRetryCount = 0;
    this.openingCaseText = "";
    this.lastOpeningTranscript = "";
    this.sendJSON(target, {
      type: "error",
      message,
    });
    this.updateInterview(target, {
      phase: "idle",
      openingStage: "complete",
      casePresentation: "",
      currentQuestion: "",
    });
    this.sendStatus(target, "idle");
  }

  /** Frames Gemini audio; the ESP32 applies flow control at its jitter queue. */
  queueOutputAudio(pcm: Uint8Array, connection: InterviewConnection): void {
    // The warm-up turn exists only to absorb the cold-session anomaly, and an
    // ended interview has no more questions to hear.
    if (this.openingStage === "warming_up" || this.deferredEnd) {
      return;
    }

    if (this.device?.id !== connection.id) {
      // There is no playback sink while the browser/device is reconnecting;
      // discard queued bytes but retain transcript/turn ordering state.
      this.turnAudioDeliveryFailed = true;
      this.outputAudio.clear();

      return;
    }

    this.turnProducedAudio = true;

    for (const frame of this.outputAudio.write(pcm)) {
      if (!this.safeDeviceSend(connection, frame)) {
        this.turnAudioDeliveryFailed = true;

        return;
      }
    }
  }

  /** Emits the partial trailing frame before the ordered turn-complete status. */
  flushOutputAudio(connection: InterviewConnection): Promise<void> {
    const tail = this.outputAudio.flush();

    if (tail && !this.safeDeviceSend(connection, tail)) {
      this.turnAudioDeliveryFailed = true;
    }

    return Promise.resolve();
  }

  async finishGeminiTurn(connection: InterviewConnection, generation: number): Promise<void> {
    if (generation !== this.liveGeneration) {
      return;
    }

    const startedStage = this.openingStage;
    const answerCountBefore = this.answerCount;
    const answer = normalizeTranscript(this.inputTranscript);
    const examinerSpeech = normalizeTranscript(this.outputTranscript);
    const producedAudio = this.turnProducedAudio && !this.turnAudioDeliveryFailed;
    const audioDeliveryFailed = this.turnAudioDeliveryFailed;
    this.inputTranscript = "";
    this.outputTranscript = "";
    this.turnProducedAudio = false;
    this.turnAudioDeliveryFailed = false;
    this.log("info", "gemini_turn_received", {
      startedStage,
      answerCountBefore,
      answerCharacters: answer.length,
      examinerCharacters: examinerSpeech.length,
      disposition: this.turnDisposition,
      producedAudio,
      audioDeliveryFailed,
    });

    // Normal examiner turns can remain text-visible if provider audio is
    // unavailable. Opening audio has a stricter fallback below so the first
    // clinical question is never silently presented.
    if (startedStage === "complete" && examinerSpeech) {
      this.sendAssistantTranscript(connection, examinerSpeech);
    }

    if (!answer) {
      if (startedStage === "warming_up" && !this.device) {
        this.deferOpeningPlaybackUntilReconnect("opening playback client disconnected");

        return;
      }

      // The first generation of a cold Live session behaves differently from
      // every later one: it returns the whole transcript at once and streams
      // its audio after turnComplete. Spend that anomaly on a throwaway
      // warm-up turn so the case presentation is never the first generation.
      if (startedStage === "warming_up") {
        this.updateInterview(connection, { openingStage: "presenting_case" });
        await this.presentPersistedOpeningCase(connection, generation);

        return;
      }

      if (startedStage === "asking_first_question") {
        const firstQuestion = questionForDisplay(examinerSpeech);

        if (!firstQuestion.includes("?")) {
          const target = this.device ?? connection;
          this.sendJSON(target, { type: "playback_interrupt" });

          if (this.openingAudioRetryCount < MAX_OPENING_AUDIO_RETRIES) {
            this.openingAudioRetryCount += 1;
            this.log("warn", "first_question_retry", {
              examinerCharacters: examinerSpeech.length,
            });
            this.askGemini(target, geminiFirstQuestionTurn());

            return;
          }

          this.failOpening(
            target,
            generation,
            "invalid first clinical question",
            "The examiner could not prepare the first question. Please retry the interview.",
          );

          return;
        }

        if (!this.device || audioDeliveryFailed) {
          this.deferOpeningPlaybackUntilReconnect("first question playback disconnected");

          return;
        }

        if (!producedAudio) {
          const playback = await this.playOpeningSpeechFallback(
            "first_question",
            examinerSpeech,
            generation,
          );

          if (playback === "stale") {
            return;
          }

          if (playback === "unavailable") {
            this.deferOpeningPlaybackUntilReconnect("first question playback disconnected");

            return;
          }

          if (playback === "failed") {
            this.failOpeningAudio(connection, generation, "first_question");

            return;
          }

          if (!this.openingPlaybackIsCurrent(generation, "first_question")) {
            return;
          }
        }

        const target = this.device ?? connection;
        this.openingAudioRetryCount = 0;
        this.lastOpeningTranscript = "";
        this.sendAssistantTranscript(target, examinerSpeech);
        this.beginExchange(examinerSpeech);
        this.updateInterview(target, {
          openingStage: "complete",
          casePresentation: this.openingCaseText,
          currentQuestion: firstQuestion,
          pendingExchange: this.pendingExchangeState(),
        });
        this.log("info", "first_question_ready", {
          questionCharacters: firstQuestion.length,
          usedTtsFallback: !producedAudio,
        });
      }

      this.sendStatus(connection, "listening");

      return;
    }

    this.sendJSON(connection, { type: "transcript", role: "user", text: answer });

    if (this.state.phase !== "interviewing") {
      return;
    }

    await this.recordExaminerTurn(connection, answer, examinerSpeech);
  }

  private async recordExaminerTurn(
    connection: InterviewConnection,
    answer: string,
    examinerSpeech: string,
  ): Promise<void> {
    const redirection = redirectionKind(examinerSpeech);

    if (redirection) {
      if (redirection === "unfinished") {
        this.keepUnfinishedAnswer(answer);
      }

      this.sendStatus(connection, "listening");

      return;
    }

    // The model does not reliably honor its own probe limit, so enforce it
    // here: past the cap the next answer closes the exchange whatever the
    // model classified, which keeps the interview reaching its configured target.
    const probeLimitReached =
      this.turnDisposition === "probe_current_answer" &&
      Boolean(this.pendingQuestion) &&
      this.pendingFollowUps.length + 1 >= MAX_FOLLOW_UPS_PER_EXCHANGE;

    if (probeLimitReached) {
      this.log("info", "probe_limit_reached", {
        followUps: this.pendingFollowUps.length,
      });
      this.turnDisposition = "advance_skillset";
    }

    if (this.turnDisposition !== "advance_skillset") {
      if (this.turnDisposition === "probe_current_answer") {
        // The answer just given replies to whatever was last asked; the probe
        // in `examinerSpeech` is what the *next* answer will reply to.
        this.recordAnswerToActiveQuestion(answer);
        this.activeQuestion = examinerSpeech || this.state.currentQuestion;
        this.persistPendingExchange();
      } else {
        // A case-information reply does not ask anything new, so the candidate
        // is still answering the same question. What was disclosed does change
        // how the rest of the answer should be judged.
        this.recordCaseInformation(answer, examinerSpeech);
      }

      this.updateInterview(connection, {
        currentQuestion: questionForDisplay(examinerSpeech) || this.state.currentQuestion,
      });

      this.sendStatus(connection, "listening");

      return;
    }

    this.recordAnswerToActiveQuestion(answer);
    const exchangeQuestion = this.pendingQuestion || this.state.currentQuestion;
    const followUps = this.pendingFollowUps;
    const exchangeAnswer = this.pendingAnswer;
    const caseInformation = this.pendingCaseInformation;

    const exchange: InterviewExchange = { question: exchangeQuestion, answer: exchangeAnswer };

    if (followUps.length > 0) {
      exchange.followUps = followUps;
    }

    if (caseInformation.length > 0) {
      exchange.caseInformation = caseInformation;
    }

    this.beginExchange(examinerSpeech);

    const exchanges = [...this.state.exchanges, exchange];

    this.log("info", "exchange_recorded", {
      persistedAnswerCount: exchanges.length,
      followUpCount: followUps.length,
      finalExchange: exchanges.length >= this.plannedQuestionCount,
    });

    if (exchanges.length >= this.plannedQuestionCount) {
      this.updateInterview(connection, {
        phase: "evaluating",
        pendingExchange: undefined,
        exchanges,
      });
      this.sendStatus(connection, "evaluating");
      await this.finishInterview(connection);

      return;
    }

    const nextQuestion =
      questionForDisplay(examinerSpeech) || "The next clinical question is being prepared.";

    this.activeQuestion ||= nextQuestion;
    this.updateInterview(connection, {
      phase: "interviewing",
      currentQuestion: nextQuestion,
      pendingExchange: this.pendingExchangeState(),
      exchanges,
    });
    this.sendStatus(connection, "listening");
  }

  /**
   * Files the candidate's answer against the question it actually replies to.
   * The first answer of an exchange is the primary one; every later answer is a
   * follow-up, so the report can tell volunteered content from prompted content.
   */
  recordAnswerToActiveQuestion(latest: string): void {
    const question = this.activeQuestion || this.state.currentQuestion;
    const answer = this.withPartialAnswer(latest);
    this.pendingPartialAnswer = "";

    if (!this.pendingQuestion) {
      this.pendingQuestion = question;
      this.pendingAnswer = answer;
      this.persistPendingExchange();

      return;
    }

    const last = this.pendingFollowUps.at(-1);

    if (this.pendingFollowUps.length >= MAX_FOLLOW_UPS_PER_EXCHANGE && last) {
      // Past the cap, keep the content but stop growing the array.
      last.answer = normalizeTranscript(`${last.answer} ${answer}`);
      this.persistPendingExchange();

      return;
    }

    this.pendingFollowUps.push({ question, answer });
    this.persistPendingExchange();
  }

  keepUnfinishedAnswer(answer: string): void {
    this.pendingPartialAnswer = this.withPartialAnswer(answer);
    this.persistPendingExchange();
  }

  /** Joins an unfinished answer to the words that completed it. */
  withPartialAnswer(latest: string): string {
    return normalizeTranscript(`${this.pendingPartialAnswer} ${latest}`);
  }

  /** Starts an exchange with the examiner's whole turn as its question. */
  beginExchange(examinerSpeech: string): void {
    this.pendingQuestion = "";
    this.pendingAnswer = "";
    this.pendingFollowUps = [];
    this.pendingCaseInformation = [];
    this.pendingPartialAnswer = "";
    this.activeQuestion = examinerSpeech;
  }

  recordCaseInformation(request: string, response: string): void {
    const stopInstruction = /use end interview to stop/i.test(response);

    if (
      !response ||
      stopInstruction ||
      this.pendingCaseInformation.length >= MAX_CASE_INFORMATION_PER_EXCHANGE
    ) {
      return;
    }

    const disclosure: CaseInformation = {
      request: request.slice(0, 1_200),
      response: response.slice(0, 1_200),
      afterReplies: this.pendingQuestion ? this.pendingFollowUps.length + 1 : 0,
    };

    if (this.pendingPartialAnswer) {
      disclosure.afterCharacters = this.pendingPartialAnswer.length;
    }

    this.pendingCaseInformation.push(disclosure);
    this.persistPendingExchange();
  }

  persistPendingExchange(): void {
    this.setState({ ...this.state, pendingExchange: this.pendingExchangeState() });
  }

  pendingExchangeState(): PediatricInterviewerState["pendingExchange"] {
    if (!this.pendingQuestion && !this.activeQuestion) {
      return undefined;
    }

    const pending: NonNullable<PediatricInterviewerState["pendingExchange"]> = {
      question: normalizeTranscript(this.pendingQuestion),
      answer: normalizeTranscript(this.pendingAnswer),
      followUps: this.pendingFollowUps.slice(0, MAX_FOLLOW_UPS_PER_EXCHANGE).map((followUp) => ({
        question: normalizeTranscript(followUp.question),
        answer: normalizeTranscript(followUp.answer),
      })),
      activeQuestion: normalizeTranscript(this.activeQuestion),
    };

    if (this.pendingCaseInformation.length > 0) {
      pending.caseInformation = this.pendingCaseInformation.map((item) => ({ ...item }));
    }

    if (this.pendingPartialAnswer) {
      pending.partialAnswer = this.pendingPartialAnswer;
    }

    return pending;
  }

  /**
   * Grades whatever the candidate answered when the interview stops for a
   * reason outside their control: Gemini dropping the Live session, or the
   * session time limit. Losing an unfinished exam entirely is the worst
   * outcome available, so anything with at least one answer still reaches the
   * review screen.
   */
  async salvageInterview(connection: InterviewConnection, reason: string): Promise<void> {
    this.log("warn", "interview_salvaged", {
      reason: reason.slice(0, 60),
      savedAnswerCount: this.answerCount + (this.pendingSavedExchange ? 1 : 0),
    });
    this.updateInterview(connection, { phase: "evaluating" });
    this.sendStatus(connection, "evaluating");
    await this.finishInterview(connection);
  }

  async finishInterview(connection: InterviewConnection): Promise<void> {
    if (this.state.phase === "complete" && this.state.evaluation && this.state.reportId) {
      this.notifyCompletedReport(connection);

      return;
    }

    if (this.finalizationPromise) {
      await this.finalizationPromise;

      if (this.state.phase === "complete") {
        this.notifyCompletedReport(connection);
      }

      return;
    }

    const reportId = this.state.reportId || crypto.randomUUID();

    if (!this.state.reportId) {
      this.setState({ ...this.state, reportId });
    }

    const interviewGeneration = this.ensureInterviewGeneration() ?? crypto.randomUUID();

    if (this.currentInterviewGeneration() !== interviewGeneration) {
      this.setState({ ...this.state, interviewGeneration });
    }

    const snapshot = this.buildFinalizationSnapshot(reportId, interviewGeneration);
    this.log("info", "interview_finalization_started", {
      reportId,
      savedAnswerCount: snapshot.exchanges.length,
    });
    const finalization = this.finalizeInterview(connection, snapshot);
    this.finalizationPromise = finalization;

    try {
      await finalization;
    } finally {
      if (this.finalizationPromise === finalization) {
        this.finalizationPromise = undefined;
      }
    }
  }

  buildFinalizationSnapshot(
    reportId: string,
    interviewGeneration: string,
  ): InterviewFinalizationSnapshot {
    const topicIds = this.selectedTopicIds;
    const exchanges = cloneInterviewExchanges(this.state.exchanges);
    const pending = this.pendingSavedExchange;

    if (
      pending &&
      exchanges.length < this.plannedQuestionCount &&
      !exchanges.some((exchange) => this.sameExchange(exchange, pending))
    ) {
      exchanges.push(pending);
    }

    return {
      apiKey: this.env.ZEROROUTER_API_KEY,
      reportId,
      sessionId: this.name,
      interviewGeneration,
      topicIds,
      topic: buildInterviewTopic(topicIds),
      questionCount: this.plannedQuestionCount,
      difficulty: this.interviewDifficulty,
      exchanges,
      // The presented case is public interview content, so the saved review
      // can quote the exact vignette the answers were graded against.
      casePresentation:
        normalizeTranscript(this.openingCaseText || (this.state.casePresentation ?? "")) ||
        undefined,
    };
  }

  notifyCompletedReport(connection: InterviewConnection): void {
    const evaluation = this.state.evaluation;
    const reportId = this.state.reportId;

    if (!evaluation || !reportId) {
      return;
    }

    if (this.name.startsWith("esp32")) {
      // A completion is delivered once to the exact socket that started this
      // generation. Never replay scores on reconnect, recovery or resync.
      if (connection === this.scoreRecipient && connection === this.device) {
        this.scoreRecipient = undefined;
        this.sendJSON(connection, {
          type: "interview_report",
          reportId,
          outcome: evaluation.outcome,
          domain: buildInterviewTopic(this.selectedTopicIds).label,
          scoreSummary: evaluation.scoreSummary.map(({ skill, skillset, score }) => ({
            skill,
            skillset,
            score,
          })),
        });
      }

      this.sendStatus(connection, "complete");

      return;
    }

    const message: ReportReadyMessage = {
      type: "interview_report",
      reportId,
      outcome: evaluation.outcome,
      reviewPath: `/interviewer/reports/${reportId}.md`,
    };

    if (this.state.cheatsheetAvailable) {
      message.cheatsheetPath = `/interviewer/reports/${reportId}-cheatsheet.md`;
    }

    this.sendJSON(connection, message);
    this.sendStatus(connection, "complete");
  }

  async finalizeInterview(
    connection: InterviewConnection,
    snapshot: InterviewFinalizationSnapshot,
  ): Promise<void> {
    try {
      const retry: InterviewRetry = (operation, options) => this.retry(operation, options);

      const { evaluation, report } = await this.services.finalizeInterviewReport(
        snapshot,
        this.env.INTERVIEW_REPORTS,
        retry,
      );

      if (this.currentInterviewGeneration() !== snapshot.interviewGeneration) {
        return;
      }

      const reportConnection = this.device ?? connection;
      this.updateInterview(reportConnection, {
        phase: "complete",
        reportId: snapshot.reportId,
        pendingExchange: undefined,
        exchanges: cloneInterviewExchanges(snapshot.exchanges),
        evaluation,
        cheatsheetAvailable: false,
      });
      this.log("info", "interview_completed", {
        reportId: snapshot.reportId,
        outcome: evaluation.outcome,
        savedAnswerCount: snapshot.exchanges.length,
      });
      this.notifyCompletedReport(reportConnection);
      this.closeLiveSession("interview complete", connection);
      this.runProtected(
        () => this.addCheatsheet(snapshot, report, retry),
        "cheatsheet_generation_failed",
      );
    } catch (error) {
      if (this.currentInterviewGeneration() !== snapshot.interviewGeneration) {
        return;
      }

      // A failed provider/R2 call must leave the DO in a recoverable state and
      // release the Live heartbeat/socket before the client tries recovery.
      this.log("error", "interview_finalization_failed", {
        reportId: snapshot.reportId,
        error: String(error).slice(0, 240),
      });
      this.closeGeminiSession("interview finalization failed", true, snapshot.interviewGeneration);
      const reportConnection = this.device ?? connection;
      this.updateInterview(reportConnection, {
        phase: "evaluation_failed",
        reportId: snapshot.reportId,
      });
      this.sendJSON(reportConnection, {
        type: "error",
        message: "The review could not be saved yet. Retry report recovery in a moment.",
      });
    }
  }

  /**
   * Prepares the study aid after the result is delivered. It is not part of
   * `finalizationPromise`, so it can neither fail the review nor block the next
   * interview, and it only marks the report it was built for.
   */
  async addCheatsheet(
    snapshot: InterviewFinalizationSnapshot,
    report: StoredInterviewReport,
    retry: InterviewRetry,
  ): Promise<void> {
    await this.services.addInterviewCheatsheet(
      snapshot.apiKey,
      snapshot.topic,
      report,
      this.env.INTERVIEW_REPORTS,
      retry,
    );

    if (
      this.state.phase === "complete" &&
      this.state.reportId === snapshot.reportId &&
      this.currentInterviewGeneration() === snapshot.interviewGeneration
    ) {
      this.setState({ ...this.state, cheatsheetAvailable: true });
    }
  }

  sameExchange(left: InterviewExchange, right: InterviewExchange): boolean {
    if (
      normalizeTranscript(left.question) !== normalizeTranscript(right.question) ||
      normalizeTranscript(left.answer) !== normalizeTranscript(right.answer)
    ) {
      return false;
    }

    const leftFollowUps = left.followUps ?? [];
    const rightFollowUps = right.followUps ?? [];

    return (
      leftFollowUps.length === rightFollowUps.length &&
      leftFollowUps.every(
        (followUp, index) =>
          normalizeTranscript(followUp.question) ===
            normalizeTranscript(rightFollowUps[index]?.question ?? "") &&
          normalizeTranscript(followUp.answer) ===
            normalizeTranscript(rightFollowUps[index]?.answer ?? ""),
      )
    );
  }

  sendInterviewState(connection: InterviewConnection): void {
    const topic = buildInterviewTopic(this.selectedTopicIds);

    const message: InterviewStateMessage = {
      type: "interview_state",
      phase: this.state.phase,
      questionNumber: this.state.phase === "idle" ? 0 : this.questionNumber,
      answerCount: this.answerCount,
      totalQuestions: this.plannedQuestionCount,
      difficulty: this.interviewDifficulty,
      domain: topic.label,
      question: this.state.currentQuestion,
    };

    if (this.state.reportId && !this.name.startsWith("esp32")) {
      message.reportId = this.state.reportId;
    }

    this.sendJSON(connection, message);
  }
}

export const pediatricInterviewerModels = {
  openingCase: OPENING_CASE_MODEL,
  conversation: GEMINI_LIVE_MODEL,
  transcription: GEMINI_LIVE_MODEL,
  speech: GEMINI_LIVE_MODEL,
  cloudflareOpeningSpeech: CLOUDFLARE_TTS_MODEL,
  openingSpeechFallback: OPENING_TTS_MODEL,
  evaluation: EVALUATION_MODEL,
} as const;
