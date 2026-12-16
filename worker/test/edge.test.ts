import { beforeEach, describe, expect, it, vi } from "vitest";

import { createWorker, type AgentRouter, type WorkerEnv, type ReportObject } from "@/edge-handler";
import { createAccessToken } from "../../web/lib/server-auth";

const routeAgentRequest = vi.fn<AgentRouter<WorkerEnv>>();

const worker = createWorker(routeAgentRequest);

const DEVICE_TOKEN = "device-test-secret";

const WEB_TOKEN_SECRET = "web-test-secret-that-is-long-enough";

const WEB_ROOM = "web-0123456789abcdef0123456789abcdef";

const REPORT_ID = "01234567-89ab-4cde-8123-0123456789ab";

function r2Object(sessionId = WEB_ROOM): ReportObject {
  return {
    body: new Blob(["private report"]).stream(),
    customMetadata: { sessionId },
    httpEtag: '"report-etag"',
    writeHttpMetadata: () => undefined,
  };
}

function testEnv(object: ReportObject | null = null): WorkerEnv {
  return {
    PEDIATRIC_INTERVIEWER: {
      idFromString: () => ({ toString: () => "synthetic", equals: () => false }),
      get: () => ({
        fetch: () => Promise.resolve(new Response("not configured", { status: 503 })),
      }),
    },
    DEVICE_TOKEN,
    WEB_TOKEN_SECRET,
    WEB_ORIGINS: "https://oral.example,http://localhost:3000",
    CONNECTION_RATE_LIMITER: {
      limit: vi.fn().mockResolvedValue({ success: true }),
    },
    INTERVIEW_REPORTS: {
      get: vi.fn().mockResolvedValue(object),
    },
  };
}

beforeEach(() => {
  routeAgentRequest.mockReset().mockResolvedValue(undefined);
});

describe("Worker edge contract", () => {
  it.each(["/health", "/interviewer/health"])(
    "keeps public health minimal and non-cacheable at %s",
    async (path) => {
      const response = await worker.fetch(new Request(`https://worker.example${path}`), testEnv());

      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(routeAgentRequest).not.toHaveBeenCalled();
      await expect(response.json()).resolves.toEqual({
        ok: true,
        protocolVersion: 2,
        capabilities: {
          deviceWebSocket: true,
          signedWebWebSocket: true,
          privateReports: true,
          reportRecovery: true,
        },
      });
    },
  );

  it("routes authenticated report recovery through the Durable Object binding", async () => {
    const durableObjectId = "a".repeat(64);

    const fetch = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValue(new Response("recovered"));

    const idFromString = vi.fn(() => ({ toString: () => durableObjectId, equals: () => false }));
    const get = vi.fn().mockReturnValue({ fetch });

    const env = {
      ...testEnv(),
      PEDIATRIC_INTERVIEWER: { idFromString, get },
    };

    const response = await worker.fetch(
      new Request("https://worker.example/interviewer/recover-report", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await createAccessToken(WEB_TOKEN_SECRET, {
              scope: "recover",
              sub: durableObjectId,
              v: 1,
              exp: Math.floor(Date.now() / 1000) + 30,
            })),
          "X-Durable-Object-Id": durableObjectId,
        },
      }),
      env,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("recovered");
    expect(idFromString).toHaveBeenCalledWith(durableObjectId);
    expect(fetch).toHaveBeenCalledOnce();
    const internalRequest = fetch.mock.calls[0]?.[0];
    expect(internalRequest.method).toBe("POST");
    expect(internalRequest.url).toBe("https://internal/recover-report");
    expect(internalRequest.headers.get("x-partykit-room")).toBe("recovery-aaaaaaaa");
    expect(routeAgentRequest).not.toHaveBeenCalled();
  });

  it("ignores static device credentials in report query strings", async () => {
    const response = await worker.fetch(
      new Request(
        `https://worker.example/interviewer/reports/${REPORT_ID}.md?token=${DEVICE_TOKEN}`,
      ),
      testEnv(r2Object()),
    );

    expect(response.status).toBe(401);
  });

  it("serves a report only when the signed subject matches its R2 session", async () => {
    const reportToken = await createAccessToken(WEB_TOKEN_SECRET, {
      v: 1,
      sub: WEB_ROOM,
      exp: Math.floor(Date.now() / 1_000) + 300,
      scope: "proxy",
    });

    const authorized = await worker.fetch(
      new Request(`https://worker.example/interviewer/reports/${REPORT_ID}.md`, {
        headers: { Authorization: `Bearer ${reportToken}` },
      }),
      testEnv(r2Object()),
    );

    const mismatched = await worker.fetch(
      new Request(`https://worker.example/interviewer/reports/${REPORT_ID}.md`, {
        headers: { Authorization: `Bearer ${reportToken}` },
      }),
      testEnv(r2Object("web-fedcba9876543210fedcba9876543210")),
    );

    expect(authorized.status).toBe(200);
    expect(await authorized.text()).toBe("private report");
    expect(mismatched.status).toBe(401);
  });

  it("rejects ordinary agent HTTP before a Durable Object is reached", async () => {
    routeAgentRequest.mockImplementation((request, _env, options) =>
      options.onBeforeRequest(request, {
        className: "PEDIATRIC_INTERVIEWER",
        name: WEB_ROOM,
      }),
    );

    const response = await worker.fetch(
      new Request(`https://worker.example/agents/pediatric-interviewer/${WEB_ROOM}`),
      testEnv(),
    );

    expect(response.status).toBe(426);
    expect(response.headers.get("Upgrade")).toBe("websocket");
  });

  it("requires both exact origin and room-scoped connect token for web upgrades", async () => {
    routeAgentRequest.mockImplementation(async (request, _env, options) => {
      const rejection = await options.onBeforeConnect(request, {
        className: "PEDIATRIC_INTERVIEWER",
        name: WEB_ROOM,
      });

      return rejection ?? new Response(null, { status: 204 });
    });

    const connectToken = await createAccessToken(WEB_TOKEN_SECRET, {
      v: 1,
      sub: WEB_ROOM,
      exp: Math.floor(Date.now() / 1_000) + 90,
      scope: "connect",
    });

    const url = `https://worker.example/agents/pediatric-interviewer/${WEB_ROOM}?token=${connectToken}`;

    const allowed = await worker.fetch(
      new Request(url, {
        headers: { Origin: "https://oral.example", Upgrade: "websocket" },
      }),
      testEnv(),
    );

    const denied = await worker.fetch(
      new Request(url, {
        headers: { Origin: "https://evil.example", Upgrade: "websocket" },
      }),
      testEnv(),
    );

    expect(allowed.status).toBe(204);
    expect(denied.status).toBe(403);
  });
});

