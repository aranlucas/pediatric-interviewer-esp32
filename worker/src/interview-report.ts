import { reportObjectKeys } from "./report-artifacts";
import { z } from "zod";

import {
  DEFAULT_INTERVIEW_DIFFICULTY,
  DEFAULT_INTERVIEW_QUESTION_COUNT,
  MAX_INTERVIEW_QUESTION_COUNT,
  normalizeQuestionCount,
  type InterviewDifficulty,
} from "./interview-config";
import {
  type CognitiveLevel,
  type InterviewTopic,
  type PediatricTopicId,
} from "./interview-content";
import { workerLog } from "./log";

/** Legacy/device default. Individual web sessions can override this value. */
export const INTERVIEW_QUESTION_COUNT = DEFAULT_INTERVIEW_QUESTION_COUNT;

export const EVALUATION_MODEL = "gemini-3.5-flash-lite" as const;

// A provider request must never keep a Durable Object pinned indefinitely.
// The structured responses are deliberately small; rejecting an unexpectedly
// large body also prevents a malformed upstream response from exhausting the
// isolate before Zod gets a chance to validate it.
const GEMINI_HTTP_TIMEOUT_MS = 45_000;

const GEMINI_RESPONSE_MAX_BYTES = 1_000_000;

const GEMINI_ERROR_MAX_BYTES = 4_096;

export class GeminiProviderError extends Error {
  constructor(
    operation: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(`Gemini ${operation} failed with HTTP ${status}.`);
    this.name = "GeminiProviderError";
  }
}

// Rejection values originate in platform/provider promises and may be any thrown value.
export function shouldRetryGeminiError(error: unknown): boolean {
  return !(error instanceof GeminiProviderError) || error.retryable;
}

export const PRACTICE_SCORE_RUBRIC = {
  3: "Full command of the assessed knowledge and skill, with clinical reasoning, communication, and professionalism supporting safe and effective practice.",
  2: "Less than full command of the assessed task; the response is partly sound but has clinically meaningful omissions, weak reasoning, or incomplete communication.",
  1: "The response does not demonstrate accurate command of the assessed task or does not support safe and effective practice.",
} as const;

const skillSchema = z.enum(["remember", "understand_apply", "analyze_evaluate"]);

const outcomeSchema = z.enum(["pass", "borderline", "not_yet"]);

/**
 * Probes allowed on one skillset before the runtime forces the exchange to
 * advance. The examiner prompt asks for the same limit, but a live run showed
 * the model probing straight past it, and an exchange that never advances
 * never reaches six answers or a report at all.
 */
export const MAX_FOLLOW_UPS_PER_EXCHANGE = 4;

/** One examiner probe and the candidate's reply to it. */
export const interviewFollowUpSchema = z.object({
  question: z.string().min(1).max(4_000),
  answer: z.string().min(1).max(4_000),
});

/** Disclosures kept per exchange. Further ones are still spoken, just not saved. */
export const MAX_CASE_INFORMATION_PER_EXCHANGE = 10;

/**
 * A finding the examiner disclosed on request. `afterReplies` is how many
 * replies the candidate had already given in this exchange, so a reader can tell
 * which answers were given with and without it.
 */
export const caseInformationSchema = z.object({
  request: z.string().min(1).max(1_200),
  response: z.string().min(1).max(1_200),
  afterReplies: z
    .number()
    .int()
    .min(0)
    .max(MAX_FOLLOW_UPS_PER_EXCHANGE + 1),
  /** How much of the next reply had been given, when it was still unfinished. */
  afterCharacters: z.number().int().min(1).optional(),
});

export const interviewExchangeSchema = z.object({
  // The examiner's whole turn. A question often opens with a new finding that
  // the answer depends on, so storing only its last sentence loses the case.
  question: z.string().min(1).max(4_000),
  answer: z.string().min(1).max(4_000),
  followUps: z.array(interviewFollowUpSchema).max(MAX_FOLLOW_UPS_PER_EXCHANGE).optional(),
  caseInformation: z.array(caseInformationSchema).max(MAX_CASE_INFORMATION_PER_EXCHANGE).optional(),
});

