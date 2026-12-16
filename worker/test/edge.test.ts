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

    const live = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const env = { ...testEnv(), AUTH_SERVICE: { fetch: live } };

    const allowed = await worker.fetch(
      new Request(url, {
        headers: { Origin: "https://oral.example", Upgrade: "websocket" },
      }),
      env,
    );

    const denied = await worker.fetch(
      new Request(url, {
        headers: { Origin: "https://evil.example", Upgrade: "websocket" },
      }),
      testEnv(),
    );

    expect(allowed.status).toBe(204);
    live.mockResolvedValue(new Response(null, { status: 401 }));
    expect(
      (
        await worker.fetch(
          new Request(url, { headers: { Origin: "https://oral.example", Upgrade: "websocket" } }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(denied.status).toBe(403);
  });
});

it("rejects device credentials for every report and HTTP recovery", async () => {
  const headers = { "X-Device-Token": DEVICE_TOKEN, "X-Durable-Object-Id": "a".repeat(64) };

  await Promise.all(
    [".json", ".md", "-cheatsheet.md"].map(async (suffix) => {
      const request = new Request(
        `https://worker.example/interviewer/reports/${REPORT_ID}${suffix}`,
        { headers },
      );

      const get = vi.fn().mockResolvedValue(r2Object("esp32"));
      const env = { ...testEnv(), INTERVIEW_REPORTS: { get } };
      expect((await worker.fetch(request, env)).status).toBe(401);
      expect(get).not.toHaveBeenCalled();
    }),
  );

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

const peer = () => Object.assign(new EventTarget(), { send: vi.fn(), close: vi.fn() });

it("closes every live relay on revocation and stops forwarding commands and completion frames", async () => {
  const { relaySession } = await import("@/socket-session");
  vi.useFakeTimers();

  try {
    const a = peer();
    const b = peer();
    const c = peer();
    const d = peer();

    const active = vi.fn().mockResolvedValue(true);
    relaySession(a, b, active);
    relaySession(c, d, active);
    await vi.advanceTimersByTimeAsync(5000);
    a.dispatchEvent(new MessageEvent("message", { data: "start_call" }));
    expect(b.send).toHaveBeenCalledWith("start_call");
    active.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(5000);

    for (const socket of [a, b, c, d]) {
      expect(socket.close).toHaveBeenCalledOnce();
    }

    a.dispatchEvent(new MessageEvent("message", { data: "recover_report" }));
    d.dispatchEvent(new MessageEvent("message", { data: "interview_report" }));
    expect(b.send).toHaveBeenCalledOnce();
    expect(c.send).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
