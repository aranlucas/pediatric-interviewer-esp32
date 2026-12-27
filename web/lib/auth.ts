import { betterAuth } from "better-auth";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { z } from "zod";
import { decodeJwt, decodeProtectedHeader } from "jose";

const providerId = "sidequest";
const scopes = ["openid", "profile", "email"];
const issuer = "https://auth.aranlucas.workers.dev/api/auth";

const production = "https://angry-cat-oral-boards.aranlucas.workers.dev";
const alias = "https://boards-api.lucasarango.space";

const SESSION_TTL_SECONDS = 86_400;

type Config = {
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

export function createAuth(env: Config, withProvider: boolean, request?: Request) {
  const allowed = subjects(env);

  if (
    !allowed.size ||
    !env.BETTER_AUTH_CLIENT_ID?.trim() ||
    !env.BETTER_AUTH_CLIENT_SECRET?.trim() ||
    !env.BETTER_AUTH_URL?.trim() ||
    !(env.BETTER_AUTH_SECRET?.trim().length >= 32)
  ) {
    throw new Error("Configure Better Auth credentials, URL and INTERVIEWER_SUBS");
  }

  // Session reads and local logout need no network access to the issuer.
  const auth = betterAuth({
    baseURL:
      env.BETTER_AUTH_URL === production && request && new URL(request.url).origin === alias
        ? alias
        : env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    // Without a database, the encrypted session cookie is the only session record.
    // Provider tokens are used once at sign-in, so they are not kept in a cookie.
    account: { storeAccountCookie: false, accountLinking: { enabled: false } },
    // Set only from the verified profile: the auth route exposes no endpoint that edits a user.
    user: { additionalFields: { sub: { type: "string", required: true } } },
    session: {
      expiresIn: SESSION_TTL_SECONDS,
      cookieCache: {
        enabled: true,
        strategy: "jwe",
        maxAge: SESSION_TTL_SECONDS,
        refreshCache: false,
      },
    },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    rateLimit: { enabled: false },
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
                mapProfileToUser: (info) => ({ sub: info.sub }),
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

export async function authorize(env: Config, headers: Headers) {
  try {
    const session = await createAuth(env, false).api.getSession({ headers });

    if (!session) {
      return 401;
    }

    return subjects(env).has(session.user.sub) ? session.user.sub : 403;
  } catch {
    return 503;
  }
}