export const evaluatedExchangeSchema = interviewExchangeSchema.extend({
  feedback: z.string().min(1).max(2_000),
  idealResponse: z.string().min(1).max(4_000),
  skillset: z.string().min(1),
  skill: skillSchema,
  score: z.number().int().min(1).max(3),
});

export const interviewEvaluationSchema = z.object({
  outcome: outcomeSchema,
  examinerSummary: z.string().min(1).max(4_000),
  scoreSummary: z
    .array(
      z.object({
        skillset: z.string().min(1),
        skill: skillSchema,
        score: z.number().int().min(1).max(3),
        rationale: z.string().min(1).max(1_000),
      }),
    )
    .min(1)
    .max(MAX_INTERVIEW_QUESTION_COUNT),
  // A full exam uses its configured target, but an interview ended early is still worth
  // grading on what the candidate actually answered.
  exchanges: z.array(evaluatedExchangeSchema).min(1).max(MAX_INTERVIEW_QUESTION_COUNT),
});

/**
 * The post-exam study aid. It is deliberately about *how to answer*, not about
 * this vignette's clinical content: the student sits a different case next
 * time, so only transferable structure is worth writing down.
 */
export const interviewCheatsheetSchema = z.object({
  headline: z.string().min(1).max(400),
  answerSpine: z
    .array(
      z.object({
        move: z.string().min(1).max(80),
        whatToSay: z.string().min(1).max(600),
      }),
    )
    .min(3)
    .max(6),
  questionPatterns: z
    .array(
      z.object({
        questionType: z.string().min(1).max(160),
        howToOpen: z.string().min(1).max(400),
        mustCover: z.array(z.string().min(1).max(200)).min(2).max(6),
        commonPitfall: z.string().min(1).max(400),
      }),
    )
    .min(1)
    .max(MAX_INTERVIEW_QUESTION_COUNT),
  phrasesToBorrow: z
    .array(
      z.object({
        dimension: z.string().min(1).max(80),
        phrase: z.string().min(1).max(300),
      }),
    )
    .min(2)
    .max(8),
  drills: z.array(z.string().min(1).max(400)).min(2).max(5),
});

export type InterviewExchange = z.infer<typeof interviewExchangeSchema>;

export type InterviewFollowUp = z.infer<typeof interviewFollowUpSchema>;

export type CaseInformation = z.infer<typeof caseInformationSchema>;

export type InterviewEvaluation = z.infer<typeof interviewEvaluationSchema>;

export type InterviewCheatsheet = z.infer<typeof interviewCheatsheetSchema>;

export type StoredInterviewReport = {
  schemaVersion: 3;
  reportId: string;
  sessionId: string;
  generatedAt: string;
  evaluatorModel: typeof EVALUATION_MODEL;
  configuration: {
    topicIds: PediatricTopicId[];
    questionCount: number;
    difficulty: InterviewDifficulty;
  };
  /** The exact opening vignette the candidate answered against. */
  casePresentation?: string;
  topic: {
    id: string;
    label: string;
    blueprintWeight: number;
    blueprintSource: string;
    studyMaterial: string;
    objectives: string;
    competencies: Array<{
      skillset: string;
      cognitiveLevel: CognitiveLevel;
    }>;
  };
  evaluation: InterviewEvaluation;
  /** Absent when the study-aid generation failed; the report still stands. */
  cheatsheet?: InterviewCheatsheet;
};

// Gemini's schema subset omits string lengths; local Zod validation still
// enforces them.
function geminiResponseSchema(schema: z.ZodType) {
  const result = z.toJSONSchema(schema, {
    override: ({ jsonSchema }) => {
      delete jsonSchema.minLength;
      delete jsonSchema.maxLength;
    },
  });

  delete result.$schema;

  return result;
}

function exchangeIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `q${index + 1}`);
}

/**
 * What the evaluator returns. It names each exchange by ID instead of repeating
 * the transcript, and scores each one once: the score summary is derived from
 * the same rows, so the two can never disagree. The outcome comes last so it is
 * written after the scores it depends on.
 */
