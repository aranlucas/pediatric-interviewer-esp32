import { workerContext } from "@/lib/worker-context";
import { subjects } from "@/lib/auth";
import { verifyAccessToken } from "@/lib/server-auth";

// The interviewer enforces ticket expiry at upgrade. Thereafter this signed
// reference only identifies who connected, so removal from the allowlist ends
// the interview. Sign-out cannot: the session exists only in the browser.
export async function POST(request: Request) {
  const { env } = await workerContext();

  const ticket = await verifyAccessToken(
    request.headers.get("X-Interview-Ticket"),
    env.WEB_TOKEN_SECRET,
    "connect",
    0,
  );

  const active = ticket?.owner && subjects(env).has(ticket.owner);

  return new Response(null, {
    status: active ? 204 : 401,
    headers: { "Cache-Control": "no-store" },
  });
}
