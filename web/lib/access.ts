import { getCloudflareContext } from "@opennextjs/cloudflare";
import { authorize, authorizedSession } from "./auth";

export async function principal(headers: Headers) {
  try {
    const { env } = await getCloudflareContext({ async: true });

    return await authorize(env, headers);
  } catch {
    return 503;
  }
}

export function denied(status: number) {
  return Response.json(
    {
      error:
        status === 503
          ? "shared_auth_not_configured_or_unavailable"
          : status === 401
            ? "sign_in_required"
            : "access_denied",
    },
    { status, headers: { "Cache-Control": "private, no-store" } },
  );
}

export function isDenied(value: string | number): value is number {
  return Number.isInteger(value);
}

export async function socketSession(headers: Headers) {
  try {
    const { env } = await getCloudflareContext({ async: true });

    return await authorizedSession(env, headers);
  } catch {
    return 503;
  }
}