export function providerEvaluationSchemaFor(exchangeCount: number) {
  const { score, skill, skillset, feedback, idealResponse } = evaluatedExchangeSchema.shape;

  return z.object({
    exchanges: z
      .array(
        z.object({
          id: z.enum(exchangeIds(exchangeCount)),
          skillset,
          skill,
          feedback,
          idealResponse,
          rationale: interviewEvaluationSchema.shape.scoreSummary.element.shape.rationale,
          score,
        }),
      )
      .length(exchangeCount),
    examinerSummary: interviewEvaluationSchema.shape.examinerSummary,
    outcome: outcomeSchema,
  });
}

type ProviderEvaluation = z.infer<ReturnType<typeof providerEvaluationSchemaFor>>;

function clean(value: string, maximum: number): string {
  return value.replaceAll(/\s+/g, " ").trim().slice(0, maximum);
}

async function readBoundedResponse(response: Response, maximumBytes: number): Promise<string> {
  const declaredLength = Number(response.headers.get("Content-Length"));

  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw new Error(`Gemini response exceeded ${maximumBytes} bytes.`);
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";

  try {
    while (true) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- stream reads must retain ordering and enforce the byte limit before reading again
      const result = await reader.read();

      if (result.done) {
        break;
      }

      const value: unknown = result.value;

      if (!(value instanceof Uint8Array)) {
        throw new TypeError("Response stream returned a non-binary chunk.");
      }

      received += value.byteLength;

      if (received > maximumBytes) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- cancel the oversized stream before rejecting and releasing its reader
        await reader.cancel("response too large").catch(() => undefined);
        throw new Error(`Gemini response exceeded ${maximumBytes} bytes.`);
      }

      text += decoder.decode(value, { stream: true });
    }

    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

type GenerateContentBody = {
  systemInstruction: { parts: Array<{ text: string }> };
  contents: Array<{ role: string; parts: Array<{ text: string }> }>;
  generationConfig: {
    maxOutputTokens: number;
    responseMimeType: string;
    responseJsonSchema: ReturnType<typeof geminiResponseSchema>;
  };
};

async function geminiGenerateContent(apiKey: string, body: GenerateContentBody, operation: string) {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${EVALUATION_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GEMINI_HTTP_TIMEOUT_MS),
    },
  );

  if (!response.ok) {
    const bodyText = await readBoundedResponse(response, GEMINI_ERROR_MAX_BYTES).catch(
      () => "upstream error body unavailable",
    );

    workerLog("error", "gemini_http_error", {
      operation,
      status: response.status,
      detail: bodyText.slice(0, 300),
    });
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw new GeminiProviderError(operation, response.status, retryable);
  }

  const payloadText = await readBoundedResponse(response, GEMINI_RESPONSE_MAX_BYTES);

  if (!payloadText) {
    throw new Error(`Gemini ${operation} returned an empty response.`);
  }

  return z
    .object({
      candidates: z
        .array(
          z.object({
            content: z
              .object({ parts: z.array(z.object({ text: z.string().optional() })).optional() })
              .optional(),
          }),
        )
        .optional(),
    })
    .parse(JSON.parse(payloadText));
}

type TranscriptTurn = {
  speaker: "examiner" | "candidate";
  kind: "question" | "answer" | "probe" | "information_request" | "case_information";
  text: string;
};

/** One exchange in the order it was spoken. */
export function exchangeTurns(exchange: InterviewExchange): TranscriptTurn[] {
  const { question, answer, followUps = [], caseInformation = [] } = exchange;

  // A finding can arrive partway through a reply. What was said before it must
  // stay before it, or the candidate is judged on a finding they did not have.
  const replyTurns = (index: number, reply: string): TranscriptTurn[] => {
    const turns: TranscriptTurn[] = [];
    let spoken = 0;

    const speakUntil = (end: number): void => {
      const text = reply.slice(spoken, end).trim();
      spoken = Math.max(spoken, end);

      if (text) {
        turns.push({ speaker: "candidate", kind: "answer", text });
      }
    };

    for (const { request, response, afterReplies, afterCharacters = 0 } of caseInformation) {
      if (afterReplies === index) {
        speakUntil(afterCharacters);
        turns.push(
          { speaker: "candidate", kind: "information_request", text: request },
          { speaker: "examiner", kind: "case_information", text: response },
        );
      }
    }

    speakUntil(reply.length);

    return turns;
  };

  return [
    { speaker: "examiner", kind: "question", text: question },
    ...replyTurns(0, answer),
    ...followUps.flatMap((followUp, index): TranscriptTurn[] => [
      { speaker: "examiner", kind: "probe", text: followUp.question },
      ...replyTurns(index + 1, followUp.answer),
    ]),
    ...replyTurns(followUps.length + 1, ""),
  ];
}

