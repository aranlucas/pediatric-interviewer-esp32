import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { afterEach, it, expect, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { GET, POST } from "@/app/api/auth/[...all]/route";
import { authorize } from "@/lib/auth";

const origin = "https://angry-cat-oral-boards.aranlucas.workers.dev";

it.each([origin, "https://angry-cat-oral-boards-dev.aranlucas.workers.dev"])(
  "registers a non-loopback HTTPS redirect for %s",
  (base) => {
    const url = new URL("/api/auth/callback/sidequest", base);
    expect(url.protocol).toBe("https:");
    expect(url.hostname).not.toMatch(/(^|\.)localhost$|^127\.|^\[::1\]$/u);
  },
);

const issuer = "https://auth.aranlucas.workers.dev/api/auth";
const callback = origin + "/api/auth/callback/sidequest";

const config = {
  AUTH_DB: new DatabaseSync(":memory:"),
  WEB_TOKEN_SECRET: crypto.randomUUID(),
  SESSION_RATE_LIMITER: { limit: () => Promise.resolve({ success: true }) },
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_CLIENT_ID: "interviewer",
  BETTER_AUTH_CLIENT_SECRET: "fixture",
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  INTERVIEWER_SUBS: "other, operator",
};

vi.mock("@/lib/worker-context", () => ({ workerContext: () => ({ env: config }) }));

function cookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

// Drive the actual code exchange so a missing signature/claim check cannot
// be hidden by a mocked session or a pre-populated account row.
async function login(fault = "") {
  config.AUTH_DB.exec("DELETE FROM rateLimit");
  const alg = fault === "RS384" || fault === "ES256" ? fault : "RS256";
  const keys = await generateKeyPair(alg);
  let nonce = "";
  let profileRequested = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = req.url;

    // Workers reject this mode at runtime; Node accepts it.
    if (req.redirect === "error") {
      throw new TypeError("Invalid redirect value");
    }

    if (url === issuer + "/.well-known/openid-configuration") {
      return Response.json({
        issuer: fault === "discovery" ? "https://wrong.test" : issuer,
        authorization_endpoint: issuer + "/authorize",
        userinfo_endpoint: issuer + "/oauth2/userinfo",
        token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/jwks",
        id_token_signing_alg_values_supported: [alg],
      });
    }

    if (url === issuer + "/jwks") {
      return Response.json({ keys: [await exportJWK(keys.publicKey)] });
    }

    if (url === issuer + "/oauth2/userinfo") {
      profileRequested = true;

      if (req.headers.get("authorization") !== "Bearer fixture") {
        return new Response(null, { status: 401 });
      }

      if (fault === "redirect" && req.redirect === "manual") {
        return new Response(null, { status: 302, headers: { Location: "https://wrong.test" } });
      }

      return Response.json({
        sub: fault === "mismatch" ? "stranger" : "operator",
        email: "fixture@example.test",
        name: "Operator",
        email_verified: true,
      });
    }

    if (url !== issuer + "/token") {
      throw new Error("Unexpected endpoint");
    }

    const body = new URLSearchParams(await req.text());

    if (
      req.headers.get("authorization") !== "Basic " + btoa("interviewer:fixture") ||
      body.has("client_secret") ||
      body.get("redirect_uri") !== callback
    ) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }

    const idToken = await new SignJWT({
      nonce: fault === "nonce" ? "incorrect" : nonce,
    })
      .setProtectedHeader({ alg })
      .setSubject(fault === "sub" ? "stranger" : "operator")
      .setIssuer(fault === "issuer" || fault === "discovery" ? "https://wrong.test" : issuer)
      .setAudience(fault === "audience" ? "wrong" : "interviewer")
      .setIssuedAt()
      .setExpirationTime(fault === "expired" ? 1 : "5m")
      .sign(fault === "signature" ? (await generateKeyPair(alg)).privateKey : keys.privateKey);

    return Response.json({
      access_token: "fixture",
      token_type: "Bearer",
      scope: fault === "scope" ? "openid" : "openid profile email",
      id_token: fault === "missing" ? undefined : idToken,
    });
  });

  const start = await POST(
    new Request(origin + "/api/auth/sign-in/social", {
      method: "POST",
      headers: { Origin: origin, "content-type": "application/json" },
      body: JSON.stringify({ provider: "sidequest", callbackURL: "/", disableRedirect: true }),
    }),
  );

  expect(start.status).toBe(200);
  const url = new URL(z.object({ url: z.string() }).parse(await start.json()).url);
  expect(url.searchParams.get("redirect_uri")).toBe(callback);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("scope")?.split(" ").toSorted()).toEqual([
    "email",
    "openid",
    "profile",
  ]);
  nonce = z.string().min(1).parse(url.searchParams.get("nonce"));

  const response = await GET(
    new Request(callback + "?code=test&state=" + url.searchParams.get("state"), {
      headers: { Cookie: cookies(start) },
    }),
  );

  expect(profileRequested).toBe(["", "mismatch", "redirect"].includes(fault));

  return cookies(response);
}

