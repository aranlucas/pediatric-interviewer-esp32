import { describe, expect, it } from "vitest";

import { interviewerLobbyKind, isAllowedWebOrigin, verifyWebToken } from "@/web-token";
import { createAccessToken } from "../../web/lib/server-auth";

const SECRET = "test-web-token-secret-that-is-long-enough";

const NOW = 1_800_000_000;

const ROOM = "web-0123456789abcdef0123456789abcdef";

const CROSS_RUNTIME_CONNECT_TOKEN =
  "eyJ2IjoxLCJzdWIiOiJ3ZWItMDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWYiLCJleHAiOjE4MDAwMDAwNjAsInNjb3BlIjoiY29ubmVjdCJ9.wxFQDOYnvGHheuHtQc9M_KbwtJI7PqLYy7gNcTfovLw";

describe("signed web tokens", () => {
  it("accepts the web token broker's deterministic compatibility fixture", async () => {
    await expect(
      verifyWebToken(CROSS_RUNTIME_CONNECT_TOKEN, SECRET, {
        now: NOW,
        scope: "connect",
        subject: ROOM,
      }),
    ).resolves.toEqual({
      v: 1,
      sub: ROOM,
      exp: NOW + 60,
      scope: "connect",
    });
  });

  it("rejects expired tokens", async () => {
    await expect(
      verifyWebToken(CROSS_RUNTIME_CONNECT_TOKEN, SECRET, { now: NOW + 60 }),
    ).resolves.toBeNull();
  });

  it("rejects tampered payloads and signatures", async () => {
    const changedToken = await createAccessToken(SECRET, {
      v: 1,
      sub: ROOM,
      exp: NOW + 90,
      scope: "connect",
    });

    const [payload, signature] = CROSS_RUNTIME_CONNECT_TOKEN.split(".");
    const [changedPayload] = changedToken.split(".");
    const tamperedPayload = `${changedPayload}.${signature}`;
    const tamperedSignature = `${payload}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;

    await expect(verifyWebToken(tamperedPayload, SECRET, { now: NOW })).resolves.toBeNull();
    await expect(verifyWebToken(tamperedSignature, SECRET, { now: NOW })).resolves.toBeNull();
  });

  it("enforces scope and subject constraints", async () => {
    await expect(
      verifyWebToken(CROSS_RUNTIME_CONNECT_TOKEN, SECRET, { now: NOW, scope: "proxy" }),
    ).resolves.toBeNull();
    await expect(
      verifyWebToken(CROSS_RUNTIME_CONNECT_TOKEN, SECRET, {
        now: NOW,
        scope: "connect",
        subject: "web-fedcba9876543210fedcba9876543210",
      }),
    ).resolves.toBeNull();
  });
});

describe("web origin and lobby boundaries", () => {
  it("allows only a configured serialized origin", () => {
    const configured = " https://oral-boards.example , http://localhost:3000 ";

    expect(isAllowedWebOrigin("https://oral-boards.example", configured)).toBe(true);
    expect(isAllowedWebOrigin("http://localhost:3000", configured)).toBe(true);
    expect(isAllowedWebOrigin("https://evil.example", configured)).toBe(false);
    expect(isAllowedWebOrigin(null, configured)).toBe(false);
    expect(isAllowedWebOrigin("https://oral-boards.example/path", configured)).toBe(false);
  });

  it("allows the exact Boards alias only alongside its configured production origin", () => {
    const production = "https://angry-cat-oral-boards.aranlucas.workers.dev";
    const alias = "https://boards-api.lucasarango.space";

    expect(isAllowedWebOrigin(alias, production)).toBe(true);
    expect(isAllowedWebOrigin(alias, "https://preview.example")).toBe(false);
    expect(isAllowedWebOrigin(alias + ".example", production)).toBe(false);
    expect(isAllowedWebOrigin("http://boards-api.lucasarango.space", production)).toBe(false);
  });

  it("accepts only the device and 32-hex web room formats", () => {
    expect(interviewerLobbyKind("esp32")).toBe("device");
    expect(interviewerLobbyKind("esp32-deadbeef")).toBe("device");
    expect(interviewerLobbyKind("web-0123456789abcdef0123456789abcdef")).toBe("web");
    expect(interviewerLobbyKind("web-01234567")).toBeNull();
    expect(interviewerLobbyKind("web-0123456789abcdef0123456789abcdeg")).toBeNull();
  });
});