function transcriptForEvaluation(exchanges: InterviewExchange[]): InterviewExchange[] {
  return exchanges.map(({ question, answer, followUps, caseInformation }) => {
    const probes = (followUps ?? [])
      .slice(0, MAX_FOLLOW_UPS_PER_EXCHANGE)
      .map((followUp) => ({
        question: clean(followUp.question, 4_000),
        answer: clean(followUp.answer, 4_000),
      }))
      .filter((followUp) => followUp.question && followUp.answer);

    const exchange: InterviewExchange = {
      question: clean(question, 4_000),
      answer: clean(answer, 4_000),
    };

    if (probes.length > 0) {
      exchange.followUps = probes;
    }

    if (caseInformation?.length) {
      exchange.caseInformation = caseInformation.slice(0, MAX_CASE_INFORMATION_PER_EXCHANGE);
    }

    return exchange;
  });
}

/** Rebuilds the evaluation in transcript order from rows matched by ID. */
function evaluationFromProvider(
  provider: ProviderEvaluation,
  transcript: InterviewExchange[],
): InterviewEvaluation {
  const rows = new Map(provider.exchanges.map((row) => [row.id, row]));

  if (rows.size !== transcript.length) {
    throw new Error(
      `Gemini evaluation graded ${rows.size} distinct exchanges; expected ${transcript.length}.`,
    );
  }

  const graded = exchangeIds(transcript.length).map((id, index) => {
    const row = rows.get(id);

    if (!row) {
      throw new Error(`Gemini evaluation did not grade exchange ${id}.`);
    }

    return { row, exchange: transcript[index] };
  });

  const failedAnExchange = graded.some(({ row }) => row.score === 1);

  return {
    // The rubric allows a pass only without a score of 1. The summary is told
    // not to name the outcome, so this correction cannot contradict it.
    outcome:
      provider.outcome === "pass" && failedAnExchange ? ("borderline" as const) : provider.outcome,
    examinerSummary: provider.examinerSummary,
    scoreSummary: graded.map(({ row: { skillset, skill, score, rationale } }) => ({
      skillset,
      skill,
      score,
      rationale,
    })),
    exchanges: graded.map(({ row, exchange }) => ({
      ...exchange,
      feedback: row.feedback,
      idealResponse: row.idealResponse,
      skillset: row.skillset,
      skill: row.skill,
      score: row.score,
    })),
  };
}

