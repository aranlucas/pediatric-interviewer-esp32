import { rematchFor, type Rematch } from "./rematch";
import { z } from "zod";

import { isReportId } from "@/lib/server-auth";

type ReportBody = Pick<R2ObjectBody, "size" | "text">;

type ListedReport = Pick<R2Object, "key" | "uploaded">;

export interface ReportReader {
  get(key: string): Promise<ReportBody | null>;
}

export interface ReportArchive extends ReportReader {
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<{
    objects: ListedReport[];
    truncated: boolean;
    cursor?: string;
  }>;
}

const PUBLIC_REPORT_PREFIX = "pediatric-oral-boards/public-reports/";

const PUBLIC_REPORT_KEY_PATTERN =
  /^pediatric-oral-boards\/public-reports\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(-cheatsheet)?\.(json|md)$/iu;

const MAX_REPORT_BYTES = 1_000_000;

const MAX_MARKDOWN_BYTES = 500_000;

export const MAX_PUBLIC_REPORTS = 200;

const reportJsonSchema = z.record(z.string(), z.json());

export type JsonRecord = z.infer<typeof reportJsonSchema>;

type JsonValue = z.infer<ReturnType<typeof z.json>>;

type ReportArtifacts = {
  reportId: string;
  json?: string;
  markdown?: string;
  cheatsheet?: string;
  lastModified: string;
};

export type CompletedReport = {
  rematch?: Rematch;
  canPractice: boolean;
  reportId: string;
  generatedAt: string;
  outcome: string;
  averageScore: number | null;
  answeredQuestions: number;
  configuredQuestions: number;
  difficulty: string | null;
  topicLabel: string;
  topicId: string | null;
  evaluatorModel: string | null;
  artifacts: {
    json: boolean;
    markdown: boolean;
    cheatsheet: boolean;
  };
};

export type ReportDocumentKind = "report" | "cheatsheet";

function record(value: JsonValue | undefined): JsonRecord | null {
  const parsed = reportJsonSchema.safeParse(value);

  return parsed.success ? parsed.data : null;
}

function cleanString(value: JsonValue | undefined): string | null {
  const parsed = z.string().safeParse(value);

  return parsed.success && parsed.data.trim() ? parsed.data.trim() : null;
}

