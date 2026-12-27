import { guardSocket, sessionActive, type SessionService } from "./socket-session";
import { reportObjectKeys } from "./report-artifacts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { exchangeLiveOffer, liveOfferSchema } from "./zerorouter";

import { interviewerLobbyKind, isAllowedWebOrigin, verifyWebToken } from "./web-token";
import { workerLog } from "./log";

export interface WorkerEnv {
  AUTH_SERVICE?: SessionService;
  DEVICE_TOKEN: string;
  ZEROROUTER_API_KEY?: string;
  WEB_TOKEN_SECRET: string;
  WEB_ORIGINS: string;
  CONNECTION_RATE_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
  INTERVIEW_REPORTS: { get(key: string): Promise<ReportObject | null> };
  PEDIATRIC_INTERVIEWER: {
    idFromName(value: string): DurableObjectId;
    idFromString(value: string): DurableObjectId;
    get(id: DurableObjectId): { fetch(request: Request): Promise<Response> };
  };
}

export type ReportObject = Pick<
  R2ObjectBody,
  "body" | "customMetadata" | "httpEtag" | "writeHttpMetadata"
>;

export interface AgentRouteOptions {
  onBeforeRequest(request: Request, lobby: InterviewerLobby): Promise<Response | undefined>;
  onBeforeConnect(request: Request, lobby: InterviewerLobby): Promise<Response | undefined>;
}

export type AgentRouter<E extends WorkerEnv> = (
  request: Request,
  env: E,
  options: AgentRouteOptions,
) => Promise<Response | null | undefined>;

const DURABLE_OBJECT_ID_PATTERN = /^[0-9a-f]{64}$/i;

const REPORT_ARTIFACT_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(-cheatsheet)?\.(json|md)$/i;

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

type WorkerResponse =
  | { error: string }
  | {
      ok: boolean;
      protocolVersion: number;
      capabilities: {
        deviceWebSocket: boolean;
        signedWebWebSocket: boolean;
        privateReports: boolean;
        reportRecovery: boolean;
      };
    };

type InterviewerLobby = { className: string; name: string };

type WorkerBindings<E extends WorkerEnv> = { Bindings: E };

function json(data: WorkerResponse, status = 200, extraHeaders: HeadersInit = {}): Response {
  const headers = new Headers(SECURITY_HEADERS);

  for (const [key, value] of new Headers(extraHeaders)) {
    headers.set(key, value);
  }

  return Response.json(data, { status, headers });
}

function errorResponse(code: string, status: number, extraHeaders: HeadersInit = {}): Response {
  return json({ error: code }, status, extraHeaders);
}

function unauthorizedResponse(): Response {
  return errorResponse("unauthorized", 401);
}

function requestQueryToken(request: Request): string | null {
  return new URL(request.url).searchParams.get("token");
}

function requestDeviceHeaderToken(request: Request): string | null {
  return request.headers.get("X-Device-Token");
}

function requestBearerToken(request: Request): string | null {
  const authorization = request.headers.get("Authorization")?.trim();

  if (!authorization) {
    return null;
  }

  const match = /^Bearer\s+([^\s]+)$/iu.exec(authorization);

  return match?.[1] ?? null;
}

function clientIp(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP")?.trim();

  return ip === "" ? "unknown" : (ip ?? "unknown");
}

async function verifyDeviceToken(provided: string | null, expected: string): Promise<boolean> {
  if (!provided || !expected || provided.length > 256) {
    return false;
  }

  const encoder = new TextEncoder();

  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);

  const providedBytes = new Uint8Array(providedHash);
  const expectedBytes = new Uint8Array(expectedHash);
  let difference = 0;

  for (let index = 0; index < expectedBytes.length; index += 1) {
    difference |= providedBytes[index] ^ expectedBytes[index];
  }

  return difference === 0;
}

async function allowConnectionAttempt(env: WorkerEnv, key: string): Promise<boolean> {
  try {
    const outcome = await env.CONNECTION_RATE_LIMITER.limit({ key });

    return outcome.success;
  } catch (error) {
    // A rate-limit binding outage should not turn an otherwise healthy Worker
    // into a total outage. Keep the failure visible without logging secrets.
    workerLog("error", "connection_rate_limit_error", {
      error: String(error).slice(0, 160),
    });

    return true;
  }
}

function supportedInterviewerLobby(lobby: InterviewerLobby): boolean {
  return lobby.className === "PEDIATRIC_INTERVIEWER" && interviewerLobbyKind(lobby.name) !== null;
}