export async function evaluateInterview(
  apiKey: string,
  topic: InterviewTopic,
  exchanges: InterviewExchange[],
  plannedQuestionCount = DEFAULT_INTERVIEW_QUESTION_COUNT,
  difficulty: InterviewDifficulty = DEFAULT_INTERVIEW_DIFFICULTY,
  casePresentation = "",
): Promise<InterviewEvaluation> {
  const transcript = transcriptForEvaluation(exchanges);
  const questionCount = normalizeQuestionCount(plannedQuestionCount);

  if (transcript.length < 1 || transcript.length > questionCount) {
    throw new Error(
      `Cannot evaluate ${transcript.length} exchanges; expected 1 to ${questionCount}.`,
    );
  }

  if (!apiKey.trim()) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }

  const resultSchema = providerEvaluationSchemaFor(transcript.length);

  const payload = await geminiGenerateContent(
    apiKey,
    {
      systemInstruction: {
        parts: [
          {
            text:
              `You are a pediatric dentistry oral-board practice evaluator. Evaluate only the ${transcript.length} supplied exchange${transcript.length === 1 ? "" : "s"}, competency plan, cognitive levels, and study map. This is educational feedback, not patient-specific medical advice. ` +
              (transcript.length < questionCount
                ? `This interview ended after ${transcript.length} of ${questionCount} planned questions. Grade only what was answered and never invent or pad missing exchanges. Say in examinerSummary that the exam ended early and which competencies went untested, and do not lower any score for the questions that were never asked. `
                : "") +
              `The configured difficulty was ${difficulty}; calibrate the expected complexity and specificity to that level while applying the same safety standard. ` +
              `Apply these ABPD-aligned practice anchors independently to every response: Score 3 means ${PRACTICE_SCORE_RUBRIC[3]} Score 2 means ${PRACTICE_SCORE_RUBRIC[2]} Score 1 means ${PRACTICE_SCORE_RUBRIC[1]} ` +
              "casePresentation is the opening case the candidate heard. Judge every answer against that patient and against the findings disclosed so far in the transcript, including any new finding inside an examiner question. Treat an answer that ignores or contradicts a stated allergy, condition, medication, or finding as a clinical error, and never fault an answer for using a fact the case supplied. Do not hold a candidate responsible for a finding that was disclosed only after their answer. If casePresentation is empty, do not assume case facts. " +
              "Judge the whole demonstrated response: factual knowledge, application or analysis at the requested cognitive level, clinical reasoning and prioritization, communication with patients or guardians, professionalism, and whether the plan supports safe and effective care. Do not award a 3 for merely naming many facts without applying them to the generated vignette. A clinically unsafe decision or failure to recognize a material safety issue cannot receive a 3. " +
              "Each exchange is a list of turns in the order they were spoken. A probe is an examiner follow-up, and the next answer replies to it. An information_request is the candidate asking for a finding, and case_information is the examiner supplying it. Asking for a relevant finding is part of the demonstrated skill, and never a probe. Grade the exchange as a whole, including everything said after probes; content the candidate produced only after a probe is still demonstrated knowledge and must be credited. But prompted content does not show the same command as content offered unprompted. An exchange that needed a probe before the candidate committed to a position, or before a clinically essential element such as safety, consent, or follow-up appeared at all, is normally a 2 rather than a 3 even when the final content is sound. An exchange that stayed vague through every probe is at most a 2, and a 1 when what was missing was material to safe care. Answers that were complete before any probe are judged on their content alone and are not penalized for having been probed. " +
              "Return one result for every supplied exchange, using its id exactly once, and do not repeat the transcript. Write feedback as concise contrastive coaching: state what the candidate did well and what clinically material content was missing for a score of 3. When probing was needed, name which elements only appeared after a probe, because volunteering them unprompted is the skill being trained. " +
              "Write idealResponse as a complete natural first-person answer an excellent candidate could say aloud. Use connected clinical reasoning, not bullets, headings, fragments, citations, source names, or an answer-key format. " +
              "Write rationale as one sentence of at most 25 words that justifies the score. " +
              "Assign each exchange to the best-matching supplied competency. Scores are integers from 1 to 3. Use exactly remember, understand_apply, or analyze_evaluate for skill. " +
              "The final outcome is only a practice summary, not an official ABPD outcome: use pass when the responses consistently support safe and effective practice with no score of 1; borderline when performance is incomplete but no critical unsafe pattern dominates; and not_yet when one or more material safety failures or repeated inaccurate responses require remediation. Do not name the outcome in examinerSummary. Do not claim this predicts ABPD certification performance or reproduce ABPD scaled scoring.",
          },
        ],
      },
      contents: [
        {
          role: "user",
          parts: [
            {
              text: JSON.stringify({
                topic: {
                  label: topic.label,
                  studyMaterial: topic.studyMaterial,
                  objectives: topic.objectives,
                  blueprintWeight: topic.blueprintWeight,
                  competencies: topic.competencies,
                },
                configuration: { questionCount, difficulty },
                casePresentation: clean(casePresentation, 4_000),
                exchanges: transcript.map((exchange, index) => ({
                  id: `q${index + 1}`,
                  turns: exchangeTurns(exchange),
                })),
              }),
            },
          ],
        },
      ],
      generationConfig: {
        maxOutputTokens: 8_192,
        responseMimeType: "application/json",
        responseJsonSchema: geminiResponseSchema(resultSchema),
      },
    },
    "evaluation",
  );

  const text = payload.candidates?.[0]?.content?.parts
    ?.map((part) => part.text ?? "")
    .join("")
    .trim();

  if (!text) {
    throw new Error("Gemini evaluation returned no structured result.");
  }

  return evaluationFromProvider(resultSchema.parse(JSON.parse(text)), transcript);
}

