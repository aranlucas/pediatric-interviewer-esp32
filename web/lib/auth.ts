import { betterAuth } from "better-auth";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { z } from "zod";
import { decodeJwt, decodeProtectedHeader } from "jose";
import type { DatabaseSync } from "node:sqlite";

const providerId = "sidequest";
const scopes = ["openid", "profile", "email"];
const issuer = "https://auth.aranlucas.workers.dev/api/auth";

type Config = {
  AUTH_DB: D1Database | DatabaseSync;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_CLIENT_ID: string;
  BETTER_AUTH_CLIENT_SECRET: string;
  BETTER_AUTH_SECRET: string;
  INTERVIEWER_SUBS: string;
};

const identity = z.object({
  iss: z.literal(issuer),
  sub: z.string().min(1),
  exp: z.number(),
  email: z.string().min(1),
  email_verified: z.boolean().optional(),
  name: z.string().nullish(),
});

export function subjects(env: Config) {
  return new Set(
    env.INTERVIEWER_SUBS?.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function createAuth(env: Config, withProvider: boolean) {
  const allowed = subjects(env);

  if (
    !env.AUTH_DB ||
    !allowed.size ||
    !env.BETTER_AUTH_CLIENT_ID?.trim() ||
    !env.BETTER_AUTH_CLIENT_SECRET?.trim() ||
    !env.BETTER_AUTH_URL?.trim() ||
    !(env.BETTER_AUTH_SECRET?.trim().length >= 32)
  ) {
    throw new Error("Configure AUTH_DB, Better Auth credentials, URL and INTERVIEWER_SUBS");
  }

  // Session reads and local logout need no network access to the issuer.
  const auth = betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: env.AUTH_DB,
    account: { encryptOAuthTokens: true, accountLinking: { enabled: false } },
    session: { expiresIn: 86400, disableSessionRefresh: true },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    rateLimit: { enabled: withProvider, storage: "database" },
    plugins: withProvider
      ? [
          genericOAuth({
            config: [
              {
                providerId,
                clientId: env.BETTER_AUTH_CLIENT_ID,
                clientSecret: env.BETTER_AUTH_CLIENT_SECRET,
                tokenEndpointAuth: { method: "client_secret_post" },
                discoveryUrl: issuer + "/.well-known/openid-configuration",
                scopes,
                pkce: true,
                requireIdTokenVerification: true,
                disableProviderLogout: true,
                // genericOAuth verifies the ID token and nonce before invoking this hook.
                getUserInfo(tokens) {
                  if (
                    !tokens.idToken ||
                    decodeProtectedHeader(tokens.idToken).alg !== "RS256" ||
                    !scopes.every((scope) => tokens.scopes?.includes(scope))
                  ) {
                    return Promise.resolve(null);
                  }

                  const result = identity.safeParse(decodeJwt(tokens.idToken));

                  if (!result.success || !allowed.has(result.data.sub)) {
                    return Promise.resolve(null);
                  }

                  const claims = result.data;

                  return Promise.resolve({
                    id: claims.sub,
                    sub: claims.sub,
                    email: claims.email,
                    emailVerified: claims.email_verified === true,
                    name: claims.name ?? claims.sub,
                  });
                },
              },
            ],
          }),
        ]
      : [],
  });

  return auth;
}

export async function authorize(env: Config, headers: Headers) {
  try {
    const auth = createAuth(env, false);
    const session = await auth.api.getSession({ headers });

    if (!session) {
      return 401;
    }

    const accounts = await auth.api.listUserAccounts({ headers });
    const sub = accounts.find((account) => account.providerId === providerId)?.accountId;

    return sub && subjects(env).has(sub) ? sub : 403;
  } catch {
    return 503;
  }
}
