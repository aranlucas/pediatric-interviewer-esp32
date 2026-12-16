import type * as Access from "@/lib/access";
import { expect, it, vi } from "vitest";
import { POST, GET } from "@/app/api/operator/route";
import { principal } from "@/lib/access";
import { verifyAccessToken } from "@/lib/server-auth";

vi.mock("@/lib/access", async (importOriginal) => ({
  ...(await importOriginal<typeof Access>()),
  principal: vi.fn(),
}));

const env = {
  OPERATOR_SUBS: "admin",
  WEB_TOKEN_SECRET: crypto.randomUUID(),
  INTERVIEWER_SERVICE: {
    fetch: vi.fn((_request: Request) => Promise.resolve(new Response("fixture"))),
  },
};

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env }) }));

const origin = "https://test.example";
const id = "a".repeat(64);
const artifact = crypto.randomUUID() + ".md";
const get = () => GET(new Request(origin + "/api/operator?artifact=" + artifact));

const recover = (source = origin) =>
  POST(
    new Request(origin + "/api/operator", {
      method: "POST",
      headers: { origin: source, "X-Durable-Object-Id": id },
    }),
  );

it.each([401, 403, 503, "trainee"] as const)(
  "blocks %s before operator service access",
  async (user) => {
    vi.mocked(principal).mockResolvedValue(user);

    for (const res of [await get(), await recover()]) {
      expect(res.status).toBe(user === "trainee" ? 403 : user);
    }

    expect(env.INTERVIEWER_SERVICE.fetch).not.toHaveBeenCalled();
  },
);

it.each([
  [get, "operator", artifact],
  [recover, "recover", id],
] as const)("binds each operator request to its target and action", async (request, scope, sub) => {
  vi.mocked(principal).mockResolvedValue("admin");
  expect((await recover("https://other.example")).status).toBe(403);
  const res = await request();
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");

  const token = env.INTERVIEWER_SERVICE.fetch.mock.lastCall?.[0].headers
    .get("authorization")
    ?.slice(7);

  await expect(verifyAccessToken(token, env.WEB_TOKEN_SECRET, scope)).resolves.toMatchObject({
    sub,
  });
});
