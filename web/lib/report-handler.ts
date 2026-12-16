import { isDenied, principal, denied } from "./access";
import {
  createAccessToken,
  getCookie,
  isReportId,
  isWebRoom,
  REPORT_TOKEN_COOKIE,
  verifyAccessToken,
} from "@/lib/server-auth";

import type {
  EnvironmentContext,
  ErrorResponse,
  ReportRouteContext,
  SessionResponse,
} from "@/lib/route-types";

export type ReportEnv = {
  INTERVIEWER_SERVICE?: { fetch(request: Request): Promise<Response> };
  WEB_TOKEN_SECRET?: string;
};

function json(data: ErrorResponse | SessionResponse, status = 200): Response {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export function createReportHandler(environment: () => Promise<EnvironmentContext<ReportEnv>>) {
  return async function GET(request: Request, { params }: ReportRouteContext): Promise<Response> {
    const { reportId } = await params;
    const kind = new URL(request.url).searchParams.get("kind");

    if (!isReportId(reportId) || (kind !== "report" && kind !== "cheatsheet")) {
      return json({ error: "invalid_report" }, 400);
    }

    const user = await principal(request.headers);

    if (isDenied(user)) {
      return denied(user);
    }

    let env: ReportEnv;

    try {
      ({ env } = await environment());
    } catch {
      return json({ error: "report_service_not_configured" }, 503);
    }

    const secret = env.WEB_TOKEN_SECRET;

    if (!secret?.trim() || secret.length < 32) {
      return json({ error: "report_auth_not_configured" }, 503);
    }

    const reportToken = getCookie(request.headers.get("cookie"), REPORT_TOKEN_COOKIE);
    const reportPayload = await verifyAccessToken(reportToken, secret, "download");

    if (
      !reportToken ||
      !reportPayload ||
      reportPayload.owner !== user ||
      !isWebRoom(reportPayload.sub)
    ) {
      return json({ error: "unauthorized" }, 401);
    }

    if (!env.INTERVIEWER_SERVICE) {
      return json({ error: "report_service_not_configured" }, 503);
    }

    const suffix = kind === "cheatsheet" ? "-cheatsheet" : "";
    const upstreamUrl = new URL(request.url);
    upstreamUrl.pathname = `/interviewer/reports/${reportId}${suffix}.md`;
    upstreamUrl.search = "";

    try {
      // Never give the browser a bearer credential accepted by the Worker.
      const bearer = await createAccessToken(secret, {
        v: 1,
        scope: "proxy",
        sub: reportPayload.sub,
        exp: Math.floor(Date.now() / 1000) + 30,
      });

      const upstreamResponse = await env.INTERVIEWER_SERVICE.fetch(
        new Request(upstreamUrl, {
          method: "GET",
          headers: { Authorization: `Bearer ${bearer}` },
        }),
      );

      const headers = new Headers({
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });

      const contentType = upstreamResponse.headers.get("Content-Type");

      if (contentType) {
        headers.set("Content-Type", contentType);
      }

      if (upstreamResponse.ok) {
        headers.set(
          "Content-Disposition",
          `attachment; filename="angry-cat-${kind}-${reportId}.md"`,
        );
      }

      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        headers,
      });
    } catch {
      return json({ error: "report_unavailable" }, 502);
    }
  };
}
