import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { loopbackOnly } from "../../shared/test/loopback-only";

// The verify skill's servers must not reach the real sign-in service or the paid model.
const server = createServer((request, response) => {
  const target = { "/out": "https://outside.invalid/", "/in": "/end" }[request.url ?? ""];

  if (target) {
    response.writeHead(302, { Location: target });
  }

  response.end(request.url);
});

let origin = "";
const { fetch: realFetch, WebSocket: RealWebSocket } = globalThis;

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = z.object({ port: z.number() }).parse(server.address());
  origin = `http://127.0.0.1:${port}`;
});

afterAll(() => server.close());

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  loopbackOnly("fonts.invalid");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.WebSocket = RealWebSocket;
  vi.restoreAllMocks();
});

const refused = "verify: refused a call to https://outside.invalid";

it("refuses another host, also behind a redirect, without printing the path", async () => {
  await expect(fetch("https://outside.invalid/?token=secret")).rejects.toThrow(refused);
  await expect(fetch(`${origin}/out`)).rejects.toThrow(refused);
  expect(vi.mocked(console.error).mock.calls).toEqual([[refused], [refused]]);
});

it("refuses a socket to another host", () => {
  expect(() => new WebSocket("wss://outside.invalid/")).toThrow("wss://outside.invalid");
});

it("is not fooled by a host that only looks local", async () => {
  await expect(fetch("http://localhost.outside.invalid/")).rejects.toThrow("refused");
  await expect(fetch("http://127.0.0.1.outside.invalid/")).rejects.toThrow("refused");
});

it("follows a local redirect, and leaves a manual one to the caller", async () => {
  expect(await (await fetch(`${origin}/in`)).text()).toBe("/end");
  expect((await fetch(`${origin}/in`, { redirect: "manual" })).status).toBe(302);
});

it("lets an allowed host through to the real fetch", async () => {
  await expect(fetch("https://fonts.invalid/")).rejects.toThrow("fetch failed");
});
