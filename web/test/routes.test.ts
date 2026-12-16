import type * as Access from "@/lib/access";
import { principal, socketSession } from "@/lib/access";

vi.mock("@/lib/access", async (importOriginal) => ({
  ...(await importOriginal<typeof Access>()),
  socketSession: vi.fn(() => Promise.resolve({ sub: "operator", sid: "local-session" })),
  principal: vi.fn(() => Promise.resolve("operator")),
}));

import { assert, beforeEach, describe, expect, it, vi } from "vitest";

import { z } from "zod";
import { createReportHandler, type ReportEnv } from "@/lib/report-handler";
import { createSessionHandler, type SessionEnv } from "@/lib/session-handler";

type RouteEnvironment = { env: ReportEnv & SessionEnv };

const getCloudflareContext = vi.fn<() => Promise<RouteEnvironment>>();

const getReport = createReportHandler(getCloudflareContext);

const createSession = createSessionHandler(getCloudflareContext);

import {
  createAccessToken,
  REPORT_TOKEN_COOKIE,
  sessionOwnerCookieName,
  verifyAccessToken,
} from "@/lib/server-auth";

const SECRET = "route-test-secret-that-is-long-enough";

const ROOM = "web-0123456789abcdef0123456789abcdef";

const REPORT_ID = "01234567-89ab-4cde-8123-0123456789ab";

beforeEach(() => {
  getCloudflareContext.mockReset();
});

