import { headers } from "next/headers";
import { isDenied, principal } from "@/lib/access";
import { AccountButton } from "@/components/account-button";
import type { Metadata } from "next";

import {
  ReportLibraryIndex,
  ReportsConfigurationError,
  ReportsDisabled,
} from "@/components/report-library";
import { listCompletedReports } from "@/lib/reports";
import {
  isOperator,
  reportLibraryEnabled,
  reportsEnvironment,
  reportsTimezone,
} from "@/lib/reports-environment";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Interview Reports · Angry Cat Oral Boards",
  description: "Curated completed oral-board report library.",
};

export default async function ReportsPage() {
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
    return <ReportsDisabled />;
  }

  const reports = await listCompletedReports(env.INTERVIEW_REPORTS);

  return <ReportLibraryIndex reports={reports} timezone={reportsTimezone(env)} />;
}
