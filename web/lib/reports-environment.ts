import { getCloudflareContext } from "@opennextjs/cloudflare";

import { reportDateFormatter } from "./report-search";

export const DEFAULT_REPORTS_TIMEZONE = "America/Los_Angeles";

export type ReportsEnv = CloudflareEnv & {
  INTERVIEW_REPORTS?: R2Bucket;
  REPORT_LIBRARY_ENABLED?: string;
  REPORTS_TIMEZONE?: string;
};

export async function reportsEnvironment(): Promise<ReportsEnv | null> {
  try {
    const { env } = await getCloudflareContext({ async: true });

    return env;
  } catch {
    return null;
  }
}

export function reportsTimezone(env: ReportsEnv): string {
  const configuredTimezone = env.REPORTS_TIMEZONE?.trim();
  const timezone = configuredTimezone ? configuredTimezone : DEFAULT_REPORTS_TIMEZONE;

  try {
    reportDateFormatter(timezone);

    return timezone;
  } catch {
    return DEFAULT_REPORTS_TIMEZONE;
  }
}

type LibraryOptions = { REPORT_LIBRARY_ENABLED?: string };

export function reportLibraryEnabled(env: LibraryOptions): boolean {
  return env.REPORT_LIBRARY_ENABLED?.trim().toLowerCase() === "true";
}

type Operators = { OPERATOR_SUBS?: string };

export function isOperator(env: Operators | null, user: string) {
  return env?.OPERATOR_SUBS?.split(",").some((sub) => sub.trim() === user) === true;
}
