import {
  ABPD_OCE_BLUEPRINT_URL,
  type InterviewTopic,
  type PediatricTopicId,
} from "./interview-content";
import {
  EVALUATION_MODEL,
  evaluateInterview,
  buildInterviewCheatsheet,
  shouldRetryProviderError,
  storeInterviewCheatsheet,
  storeInterviewReport,
  type InterviewCheatsheet,
  type InterviewEvaluation,
  type InterviewExchange,
  type StoredInterviewReport,
  type ReportStore,
} from "./interview-report";
import type { InterviewDifficulty } from "./interview-config";
import { workerLog } from "./log";

export type InterviewFinalizationSnapshot = {
  apiKey: string;
  reportId: string;
  sessionId: string;
  interviewGeneration: string;
  topicIds: PediatricTopicId[];
  topic: InterviewTopic;
  questionCount: number;
  difficulty: InterviewDifficulty;
  exchanges: InterviewExchange[];
  /** Absent when no durable opening case was retained for this interview. */
  casePresentation?: string;
};

export type InterviewRetryOptions = {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  shouldRetry?: typeof shouldRetryProviderError;
};

export type InterviewRetry = <T>(
  operation: (attempt: number) => Promise<T>,
  options: InterviewRetryOptions,
) => Promise<T>;

export type FinalizedInterview = {
  evaluation: InterviewEvaluation;
  report: StoredInterviewReport;
};

export function cloneInterviewExchanges(
  exchanges: readonly InterviewExchange[],
): InterviewExchange[] {
  return exchanges.map((exchange) => {
    const copy = { ...exchange };

    if (exchange.followUps) {
      copy.followUps = exchange.followUps.map((followUp) => ({ ...followUp }));
    }

    if (exchange.caseInformation) {
      copy.caseInformation = exchange.caseInformation.map((item) => ({ ...item }));
    }

    return copy;
  });
}

/**
 * Evaluates and stores one immutable interview snapshot. The Durable Object
 * remains responsible for phase transitions, client notifications, and Live
 * transport cleanup; this helper owns only the report-producing side effects.
 */
export async function finalizeInterviewReport(
  snapshot: InterviewFinalizationSnapshot,
  reports: ReportStore,
  retry: InterviewRetry,
): Promise<FinalizedInterview> {
  const evaluation = await retry(
    () =>
      evaluateInterview(
        snapshot.apiKey,
        snapshot.topic,
        snapshot.exchanges,
        snapshot.questionCount,
        snapshot.difficulty,
        snapshot.casePresentation,
      ),
    {
      maxAttempts: 3,
      baseDelayMs: 300,
      maxDelayMs: 3_000,
      shouldRetry: (error) => shouldRetryProviderError(error),
    },
  );

  const report: StoredInterviewReport = {
    schemaVersion: 3,
    reportId: snapshot.reportId,
    sessionId: snapshot.sessionId,
    generatedAt: new Date().toISOString(),
    evaluatorModel: EVALUATION_MODEL,
    configuration: {
      topicIds: snapshot.topicIds,
      questionCount: snapshot.questionCount,
      difficulty: snapshot.difficulty,
    },
    topic: {
      id: snapshot.topic.id,
      label: snapshot.topic.label,
      blueprintWeight: snapshot.topic.blueprintWeight,
      blueprintSource: ABPD_OCE_BLUEPRINT_URL,
      studyMaterial: snapshot.topic.studyMaterial,
      objectives: snapshot.topic.objectives,
      competencies: snapshot.topic.competencies.map((competency) => ({ ...competency })),
    },
    evaluation,
  };

  if (snapshot.casePresentation) {
    report.casePresentation = snapshot.casePresentation;
  }

  await retry(() => storeInterviewReport(reports, report), {
    maxAttempts: 3,
    baseDelayMs: 200,
    maxDelayMs: 2_000,
  });

  return { evaluation, report };
}

/**
 * Adds the optional study aid to a report that is already saved. It runs after
 * the candidate has their result, so a slow or failed cheat sheet costs nothing
 * else. The sheet is available once its own file is saved; embedding a copy in
 * the report is best effort.
 */
export async function addInterviewCheatsheet(
  apiKey: string,
  topic: InterviewTopic,
  report: StoredInterviewReport,
  reports: ReportStore,
  retry: InterviewRetry,
): Promise<InterviewCheatsheet> {
  const cheatsheet = await retry(() => buildInterviewCheatsheet(apiKey, topic, report.evaluation), {
    maxAttempts: 2,
    baseDelayMs: 300,
    maxDelayMs: 2_000,
    shouldRetry: (error) => shouldRetryProviderError(error),
  });

  const complete: StoredInterviewReport = { ...report, cheatsheet };
  const storeOptions = { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 2_000 };
  await retry(() => storeInterviewCheatsheet(reports, complete), storeOptions);

  try {
    await retry(() => storeInterviewReport(reports, complete), storeOptions);
  } catch (error) {
    workerLog("error", "cheatsheet_embedding_failed", {
      reportId: report.reportId,
      error: String(error).slice(0, 200),
    });
  }

  return cheatsheet;
}