type AuthorizedReport = {
  object: ReportObject | null;
};

async function authorizedReport(
  request: Request,
  env: WorkerEnv,
  key: string,
  artifact: string,
): Promise<AuthorizedReport | null> {
  const bearer = requestBearerToken(request);

  if (bearer) {
    const claims = await verifyWebToken(bearer, env.WEB_TOKEN_SECRET);

    if (claims?.scope === "operator" && claims.sub === artifact) {
      return { object: await env.INTERVIEW_REPORTS.get(key) };
    }

    if (claims?.scope !== "proxy") {
      return null;
    }

    const object = await env.INTERVIEW_REPORTS.get(key);

    // A signed report token is scoped to the persisted session. Return the
    // same 401 for a missing object and a mismatched session to avoid probing
    // report existence with a valid token for another session.
    if (!object || object.customMetadata?.sessionId !== claims.sub) {
      return null;
    }

    return { object };
  }

  return null;
}

function healthResponse(): Response {
  return json({
    ok: true,
    protocolVersion: 2,
    capabilities: {
      deviceWebSocket: true,
      signedWebWebSocket: true,
      privateReports: true,
      reportRecovery: true,
    },
  });
}

export function createWorker<E extends WorkerEnv>(routeAgentRequest: AgentRouter<E>) {
  const app = new Hono<WorkerBindings<E>>();

  app.get("/health", healthResponse);

  app.get("/interviewer/health", healthResponse);

  app.use(
    "/v1/live/*",
    async (context, next) => {
      const request = context.req.raw;

      if (!(await allowConnectionAttempt(context.env, `ip:${clientIp(request)}`))) {
        return errorResponse("rate_limited", 429, { "Retry-After": "60" });
      }

      if (!(await verifyDeviceToken(requestDeviceHeaderToken(request), context.env.DEVICE_TOKEN))) {
        return unauthorizedResponse();
      }

      return next();
    },
    bodyLimit({ maxSize: 16_384, onError: () => errorResponse("offer_too_large", 413) }),
  );
  app.post("/v1/live/:action", async (context, next) => {
    const action = context.req.param("action");
    const id = context.req.header("X-Interview-Id");

    if (action === "sessions" && id === undefined) {
      return next();
    }

    if (!id || !/^[a-f0-9]{32}$/u.test(id) || !["sessions", "turns"].includes(action)) {
      return errorResponse("invalid_live_session", 400);
    }

    // Keep scored rooms outside the public WebSocket lobby namespace.
    const room = `scored-${id}`;
    const namespace = context.env.PEDIATRIC_INTERVIEWER;
    const stub = namespace.get(namespace.idFromName(room));

    const response = await stub.fetch(
      new Request(`https://internal/gpt-live/${action}`, {
        method: "POST",
        headers: {
          "x-partykit-room": room,
          "Content-Type": "application/json",
          "X-Interview-Topic": context.req.header("X-Interview-Topic") ?? "behavior_guidance",
        },
        body: await context.req.text(),
      }),
    );

    return new Response(response.body, {
      status: response.status,
      headers: { ...SECURITY_HEADERS, "Content-Type": "application/json" },
    });
  });

  app.post("/v1/live/sessions", async (context) => {
    const env = context.env;
    const key = env.ZEROROUTER_API_KEY?.trim();

    if (!key) {
      return errorResponse("live_unavailable", 503);
    }

    const offer = liveOfferSchema.safeParse(await context.req.json().catch(() => null));

    if (!offer.success) {
      return errorResponse("invalid_live_offer", 400);
    }

    try {
      const answer = await exchangeLiveOffer(key, offer.data.transport.sdp);

      return Response.json(answer, { status: 201, headers: SECURITY_HEADERS });
    } catch {
      return errorResponse("live_exchange_failed", 502);
    }
  });

  app.get("/interviewer/reports/:artifact", async (context) => {
    const reportMatch = REPORT_ARTIFACT_PATTERN.exec(context.req.param("artifact"));

    if (!reportMatch) {
      return errorResponse("report_not_found", 404);
    }

    const [, rawReportId, cheatsheetSuffix, rawFormat] = reportMatch;
    const reportId = rawReportId.toLowerCase();
    const format = rawFormat.toLowerCase();

    // The cheat sheet is markdown only; there is no JSON variant of it.
    if (cheatsheetSuffix && format !== "md") {
      return errorResponse("report_not_found", 404);
    }

    const suffix = cheatsheetSuffix ? "-cheatsheet" : "";
    const keys = reportObjectKeys(reportId);
    const key = cheatsheetSuffix ? keys.cheatsheet : format === "json" ? keys.json : keys.markdown;
    const access = await authorizedReport(context.req.raw, context.env, key, reportMatch[0]);

    if (!access) {
      return unauthorizedResponse();
    }

    if (!access.object) {
      return errorResponse("report_not_found", 404);
    }

    const headers = new Headers({
      "Content-Disposition": `attachment; filename="pediatric-oral-boards-${reportId}${suffix}.${format}"`,
      ETag: access.object.httpEtag,
    });

    access.object.writeHttpMetadata(headers);
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Content-Type-Options", "nosniff");

    return new Response(access.object.body, { headers });
  });

  app.post("/interviewer/recover-report", async (context) => {
    const request = context.req.raw;
    const env = context.env;

    if (
      !(await verifyWebToken(requestBearerToken(request), env.WEB_TOKEN_SECRET, {
        scope: "recover",
        subject: request.headers.get("X-Durable-Object-Id") ?? "",
      }))
    ) {
      return unauthorizedResponse();
    }

    const durableObjectId = request.headers.get("X-Durable-Object-Id") ?? "";

    if (!DURABLE_OBJECT_ID_PATTERN.test(durableObjectId)) {
      return errorResponse("invalid_durable_object_id", 400);
    }

    const id = env.PEDIATRIC_INTERVIEWER.idFromString(durableObjectId);
    const stub = env.PEDIATRIC_INTERVIEWER.get(id);

    return stub.fetch(
      new Request("https://internal/recover-report", {
        method: "POST",
        headers: { "x-partykit-room": `recovery-${durableObjectId.slice(0, 8)}` },
      }),
    );
  });

  app.notFound(async (context) => {
    const request = context.req.raw;
    const env = context.env;

    let revalidate: (() => Promise<boolean>) | undefined;

    const routed = await routeAgentRequest(request, env, {
      // The routing hook promises a response even when validation is synchronous.
      // oxlint-disable-next-line eslint/require-await -- preserve the asynchronous router contract
      onBeforeRequest: async (agentRequest, lobby) => {
        if (!supportedInterviewerLobby(lobby)) {
          return errorResponse("not_found", 404);
        }

        // PartyServer otherwise forwards ordinary HTTP requests into the DO.
        // Reject before it can wake the object; only WebSocket upgrades enter
        // onBeforeConnect below.
        if (agentRequest.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return errorResponse("websocket_upgrade_required", 426, {
            Upgrade: "websocket",
          });
        }

        return undefined;
      },
      onBeforeConnect: async (upgradeRequest, lobby) => {
        if (!supportedInterviewerLobby(lobby)) {
          return errorResponse("not_found", 404);
        }

        const ip = clientIp(upgradeRequest);

        if (!(await allowConnectionAttempt(env, `ip:${ip}`))) {
          return errorResponse("rate_limited", 429, { "Retry-After": "60" });
        }

        const kind = interviewerLobbyKind(lobby.name);

        if (kind === "web") {
          if (!isAllowedWebOrigin(upgradeRequest.headers.get("Origin"), env.WEB_ORIGINS)) {
            return errorResponse("origin_not_allowed", 403);
          }

          const claims = await verifyWebToken(
            requestQueryToken(upgradeRequest),
            env.WEB_TOKEN_SECRET,
            {
              scope: "connect",
              subject: lobby.name,
            },
          );

          const ticket = requestQueryToken(upgradeRequest);

          if (!claims || !ticket) {
            return unauthorizedResponse();
          }

          revalidate = () => sessionActive(env.AUTH_SERVICE, ticket);

          if (!(await revalidate())) {
            return unauthorizedResponse();
          }

          if (!(await allowConnectionAttempt(env, `subject:${claims.sub}`))) {
            return errorResponse("rate_limited", 429, { "Retry-After": "60" });
          }

          return undefined;
        }

        // Preserve the device protocol while allowing browser-incompatible
        // clients to use the query token. HTTP routes remain header-only.
        const deviceToken =
          requestQueryToken(upgradeRequest) ?? requestDeviceHeaderToken(upgradeRequest);

        if (!(await verifyDeviceToken(deviceToken, env.DEVICE_TOKEN))) {
          return unauthorizedResponse();
        }

        return undefined;
      },
    });

    if (routed && revalidate) {
      return guardSocket(routed, revalidate);
    }

    return routed ?? errorResponse("not_found", 404);
  });

  return app;
}