export const interviewCheatsheetJsonSchema = geminiResponseSchema(interviewCheatsheetSchema);

/**
 * Builds the post-exam cheat sheet from the finished evaluation. This is a
 * second model call rather than extra fields on the evaluation response: the
 * evaluation already fills much of its output budget with six sets of feedback
 * and model answers, and a truncated combined response would cost the student
 * the whole report instead of just the study aid.
 */
export async function buildInterviewCheatsheet(
  apiKey: string,
  topic: InterviewTopic,
  evaluation: InterviewEvaluation,
): Promise<InterviewCheatsheet> {
  if (!apiKey.trim()) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }

  const probedExchanges = evaluation.exchanges.filter(
    (exchange) => (exchange.followUps?.length ?? 0) > 0,
  );

  const performance = {
    topic: { label: topic.label, objectives: topic.objectives, studyMaterial: topic.studyMaterial },
    outcome: evaluation.outcome,
    examinerSummary: evaluation.examinerSummary,
    probedExchangeCount: probedExchanges.length,
    exchanges: evaluation.exchanges.map((exchange) => ({
      question: exchange.question,
      skillset: exchange.skillset,
      skill: exchange.skill,
      score: exchange.score,
      feedback: exchange.feedback,
      probesAsked: exchange.followUps?.length ?? 0,
      probeQuestions: (exchange.followUps ?? []).map((followUp) => followUp.question),
    })),
  };

  const payload = await geminiGenerateContent(
    apiKey,
    {
      systemInstruction: {
        parts: [
          {
            text:
              "You write a one-page cheat sheet a pediatric dentistry resident reads after a practice oral-board exam and takes into the next one. This is educational study material, not patient-specific medical advice. " +
              "Write about how to construct a spoken answer, not about this vignette's clinical facts. The student will face a different case next time, so only transferable structure, sequencing, and language are worth writing down. Never restate the case, its diagnosis, or its management plan as something to memorize. " +
              "Ground everything in the supplied performance: the scores, the feedback, and the probes. probesAsked is how many follow-ups the examiner asked, and probeQuestions are what they were. A probe is not proof of a gap, because examiners also test strong answers. Where the feedback says content appeared only after a probe, treat that as a structure and habit problem the cheat sheet must target directly. " +
              "headline is one sentence naming the single highest-value habit this student should change, stated plainly and without praise padding. " +
              "answerSpine is the reusable order of moves for answering any oral-board question aloud: commit to a position, justify it from the findings, state the plan with specifics, address safety, address the caregiver conversation, close with follow-up and what would change the plan. Adapt the wording and emphasis to what this student actually dropped. Each whatToSay is practical instruction, not an example answer about this case. " +
              "questionPatterns covers the kinds of questions this student was asked, generalized into recognizable types such as an opening assessment question, a differential question, a management-choice question, or a safety question. howToOpen is the first sentence shape that commits to an answer. mustCover lists the elements an examiner is listening for in that question type. commonPitfall is what this student actually did, stated without blame. " +
              "phrasesToBorrow gives short, natural sentence stems the student can say aloud to cover a dimension they dropped, such as committing to a position, justifying from findings, raising safety unprompted, or opening the consent conversation. Keep each under twenty words and make it usable in any case. " +
              "drills are two to five concrete rehearsal actions, each doable in under fifteen minutes. " +
              "Use plain second person. No markdown, headings, bullet characters, citations, or source names inside any field.",
          },
        ],
      },
      contents: [{ role: "user", parts: [{ text: JSON.stringify(performance) }] }],
      generationConfig: {
        maxOutputTokens: 4_096,
        responseMimeType: "application/json",
        responseJsonSchema: interviewCheatsheetJsonSchema,
      },
    },
    "cheat sheet",
  );

  const text = payload.candidates?.[0]?.content?.parts
    ?.map((part) => part.text ?? "")
    .join("")
    .trim();

  if (!text) {
    throw new Error("Gemini cheat sheet returned no structured result.");
  }

  return interviewCheatsheetSchema.parse(JSON.parse(text));
}

