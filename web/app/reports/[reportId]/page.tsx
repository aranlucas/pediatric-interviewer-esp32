import { headers } from "next/headers";
import { isDenied, principal } from "@/lib/access";
import { AccountButton } from "@/components/account-button";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ReportLibraryDetail, ReportsConfigurationError } from "@/components/report-library";
import { getCompletedReport, getReportMarkdown, type ReportDocumentKind } from "@/lib/reports";
import {
  isOperator,
  reportLibraryEnabled,
  reportsEnvironment,
  reportsTimezone,
} from "@/lib/reports-environment";
import { isReportId } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Completed Report · Angry Cat Oral Boards",
};

type ReportPageProps = {
  params: Promise<{ reportId: string }>;
  searchParams: Promise<{ view?: string }>;
};

export default async function ReportPage({ params, searchParams }: ReportPageProps) {
  const [{ reportId }, { view }] = await Promise.all([params, searchParams]);

  if (!isReportId(reportId)) {
    notFound();
  }

  const kind: ReportDocumentKind = view === "cheatsheet" ? "cheatsheet" : "report";

  const user = await principal(await headers());

  if (isDenied(user)) {
    return <AccountButton status={user} />;
  }

  const env = await reportsEnvironment();

  if (!isOperator(env, user)) {
    return <AccountButton status={403} />;
  }

  if (!env?.INTERVIEW_REPORTS) {
    return <ReportsConfigurationError />;
  }

  if (!reportLibraryEnabled(env)) {
    notFound();
  }

  const [report, markdown] = await Promise.all([
    getCompletedReport(env.INTERVIEW_REPORTS, reportId),
    view === "rematch" ? "" : getReportMarkdown(env.INTERVIEW_REPORTS, reportId, kind),
  ]);

  if (!report || markdown === null) {
    notFound();
  }

  return (
    <ReportLibraryDetail
      practice={view === "rematch"}
      report={report}
      markdown={markdown}
      kind={kind}
      timezone={reportsTimezone(env)}
    />
  );
}
