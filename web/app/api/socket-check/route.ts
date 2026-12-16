import { getCloudflareContext } from "@opennextjs/cloudflare";
import { sessionActive } from "@/lib/auth";
import { verifyAccessToken } from "@/lib/server-auth";

// The interviewer enforces ticket expiry at upgrade. Thereafter this signed
// reference identifies a live local session only and grants no room access.
export async function POST(request: Request) {
  const { env } = await getCloudflareContext({ async: true });

  const ticket = await verifyAccessToken(
    request.headers.get("X-Interview-Ticket"),
    env.WEB_TOKEN_SECRET,
    "connect",
    0,
  );

  const active = ticket?.sid && (await sessionActive(env, ticket.sid));

  return new Response(null, {
    status: active ? 204 : 401,
    headers: { "Cache-Control": "no-store" },
  });
}
