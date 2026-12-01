import { getCloudflareContext } from "@opennextjs/cloudflare";

import { reportDateFormatter } from "./report-search";

export const DEFAULT_REPORTS_TIMEZONE = "America/Los_Angeles";

export type ReportsEnv = CloudflareEnv & {
  INTERVIEW_REPORTS?: R2Bucket;
  PUBLIC_REPORTS_ENABLED?: string;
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

type PublicReportsOptions = { PUBLIC_REPORTS_ENABLED?: string };

export function publicReportsEnabled(env: PublicReportsOptions): boolean {
  return env.PUBLIC_REPORTS_ENABLED?.trim().toLowerCase() === "true";
}
