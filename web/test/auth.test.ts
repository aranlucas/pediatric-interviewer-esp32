import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { afterEach, it, expect, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { z } from "zod";
import { GET, POST } from "@/app/api/auth/[...all]/route";
import { authorize } from "@/lib/auth";

const origin = "https://example.test";
const issuer = "https://auth.aranlucas.workers.dev/api/auth";
const callback = origin + "/api/auth/callback/sidequest";

const config = {
  AUTH_DB: new DatabaseSync(":memory:"),
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_CLIENT_ID: "interviewer",
  BETTER_AUTH_CLIENT_SECRET: "fixture",
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  INTERVIEWER_SUBS: "other, operator",
};

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: config }) }));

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
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url === issuer + "/.well-known/openid-configuration") {
      return Response.json({
        issuer: fault === "discovery" ? "https://wrong.test" : issuer,
        authorization_endpoint: issuer + "/authorize",
        userinfo_endpoint: issuer + "/userinfo",
        token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/jwks",
        id_token_signing_alg_values_supported: [alg],
      });
    }

    if (url === issuer + "/jwks") {
      return Response.json({ keys: [await exportJWK(keys.publicKey)] });
    }

    if (url === issuer + "/userinfo") {
      profileRequested = true;

      return Response.json({
        sub: "operator",
        email: "fixture@example.test",
        name: "Operator",
        email_verified: true,
      });
    }

    if (url !== issuer + "/token") {
      throw new Error("Unexpected endpoint");
    }

    const idToken = await new SignJWT({
      nonce: fault === "nonce" ? "incorrect" : nonce,
      email: "fixture@example.test",
      name: "Operator",
      email_verified: true,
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

  expect(profileRequested).toBe(false);

  return cookies(response);
}

config.AUTH_DB.exec(readFileSync("migrations/0001_auth.sql", "utf8"));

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
