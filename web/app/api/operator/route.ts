import { getCloudflareContext } from "@opennextjs/cloudflare";
import { isDenied, principal, denied } from "@/lib/access";
import { createAccessToken, isReportId } from "@/lib/server-auth";

async function handle(request: Request) {
  const user = await principal(request.headers);

  if (isDenied(user)) {
    return denied(user);
  }

  const { env } = await getCloudflareContext({ async: true });

  if (!env.OPERATOR_SUBS?.split(",").some((sub) => sub.trim() === user)) {
    return denied(403);
  }

  if (!env.INTERVIEWER_SERVICE || !(env.WEB_TOKEN_SECRET?.trim().length >= 32)) {
    return denied(503);
  }

  const url = new URL(request.url);
  const recover = request.method === "POST";

  if (recover && request.headers.get("Origin") !== url.origin) {
    return denied(403);
  }

  const target = recover
    ? request.headers.get("X-Durable-Object-Id")
    : url.searchParams.get("artifact");

  if (
    !target ||
    (recover
      ? !/^[0-9a-f]{64}$/iu.test(target)
      : !isReportId(target.slice(0, 36)) ||
        ![".json", ".md", "-cheatsheet.md"].includes(target.slice(36)))
  ) {
    return new Response(null, { status: 400 });
  }

  const token = await createAccessToken(env.WEB_TOKEN_SECRET, {
    v: 1,
    scope: recover ? "recover" : "operator",
    sub: target,
    exp: Math.floor(Date.now() / 1000) + 30,
  });

  const headers = new Headers({ Authorization: "Bearer " + token });

  if (recover) {
    headers.set("X-Durable-Object-Id", target);
  }

  url.pathname = recover ? "/interviewer/recover-report" : "/interviewer/reports/" + target;
  url.search = "";

  const response = await env.INTERVIEWER_SERVICE.fetch(
    new Request(url, { method: request.method, headers }),
  );

  const result = new Response(response.body, response);
  result.headers.set("Cache-Control", "private, no-store");

  return result;
}

export { handle as GET, handle as POST };