function finiteNumber(value: JsonValue | undefined): number | null {
  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

function validDate(value: JsonValue | undefined, fallback: string): string {
  const parsed = z.string().safeParse(value);

  if (!parsed.success || !Number.isFinite(Date.parse(parsed.data))) {
    return fallback;
  }

  return new Date(parsed.data).toISOString();
}

type CompleteReportArtifacts = ReportArtifacts & { json: string };

function reportArtifacts(objects: ListedReport[]): CompleteReportArtifacts[] {
  const grouped = new Map<string, ReportArtifacts>();

  for (const object of objects) {
    const match = PUBLIC_REPORT_KEY_PATTERN.exec(object.key);

    if (!match) {
      continue;
    }

    const [, rawReportId, cheatsheetSuffix, extension] = match;
    const reportId = rawReportId.toLowerCase();

    const current = grouped.get(reportId) ?? {
      reportId,
      lastModified: object.uploaded.toISOString(),
    };

    if (cheatsheetSuffix) {
      current.cheatsheet = object.key;
    } else if (extension.toLowerCase() === "json") {
      current.json = object.key;
      current.lastModified = object.uploaded.toISOString();
    } else {
      current.markdown = object.key;
    }

    grouped.set(reportId, current);
  }

  return [...grouped.values()].filter((entry): entry is CompleteReportArtifacts =>
    Boolean(entry.json),
  );
}

async function parseReportObject(object: ReportBody): Promise<JsonRecord> {
  if (object.size > MAX_REPORT_BYTES) {
    throw new Error("stored report is too large");
  }

  const parsed = reportJsonSchema.safeParse(JSON.parse(await object.text()));
  const value = parsed.success ? parsed.data : null;

  if (!value) {
    throw new Error("stored report is not a JSON object");
  }

  return value;
}

export function summarizeStoredReport(
  report: JsonRecord,
  artifacts: ReportArtifacts,
): CompletedReport {
  const configuration = record(report.configuration);
  const topic = record(report.topic);
  const evaluation = record(report.evaluation);
  const exchanges = Array.isArray(evaluation?.exchanges) ? evaluation.exchanges : [];
  const scoreSummary = Array.isArray(evaluation?.scoreSummary) ? evaluation.scoreSummary : [];

  const scores = scoreSummary.flatMap((entry) => {
    const score = finiteNumber(record(entry)?.score);

    return score === null ? [] : [score];
  });

  const averageScore = scores.length
    ? scores.reduce((total, score) => total + score, 0) / scores.length
    : null;

  const configuredQuestions = finiteNumber(configuration?.questionCount) ?? exchanges.length;

  return {
    canPractice: Boolean(cleanString(report.casePresentation) && exchanges.length),
    reportId: artifacts.reportId,
    generatedAt: validDate(report.generatedAt, artifacts.lastModified),
    outcome: cleanString(evaluation?.outcome) ?? "unknown",
    averageScore,
    answeredQuestions: exchanges.length,
    configuredQuestions,
    difficulty: cleanString(configuration?.difficulty),
    topicLabel: cleanString(topic?.label) ?? cleanString(topic?.id) ?? "Unknown topic",
    topicId: cleanString(topic?.id),
    evaluatorModel: cleanString(report.evaluatorModel),
    artifacts: {
      json: Boolean(artifacts.json),
      markdown: Boolean(artifacts.markdown),
      cheatsheet: Boolean(artifacts.cheatsheet),
    },
  };
}

async function listReportObjects(bucket: ReportArchive): Promise<ListedReport[]> {
  const objects: ListedReport[] = [];
  const reportIds = new Set<string>();
  let cursor: string | undefined;

  do {
    // The next page depends on the cursor returned by the previous request.
    // eslint-disable-next-line no-await-in-loop
    const page = await bucket.list({
      prefix: PUBLIC_REPORT_PREFIX,
      limit: 1_000,
      cursor,
    });

    for (const object of page.objects) {
      const match = PUBLIC_REPORT_KEY_PATTERN.exec(object.key);

      if (!match) {
        continue;
      }

      const reportId = match[1].toLowerCase();

      if (!reportIds.has(reportId) && reportIds.size >= MAX_PUBLIC_REPORTS) {
        return objects;
      }

      reportIds.add(reportId);
      objects.push(object);
    }

    if (page.truncated && !page.cursor) {
      throw new Error("R2 report listing was truncated without a cursor");
    }

    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  return objects;
}

export async function listCompletedReports(bucket: ReportArchive): Promise<CompletedReport[]> {
  const artifacts = reportArtifacts(await listReportObjects(bucket)).slice(0, MAX_PUBLIC_REPORTS);

  const reports = await Promise.all(
    artifacts.map(async (entry) => {
      const object = await bucket.get(entry.json);

      if (!object) {
        return null;
      }

      try {
        return summarizeStoredReport(await parseReportObject(object), entry);
      } catch {
        return null;
      }
    }),
  );

  return reports
    .filter((report): report is CompletedReport => report !== null)
    .toSorted((left, right) => Date.parse(right.generatedAt) - Date.parse(left.generatedAt));
}

export async function getCompletedReport(
  bucket: R2Bucket,
  reportId: string,
): Promise<CompletedReport | null> {
  if (!isReportId(reportId)) {
    return null;
  }

  const normalizedId = reportId.toLowerCase();
  const prefix = `${PUBLIC_REPORT_PREFIX}${normalizedId}`;

  const [jsonObject, markdownObject, cheatsheetObject] = await Promise.all([
    bucket.get(`${prefix}.json`),
    bucket.head(`${prefix}.md`),
    bucket.head(`${prefix}-cheatsheet.md`),
  ]);

  if (!jsonObject) {
    return null;
  }

  try {
    const artifacts: ReportArtifacts = {
      reportId: normalizedId,
      json: `${prefix}.json`,
      lastModified: jsonObject.uploaded.toISOString(),
    };

    if (markdownObject) {
      artifacts.markdown = `${prefix}.md`;
    }

    if (cheatsheetObject) {
      artifacts.cheatsheet = `${prefix}-cheatsheet.md`;
    }

    const raw = await parseReportObject(jsonObject);

    return { ...summarizeStoredReport(raw, artifacts), rematch: rematchFor(raw) };
  } catch {
    return null;
  }
}

export function publicReportObjectKey(
  reportId: string,
  kind: "json" | ReportDocumentKind,
): string | null {
  if (!isReportId(reportId)) {
    return null;
  }

  const prefix = `${PUBLIC_REPORT_PREFIX}${reportId.toLowerCase()}`;

  if (kind === "json") {
    return `${prefix}.json`;
  }

  return kind === "cheatsheet" ? `${prefix}-cheatsheet.md` : `${prefix}.md`;
}

export async function getReportMarkdown(
  bucket: ReportReader,
  reportId: string,
  kind: ReportDocumentKind,
): Promise<string | null> {
  const key = publicReportObjectKey(reportId, kind);

  if (!key) {
    return null;
  }

  const object = await bucket.get(key);

  if (!object) {
    return null;
  }

  if (object.size > MAX_MARKDOWN_BYTES) {
    throw new Error("stored Markdown is too large");
  }

  return object.text();
}

export async function getPublicReportJson(
  bucket: ReportReader,
  reportId: string,
): Promise<string | null> {
  const key = publicReportObjectKey(reportId, "json");

  if (!key) {
    return null;
  }

  const object = await bucket.get(key);

  if (!object) {
    return null;
  }

  const report = await parseReportObject(object);
  const publicReport = { ...report };
  delete publicReport.sessionId;

  return `${JSON.stringify(publicReport, null, 2)}\n`;
}
