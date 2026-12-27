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

const config = {
  WEB_TOKEN_SECRET: crypto.randomUUID(),
  SESSION_RATE_LIMITER: { limit: vi.fn(() => Promise.resolve({ success: true })) },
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
async function login(fault = "", abandonFirst = false, base = origin) {
  const callback = base + "/api/auth/callback/sidequest";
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
    new Request(base + "/api/auth/sign-in/social", {
      method: "POST",
      headers: { Origin: base, "content-type": "application/json" },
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

  const complete = () =>
    GET(
      new Request(callback + "?code=test&state=" + url.searchParams.get("state"), {
        headers: { Cookie: cookies(start) },
      }),
    );

  if (abandonFirst) {
    await complete();
  }

  const response = await complete();

  expect(profileRequested).toBe(["", "mismatch", "redirect"].includes(fault));

  return cookies(response);
}

afterEach(() => {
  vi.useRealTimers();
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

it("exchanges the code on the custom host that started sign-in", async () => {
  const cookie = await login("", false, "https://boards-api.lucasarango.space");
  expect(await authorize(config, new Headers({ cookie }))).toBe("operator");
});

it("checks current membership even for active sessions", async () => {
  expect(await authorize(config, new Headers())).toBe(401);
  const headers = new Headers({ cookie: await login() });
  expect(await authorize(config, headers)).toBe("operator");
  expect(await authorize({ ...config, INTERVIEWER_SUBS: "someone-else" }, headers)).toBe(403);
  expect(await authorize({ ...config, INTERVIEWER_SUBS: " , " }, headers)).toBe(503);
});

// A second click on Auth's Allow button cancels the first callback before the
// browser sees its response, so the browser repeats it with the same cookies.
it("signs in when the browser abandons the first callback", async () => {
  const headers = new Headers({ cookie: await login("", true) });
  expect(await authorize(config, headers)).toBe("operator");
});

it("ends the browser session a day after sign-in", async () => {
  const headers = new Headers({ cookie: await login() });
  const signedIn = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(signedIn + 23 * 3_600_000);
  expect(await authorize(config, headers)).toBe("operator");
  vi.setSystemTime(signedIn + 25 * 3_600_000);
  expect(await authorize(config, headers)).toBe(401);
});

it("keeps provider tokens out of the browser", async () => {
  expect(await login()).not.toContain("account_data");
});

it("limits sign-in attempts by address", async () => {
  config.SESSION_RATE_LIMITER.limit.mockResolvedValueOnce({ success: false });

  const response = await POST(
    new Request(origin + "/api/auth/sign-in/social", {
      method: "POST",
      headers: { "CF-Connecting-IP": "192.0.2.1" },
    }),
  );

  expect(response.status).toBe(429);
  expect(config.SESSION_RATE_LIMITER.limit).toHaveBeenLastCalledWith({ key: "sign-in:192.0.2.1" });
});

it("exposes no account-linking, password or profile-editing endpoints", async () => {
  expect(
    (await POST(new Request(origin + "/api/auth/update-user", { method: "POST" }))).status,
  ).toBe(404);
  expect(
    (await POST(new Request(origin + "/api/auth/link-social", { method: "POST" }))).status,
  ).toBe(404);
  expect(
    (await POST(new Request(origin + "/api/auth/sign-in/email", { method: "POST" }))).status,
  ).toBe(404);
});

it("clears the browser session without an upstream logout", async () => {
  const headers = new Headers({
    cookie: await login(),
    origin,
    "content-type": "application/json",
  });

  const response = await POST(
    new Request(origin + "/api/auth/sign-out", { method: "POST", headers, body: "{}" }),
  );

  expect(response.ok).toBe(true);

  const cleared = response.headers
    .getSetCookie()
    .filter((value) => /; Max-Age=0(;|$)/u.test(value));

  for (const name of ["session_token", "session_data"]) {
    expect(cleared.some((value) => value.split("=")[0]?.endsWith(name))).toBe(true);
  }
});

it("ends every tab and prevents reuse after removal from the allowlist", async () => {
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
    config.INTERVIEWER_SUBS = "other";
    expect(await statuses()).toEqual([401, 401]);
    expect((await start()).status).toBe(403);
  } finally {
    config.INTERVIEWER_SUBS = "other, operator";
  }
});