function outcomeLabel(outcome: InterviewEvaluation["outcome"]): string {
  if (outcome === "pass") {
    return "On track to pass";
  }

  if (outcome === "borderline") {
    return "Borderline";
  }

  return "Not yet passing";
}

function skillLabel(skill: InterviewEvaluation["scoreSummary"][number]["skill"]): string {
  if (skill === "understand_apply") {
    return "Understand / Apply";
  }

  if (skill === "analyze_evaluate") {
    return "Analyze / Evaluate";
  }

  return "Remember";
}

function markdownText(value: string): string {
  return value.replaceAll("|", String.raw`\|`).trim();
}

const TURN_HEADINGS = {
  question: "Examiner",
  answer: "Your answer",
  probe: "Examiner follow-up",
  information_request: "You asked",
  case_information: "Examiner",
} as const satisfies Record<TranscriptTurn["kind"], string>;

export function buildInterviewMarkdown(report: StoredInterviewReport): string {
  const lines = [
    "# Pediatric Oral Boards Practice Report",
    "",
    `Generated ${report.generatedAt}`,
    `Report ID: ${report.reportId}`,
    "",
    "## Practice outcome",
    "",
    `**${outcomeLabel(report.evaluation.outcome)}**`,
    "",
    "> Study estimate only. This does not predict certification performance or replace current clinical guidance.",
    "",
    "## Study domain",
    "",
    report.topic.label,
    "",
    `Study map: ${report.topic.studyMaterial}`,
    `Blueprint weight: ${report.topic.blueprintWeight}%`,
    `Scoring reference: ${report.topic.blueprintSource}`,
    `Questions: ${report.configuration.questionCount}`,
    `Difficulty: ${report.configuration.difficulty}`,
    "",
    // Schema v3 keeps the exact spoken vignette with the review, so the
    // candidate can reread the findings their answers were graded against.
    ...(report.casePresentation
      ? ["## Original case presentation", "", report.casePresentation, ""]
      : []),
    "## Practice scoring anchors",
    "",
    `- **3:** ${PRACTICE_SCORE_RUBRIC[3]}`,
    `- **2:** ${PRACTICE_SCORE_RUBRIC[2]}`,
    `- **1:** ${PRACTICE_SCORE_RUBRIC[1]}`,
    "",
    "These are ABPD-aligned practice anchors. The official examination uses calibrated examiner ratings and scaled scoring; this report is not an official result.",
    "",
    "## Skillset scores",
    "",
    "| Skillset | Skill | Score | Rationale |",
    "| --- | --- | ---: | --- |",
    ...report.evaluation.scoreSummary.map(
      (row) =>
        `| ${markdownText(row.skillset)} | ${skillLabel(row.skill)} | ${row.score}/3 | ${markdownText(row.rationale)} |`,
    ),
    "",
    "## Examiner summary",
    "",
    report.evaluation.examinerSummary,
    "",
    "## Question review",
    "",
  ];

  for (const [index, exchange] of report.evaluation.exchanges.entries()) {
    lines.push(`### Question ${index + 1}`, "");

    for (const turn of exchangeTurns(exchange)) {
      lines.push(`**${TURN_HEADINGS[turn.kind]}**`, "", turn.text, "");
    }

    const probeCount = exchange.followUps?.length ?? 0;

    if (probeCount > 0) {
      lines.push(
        `_Graded on the whole exchange, including ${probeCount === 1 ? "one examiner follow-up" : `${probeCount} examiner follow-ups`}. Content you offer before being asked shows the strongest command._`,
        "",
      );
    }

    lines.push(
      `**Assessment:** ${exchange.skillset} - ${skillLabel(exchange.skill)} - ${exchange.score}/3`,
      "",
      "**Examiner feedback**",
      "",
      exchange.feedback,
      "",
      "**Model answer**",
      "",
      exchange.idealResponse,
      "",
    );
  }

  if (report.cheatsheet) {
    lines.push("", buildCheatsheetMarkdown(report).trim(), "");
  }

  return `${lines.join("\n").trim()}\n`;
}

/**
 * The cheat sheet as its own document, so the student can carry it into the
 * next practice exam without the transcript and scores attached.
 */
