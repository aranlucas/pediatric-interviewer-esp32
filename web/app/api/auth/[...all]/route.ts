import { workerContext } from "@/lib/worker-context";
import { createAuth } from "@/lib/auth";
import { denied } from "@/lib/access";

async function handle(request: Request) {
  const path = new URL(request.url).pathname;
  const logout = path === "/api/auth/sign-out";

  if (
    request.method === "GET"
      ? path !== "/api/auth/callback/sidequest"
      : !logout && path !== "/api/auth/sign-in/social"
  ) {
    return new Response(null, { status: 404 });
  }

  try {
    const { env } = await workerContext();

    if (path === "/api/auth/sign-in/social") {
      const key = `sign-in:${request.headers.get("CF-Connecting-IP") ?? "local"}`;
      const { success } = await env.SESSION_RATE_LIMITER.limit({ key });

      if (!success) {
        return new Response(null, { status: 429 });
      }
    }

    return await createAuth(env, !logout, request).handler(request);
  } catch {
    return denied(503);
  }
}

export { handle as GET, handle as POST };
