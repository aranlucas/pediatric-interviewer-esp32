import { isDenied, principal, denied } from "./access";
import { getPublicReportJson, publicReportObjectKey } from "@/lib/reports";
import { isOperator, reportLibraryEnabled } from "@/lib/reports-environment";

import type { ErrorResponse, ReportRouteContext } from "@/lib/route-types";

export type ReportDownloadEnv = {
  OPERATOR_SUBS?: string;
  INTERVIEW_REPORTS?: {
    get(key: string): Promise<Pick<R2ObjectBody, "body" | "size" | "text"> | null>;
  };
  REPORT_LIBRARY_ENABLED?: string;
};

function json(data: ErrorResponse, status: number): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
  });
}

export function createReportDownloadHandler(environment: () => Promise<ReportDownloadEnv | null>) {
  return async function GET(request: Request, { params }: ReportRouteContext): Promise<Response> {
    const { reportId } = await params;
    const kind = new URL(request.url).searchParams.get("kind");

    if (kind !== "json" && kind !== "report" && kind !== "cheatsheet") {
      return json({ error: "invalid_report" }, 400);
    }

    const key = publicReportObjectKey(reportId, kind);

    if (!key) {
      return json({ error: "invalid_report" }, 400);
    }

    const user = await principal(request.headers);

    if (isDenied(user)) {
      return denied(user);
    }

    const env = await environment();

    if (!isOperator(env, user)) {
      return denied(403);
    }

    if (!env?.INTERVIEW_REPORTS) {
      return json({ error: "report_service_not_configured" }, 503);
    }

    if (!reportLibraryEnabled(env)) {
      return json({ error: "report_not_found" }, 404);
    }

    const headers = new Headers({
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename="angry-cat-${reportId.toLowerCase()}${kind === "cheatsheet" ? "-cheatsheet" : ""}.${kind === "json" ? "json" : "md"}"`,
      "Content-Type":
        kind === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });

    if (kind === "json") {
      try {
        const body = await getPublicReportJson(env.INTERVIEW_REPORTS, reportId);

        if (!body) {
          return json({ error: "report_not_found" }, 404);
        }

        return new Response(body, { headers });
      } catch {
        return json({ error: "report_unavailable" }, 502);
      }
    }

    const object = await env.INTERVIEW_REPORTS.get(key);

    if (!object) {
      return json({ error: "report_not_found" }, 404);
    }

    return new Response(object.body, { headers });
  };
}