config.AUTH_DB.exec(readFileSync(new URL("../migrations/0001_auth.sql", import.meta.url), "utf8"));

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  "issuer",
  "discovery",
  "audience",
  "expired",
  "signature",
  "scope",
  "nonce",
  "missing",
  "mismatch",
  "redirect",
  "ES256",
  "RS384",
  "sub",
])("cannot sign in with %s", async (fault) => {
  expect(await login(fault)).not.toContain("session_token");
});

it("checks current membership even for active sessions", async () => {
  expect(await authorize(config, new Headers())).toBe(401);
  const headers = new Headers({ cookie: await login() });
  expect(await authorize(config, headers)).toBe("operator");
  expect(await authorize({ ...config, INTERVIEWER_SUBS: "someone-else" }, headers)).toBe(403);
  expect(await authorize({ ...config, INTERVIEWER_SUBS: " , " }, headers)).toBe(503);
});

it("exposes no account-linking or password endpoints", async () => {
  expect(
    (await POST(new Request(origin + "/api/auth/link-social", { method: "POST" }))).status,
  ).toBe(404);
  expect(
    (await POST(new Request(origin + "/api/auth/sign-in/email", { method: "POST" }))).status,
  ).toBe(404);
});

it("invalidates the local session without an upstream logout", async () => {
  const headers = new Headers({
    cookie: await login(),
    origin,
    "content-type": "application/json",
  });

  const response = await POST(
    new Request(origin + "/api/auth/sign-out", { method: "POST", headers, body: "{}" }),
  );

  expect(response.ok).toBe(true);
  expect(await authorize(config, headers)).toBe(401);
});

it.each(["logout", "removal"])("revokes every tab and prevents reuse after %s", async (reason) => {
  const { POST: check } = await import("@/app/api/socket-check/route");
  const { POST: issue } = await import("@/app/api/session/route");

  const headers = new Headers({
    cookie: await login(),
    origin,
    "content-type": "application/json",
  });

  const start = () => issue(new Request(origin + "/api/session", { method: "POST", headers }));
  const tabs = await Promise.all([start(), start()]);

  const tickets = await Promise.all(
    tabs.map(
      async (response) => z.object({ token: z.string() }).parse(await response.json()).token,
    ),
  );

  const statuses = () =>
    Promise.all(
      tickets.map(
        async (token) =>
          (
            await check(
              new Request(origin + "/api/socket-check", {
                method: "POST",
                headers: { "X-Interview-Ticket": token },
              }),
            )
          ).status,
      ),
    );

  expect(await statuses()).toEqual([204, 204]);

  try {
    if (reason === "logout") {
      await POST(
        new Request(origin + "/api/auth/sign-out", { method: "POST", headers, body: "{}" }),
      );
    } else {
      config.INTERVIEWER_SUBS = "other";
    }

    expect(await statuses()).toEqual([401, 401]);
    expect((await start()).status).toBe(reason === "logout" ? 401 : 403);
  } finally {
    config.INTERVIEWER_SUBS = "other, operator";
  }
});
