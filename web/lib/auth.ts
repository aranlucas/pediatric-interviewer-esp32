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
});

const profile = z.object({
  sub: z.string().min(1),
  email: z.string().min(1).nullish(),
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
                authentication: "basic",
                discoveryUrl: issuer + "/.well-known/openid-configuration",
                scopes,
                pkce: true,
                requireIdTokenVerification: true,
                disableProviderLogout: true,
                // genericOAuth verifies the ID token and nonce before invoking this hook.
                async getUserInfo(tokens) {
                  if (
                    !tokens.accessToken ||
                    !tokens.idToken ||
                    decodeProtectedHeader(tokens.idToken).alg !== "RS256" ||
                    !scopes.every((scope) => tokens.scopes?.includes(scope))
                  ) {
                    return null;
                  }

                  const result = identity.safeParse(decodeJwt(tokens.idToken));

                  if (!result.success || !allowed.has(result.data.sub)) {
                    return null;
                  }

                  const response = await fetch(issuer + "/oauth2/userinfo", {
                    headers: { Authorization: "Bearer " + tokens.accessToken },
                    // Workers reject "error"; "manual" leaves a redirect as a failed response.
                    redirect: "manual",
                    signal: AbortSignal.timeout(5000),
                  });

                  if (!response.ok) {
                    return null;
                  }

                  const info = profile.safeParse(await response.json());

                  if (!info.success || info.data.sub !== result.data.sub) {
                    return null;
                  }

                  const { sub, email, name, email_verified: verified } = info.data;

                  return {
                    id: sub,
                    sub,
                    email: email ?? sub + "@users.sidequest.invalid",
                    emailVerified: Boolean(email && verified),
                    name: name ?? sub,
                  };
                },
              },
            ],
          }),
        ]
      : [],
  });

  return auth;
}

export async function authorizedSession(env: Config, headers: Headers) {
  try {
    const auth = createAuth(env, false);
    const session = await auth.api.getSession({ headers });

    if (!session) {
      return 401;
    }

    const accounts = await auth.api.listUserAccounts({ headers });
    const sub = accounts.find((account) => account.providerId === providerId)?.accountId;

    return sub && subjects(env).has(sub) ? { sub, sid: session.session.id } : 403;
  } catch {
    return 503;
  }
}

export async function authorize(env: Config, headers: Headers) {
  const session = await authorizedSession(env, headers);

  return session instanceof Object ? session.sub : session;
}

const liveSession = z.object({ userId: z.string(), expiresAt: z.coerce.date() });
const linkedAccount = z.object({ accountId: z.string() });

export async function sessionActive(env: Config, sid: string) {
  const { adapter } = await createAuth(env, false).$context;

  const session = liveSession.safeParse(
    await adapter.findOne({ model: "session", where: [{ field: "id", value: sid }] }),
  );

  if (!session.success || session.data.expiresAt.getTime() <= Date.now()) {
    return false;
  }

  const account = linkedAccount.safeParse(
    await adapter.findOne({
      model: "account",
      where: [
        { field: "userId", value: session.data.userId },
        { field: "providerId", value: providerId },
      ],
    }),
  );

  return account.success && subjects(env).has(account.data.accountId);
}