export function buildCheatsheetMarkdown(report: StoredInterviewReport): string {
  const cheatsheet = report.cheatsheet;

  if (!cheatsheet) {
    return "";
  }

  const probedExchanges = report.evaluation.exchanges.filter(
    (exchange) => (exchange.followUps?.length ?? 0) > 0,
  ).length;

  const lines = [
    "## Cheat sheet: how to answer next time",
    "",
    cheatsheet.headline,
    "",
    probedExchanges > 0
      ? `The examiner asked a follow-up on ${probedExchanges} of ${report.evaluation.exchanges.length} questions. Some follow-ups test a strong answer. Where the feedback says content came only after one, practice saying it first.`
      : "The examiner asked no follow-ups. Keep that structure and push on specificity.",
    "",
    "### The answer spine",
    "",
    "Run this order out loud for any question. It is the shape examiners are listening for.",
    "",
    ...cheatsheet.answerSpine.map(
      (step, index) =>
        `${index + 1}. **${markdownText(step.move)}** - ${markdownText(step.whatToSay)}`,
    ),
    "",
    "### Question types and how to open them",
    "",
  ];

  for (const pattern of cheatsheet.questionPatterns) {
    lines.push(
      `#### ${markdownText(pattern.questionType)}`,
      "",
      `**Open with:** ${markdownText(pattern.howToOpen)}`,
      "",
      "**An examiner is listening for:**",
      "",
      ...pattern.mustCover.map((item) => `- ${markdownText(item)}`),
      "",
      `**Watch for:** ${markdownText(pattern.commonPitfall)}`,
      "",
    );
  }

  lines.push(
    "### Phrases to borrow",
    "",
    "| When you need to | Say something like |",
    "| --- | --- |",
    ...cheatsheet.phrasesToBorrow.map(
      (phrase) => `| ${markdownText(phrase.dimension)} | ${markdownText(phrase.phrase)} |`,
    ),
    "",
    "### Before your next attempt",
    "",
    ...cheatsheet.drills.map((drill) => `- ${markdownText(drill)}`),
    "",
    "Study aid only. This does not predict certification performance or replace current clinical guidance.",
  );

  return `${lines.join("\n").trim()}\n`;
}

export interface ReportStore {
  put(
    key: string,
    value: string,
    options: R2PutOptions,
  ): Promise<Pick<R2Object, "key"> | null | void>;
}

type StoredReportKeys = { jsonKey: string; markdownKey: string };

function reportMetadata(report: StoredInterviewReport) {
  return {
    reportId: report.reportId,
    sessionId: report.sessionId,
    topicId: report.topic.id,
    topicIds: report.configuration.topicIds.join(","),
    questionCount: String(report.configuration.questionCount),
    difficulty: report.configuration.difficulty,
    outcome: report.evaluation.outcome,
    schemaVersion: String(report.schemaVersion),
  };
}

export async function storeInterviewCheatsheet(
  bucket: ReportStore,
  report: StoredInterviewReport,
): Promise<void> {
  await bucket.put(reportObjectKeys(report.reportId).cheatsheet, buildCheatsheetMarkdown(report), {
    httpMetadata: { contentType: "text/markdown; charset=utf-8" },
    customMetadata: reportMetadata(report),
  });
}

export async function storeInterviewReport(
  bucket: ReportStore,
  report: StoredInterviewReport,
): Promise<StoredReportKeys> {
  const keys = reportObjectKeys(report.reportId);

  const metadata = reportMetadata(report);

  const puts = [
    bucket.put(keys.json, JSON.stringify(report, null, 2), {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: metadata,
    }),
    bucket.put(keys.markdown, buildInterviewMarkdown(report), {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      customMetadata: metadata,
    }),
  ];

  const writes = await Promise.allSettled(puts);

  const failedWrite = writes.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );

  if (failedWrite) {
    // Leave any successful object in place. A retry uses the same deterministic
    // keys and safely overwrites it; deleting here could remove a complete
    // object written by a concurrent recovery attempt.
    throw failedWrite.reason;
  }

  return {
    jsonKey: keys.json,
    markdownKey: keys.markdown,
  };
}