describe("session token route", () => {
  it("creates a server-owned room and mints compatible scoped tokens", async () => {
    const limit = vi.fn().mockResolvedValue({ success: true });
    getCloudflareContext.mockResolvedValue({
      env: { WEB_TOKEN_SECRET: SECRET, SESSION_RATE_LIMITER: { limit } },
    });

    const response = await createSession(
      new Request("https://oral.example/api/session", {
        method: "POST",
        headers: {
          Origin: "https://oral.example",
          "CF-Connecting-IP": "192.0.2.10",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const cookies = response.headers.getSetCookie();
    const reportCookie = cookies.find((cookie) => cookie.startsWith(`${REPORT_TOKEN_COOKIE}=`));
    assert(reportCookie);

    const payload = z
      .object({ expiresAt: z.number(), room: z.string(), token: z.string() })
      .parse(await response.json());

    expect(payload.room).toMatch(/^web-[0-9a-f]{32}$/u);
    expect(payload.expiresAt).toBeGreaterThan(Date.now() + 50_000);
    expect(payload.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
    await expect(verifyAccessToken(payload.token, SECRET, "connect")).resolves.toMatchObject({
      sub: payload.room,
    });
    const ownerCookieName = `__Host-angry-cat-owner-${payload.room.slice(4)}`;
    const ownerCookie = cookies.find((cookie) => cookie.startsWith(`${ownerCookieName}=`));
    assert(ownerCookie);

    for (const cookie of [reportCookie, ownerCookie]) {
      expect(cookie.split("; ").slice(1)).toEqual(
        expect.arrayContaining(["Max-Age=7200", "Path=/", "Secure", "HttpOnly", "SameSite=Strict"]),
      );
    }

    const ownerToken = ownerCookie.split(";")[0].slice(ownerCookieName.length + 1);
    await expect(verifyAccessToken(ownerToken, SECRET, "owner")).resolves.toMatchObject({
      sub: payload.room,
    });
    expect(limit).toHaveBeenCalledWith({ key: "192.0.2.10" });
  });

  it("does not let a caller mint tokens for an existing room without its owner cookie", async () => {
    const limit = vi.fn().mockResolvedValue({ success: true });
    getCloudflareContext.mockResolvedValue({
      env: { WEB_TOKEN_SECRET: SECRET, SESSION_RATE_LIMITER: { limit } },
    });

    const response = await createSession(
      new Request(`https://oral.example/api/session?room=${ROOM}`, {
        method: "POST",
        headers: { Origin: "https://oral.example" },
      }),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "session_owner_required" });
    expect(limit).not.toHaveBeenCalled();
  });

  it("refreshes an existing room only with a matching signed owner capability", async () => {
    const limit = vi.fn().mockResolvedValue({ success: true });
    const ownerCookieName = sessionOwnerCookieName(ROOM);
    assert(ownerCookieName);

    const ownerToken = await createAccessToken(SECRET, {
      v: 1,
      sub: ROOM,
      exp: Math.floor(Date.now() / 1_000) + 300,
      scope: "owner",
      owner: "operator",
    });

    getCloudflareContext.mockResolvedValue({
      env: { WEB_TOKEN_SECRET: SECRET, SESSION_RATE_LIMITER: { limit } },
    });

    const response = await createSession(
      new Request(`https://oral.example/api/session?room=${ROOM}`, {
        method: "POST",
        headers: {
          Origin: "https://oral.example",
          Cookie: `other=ignored; ${ownerCookieName}=${ownerToken}`,
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ room: ROOM });
    expect(response.headers.get("Set-Cookie")).toContain(`${REPORT_TOKEN_COOKIE}=`);
    expect(response.headers.get("Set-Cookie")).not.toContain(`${ownerCookieName}=`);
    expect(limit).toHaveBeenCalledWith({ key: "local" });
  });

  it("rejects a signed owner capability for a different room", async () => {
    const ownerToken = await createAccessToken(SECRET, {
      v: 1,
      sub: "web-fedcba9876543210fedcba9876543210",
      exp: Math.floor(Date.now() / 1_000) + 300,
      scope: "owner",
      owner: "operator",
    });

    getCloudflareContext.mockResolvedValue({
      env: {
        WEB_TOKEN_SECRET: SECRET,
        SESSION_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
      },
    });

    const response = await createSession(
      new Request(`https://oral.example/api/session?room=${ROOM}`, {
        method: "POST",
        headers: {
          Origin: "https://oral.example",
          Cookie: `${z.string().parse(sessionOwnerCookieName(ROOM))}=${ownerToken}`,
        },
      }),
    );

    expect(response.status).toBe(401);
  });

  it("rejects cross-origin issuance before touching Cloudflare bindings", async () => {
    const response = await createSession(
      new Request("https://oral.example/api/session", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      }),
    );

    expect(response.status).toBe(403);
    expect(getCloudflareContext).not.toHaveBeenCalled();
  });

  it("fails closed when the distributed rate limiter is unavailable", async () => {
    getCloudflareContext.mockResolvedValue({
      env: {
        WEB_TOKEN_SECRET: SECRET,
        SESSION_RATE_LIMITER: { limit: vi.fn().mockRejectedValue(new Error("offline")) },
      },
    });

    const response = await createSession(
      new Request("https://oral.example/api/session", {
        method: "POST",
        headers: { Origin: "https://oral.example" },
      }),
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "rate_limiter_unavailable" });
  });
});

describe("private report proxy", () => {
  it("exchanges a valid download cookie only through the service binding", async () => {
    const reportToken = await createAccessToken(SECRET, {
      v: 1,
      sub: ROOM,
      exp: Math.floor(Date.now() / 1_000) + 300,
      scope: "download",
      owner: "operator",
    });

    const serviceFetch = vi.fn<(request: Request) => Promise<Response>>().mockResolvedValue(
      new Response("private report", {
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      }),
    );

    getCloudflareContext.mockResolvedValue({
      env: {
        WEB_TOKEN_SECRET: SECRET,
        INTERVIEWER_SERVICE: { fetch: serviceFetch },
      },
    });

    const response = await getReport(
      new Request(`https://oral.example/api/reports/${REPORT_ID}?kind=report`, {
        headers: { Cookie: `other=ignored; ${REPORT_TOKEN_COOKIE}=${reportToken}` },
      }),
      { params: Promise.resolve({ reportId: REPORT_ID }) },
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("private report");
    expect(serviceFetch).toHaveBeenCalledOnce();
    const upstream = serviceFetch.mock.calls[0]?.[0];
    expect(new URL(upstream.url).pathname).toBe(`/interviewer/reports/${REPORT_ID}.md`);
    const bearer = upstream.headers.get("Authorization")?.slice(7);
    expect(bearer).not.toBe(reportToken);
    await expect(verifyAccessToken(bearer, SECRET, "proxy")).resolves.toMatchObject({ sub: ROOM });
  });

  it("rejects a missing report cookie without calling the service binding", async () => {
    const reportToken = await createAccessToken(SECRET, {
      v: 1,
      sub: ROOM,
      exp: Math.floor(Date.now() / 1_000) + 300,
      scope: "download",
      owner: "operator",
    });

    const serviceFetch = vi.fn<(request: Request) => Promise<Response>>();
    getCloudflareContext.mockResolvedValue({
      env: {
        WEB_TOKEN_SECRET: SECRET,
        INTERVIEWER_SERVICE: { fetch: serviceFetch },
      },
    });

    const response = await getReport(
      new Request(`https://oral.example/api/reports/${REPORT_ID}?kind=report`, {
        headers: { Cookie: `other=${reportToken}` },
      }),
      { params: Promise.resolve({ reportId: REPORT_ID }) },
    );

    expect(response.status).toBe(401);
    expect(serviceFetch).not.toHaveBeenCalled();
  });

  it("rejects invalid report identifiers and kinds before loading bindings", async () => {
    const response = await getReport(
      new Request("https://oral.example/api/reports/not-a-report?kind=raw"),
      { params: Promise.resolve({ reportId: "not-a-report" }) },
    );

    expect(response.status).toBe(400);
    expect(getCloudflareContext).not.toHaveBeenCalled();
  });

  it("rejects expired and wrong-subject report tokens", async () => {
    const expired = await createAccessToken(SECRET, {
      v: 1,
      sub: ROOM,
      exp: Math.floor(Date.now() / 1_000) - 1,
      scope: "download",
      owner: "operator",
    });

    const wrongSubject = await createAccessToken(SECRET, {
      v: 1,
      sub: "device-room",
      exp: Math.floor(Date.now() / 1_000) + 300,
      scope: "download",
      owner: "operator",
    });

    const serviceFetch = vi.fn<(request: Request) => Promise<Response>>();
    getCloudflareContext.mockResolvedValue({
      env: {
        WEB_TOKEN_SECRET: SECRET,
        INTERVIEWER_SERVICE: { fetch: serviceFetch },
      },
    });

    const responses = await Promise.all(
      [expired, wrongSubject].map((token) =>
        getReport(
          new Request(`https://oral.example/api/reports/${REPORT_ID}?kind=report`, {
            headers: { Cookie: `${REPORT_TOKEN_COOKIE}=${token}` },
          }),
          { params: Promise.resolve({ reportId: REPORT_ID }) },
        ),
      ),
    );

    for (const response of responses) {
      expect(response.status).toBe(401);
    }

    expect(serviceFetch).not.toHaveBeenCalled();
  });

  it("uses the cheat-sheet suffix and preserves a private upstream 404", async () => {
    const reportToken = await createAccessToken(SECRET, {
      v: 1,
      sub: ROOM,
      exp: Math.floor(Date.now() / 1_000) + 300,
      scope: "download",
      owner: "operator",
    });

    const serviceFetch = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValue(Response.json({ error: "not_found" }, { status: 404 }));

    getCloudflareContext.mockResolvedValue({
      env: {
        WEB_TOKEN_SECRET: SECRET,
        INTERVIEWER_SERVICE: { fetch: serviceFetch },
      },
    });

    const response = await getReport(
      new Request(`https://oral.example/api/reports/${REPORT_ID}?kind=cheatsheet`, {
        headers: { Cookie: `${REPORT_TOKEN_COOKIE}=${reportToken}` },
      }),
      { params: Promise.resolve({ reportId: REPORT_ID }) },
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const upstream = serviceFetch.mock.calls[0]?.[0];
    expect(new URL(upstream.url).pathname).toBe(`/interviewer/reports/${REPORT_ID}-cheatsheet.md`);
  });

  it("returns a generic 502 when the private service binding fails", async () => {
    const reportToken = await createAccessToken(SECRET, {
      v: 1,
      sub: ROOM,
      exp: Math.floor(Date.now() / 1_000) + 300,
      scope: "download",
      owner: "operator",
    });

    getCloudflareContext.mockResolvedValue({
      env: {
        WEB_TOKEN_SECRET: SECRET,
        INTERVIEWER_SERVICE: { fetch: vi.fn().mockRejectedValue(new Error("internal")) },
      },
    });

    const response = await getReport(
      new Request(`https://oral.example/api/reports/${REPORT_ID}?kind=report`, {
        headers: { Cookie: `${REPORT_TOKEN_COOKIE}=${reportToken}` },
      }),
      { params: Promise.resolve({ reportId: REPORT_ID }) },
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "report_unavailable" });
  });
});

it.each([401, 403, 503] as const)(
  "blocks room creation and private reads before storage (%i)",
  async (status) => {
    vi.mocked(principal).mockResolvedValueOnce(status);
    vi.mocked(socketSession).mockResolvedValueOnce(status);
    expect(
      (
        await createSession(
          new Request("https://oral.example/api/session", {
            method: "POST",
            headers: { Origin: "https://oral.example" },
          }),
        )
      ).status,
    ).toBe(status);
    expect(
      (
        await getReport(new Request(`https://oral.example/api/reports/${REPORT_ID}?kind=report`), {
          params: Promise.resolve({ reportId: REPORT_ID }),
        })
      ).status,
    ).toBe(status);
    expect(getCloudflareContext).not.toHaveBeenCalled();
  },
);

it("rejects both room cookies after switching allowed accounts", async () => {
  getCloudflareContext.mockResolvedValue({
    env: {
      WEB_TOKEN_SECRET: SECRET,
      SESSION_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
    },
  });
  const origin = "https://oral.example";

  const start = await createSession(
    new Request(origin + "/api/session", { method: "POST", headers: { origin } }),
  );

  const cookie = start.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

  const { room } = z.object({ room: z.string() }).parse(await start.json());
  vi.mocked(principal).mockResolvedValueOnce("other");
  vi.mocked(socketSession).mockResolvedValueOnce({ sub: "other", sid: "other-session" });
  expect(
    (
      await createSession(
        new Request(origin + "/api/session?room=" + room, {
          method: "POST",
          headers: { origin, cookie },
        }),
      )
    ).status,
  ).toBe(401);
  expect(
    (
      await getReport(
        new Request(`${origin}/api/reports/${REPORT_ID}?kind=report`, { headers: { cookie } }),
        { params: Promise.resolve({ reportId: REPORT_ID }) },
      )
    ).status,
  ).toBe(401);
});