it("limits device credentials to hardware reports and rejects HTTP recovery", async () => {
  const headers = { "X-Device-Token": DEVICE_TOKEN, "X-Durable-Object-Id": "a".repeat(64) };

  const request = new Request(`https://worker.example/interviewer/reports/${REPORT_ID}.md`, {
    headers,
  });

  expect((await worker.fetch(request, testEnv(r2Object()))).status).toBe(401);
  expect((await worker.fetch(request, testEnv(r2Object("esp32")))).status).toBe(200);
  expect(
    (
      await worker.fetch(
        new Request("https://worker.example/interviewer/recover-report", {
          method: "POST",
          headers,
        }),
        testEnv(),
      )
    ).status,
  ).toBe(401);
});

it.each([
  ["md", 200],
  ["json", 401],
] as const)("requires the exact operator artifact (%s)", async (ext, status) => {
  const token = await createAccessToken(WEB_TOKEN_SECRET, {
    scope: "operator",
    v: 1,
    sub: REPORT_ID + ".md",
    exp: Math.floor(Date.now() / 1000) + 30,
  });

  const request = new Request(`https://worker.example/interviewer/reports/${REPORT_ID}.${ext}`, {
    headers: { Authorization: "Bearer " + token },
  });

  expect((await worker.fetch(request, testEnv(r2Object()))).status).toBe(status);
});

it("does not accept a signed browser download cookie at the Worker", async () => {
  const token = await createAccessToken(WEB_TOKEN_SECRET, {
    v: 1,
    scope: "download",
    sub: WEB_ROOM,
    owner: "operator",
    exp: Math.floor(Date.now() / 1000) + 300,
  });

  const get = vi.fn().mockResolvedValue(r2Object());
  const env = { ...testEnv(), INTERVIEW_REPORTS: { get } };

  const request = new Request(`https://worker.example/interviewer/reports/${REPORT_ID}.md`, {
    headers: { Authorization: "Bearer " + token },
  });

  expect((await worker.fetch(request, env)).status).toBe(401);
  expect(get).not.toHaveBeenCalled();
});
