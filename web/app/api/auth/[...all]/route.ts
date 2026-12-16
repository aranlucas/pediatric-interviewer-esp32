import { getCloudflareContext } from "@opennextjs/cloudflare";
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
    const { env } = await getCloudflareContext({ async: true });

    return await createAuth(env, !logout).handler(request);
  } catch {
    return denied(503);
  }
}

export { handle as GET, handle as POST };
