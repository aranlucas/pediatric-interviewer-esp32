import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("secure setup failure can be retried into a configurable interview", async ({
  app,
  browser,
  screen,
}) => {
  let available = false;
  await browser.route("**/api/session", async (route) => {
    await route.fulfill(
      available
        ? {
            json: {
              room: "web-0123456789abcdef0123456789abcdef",
              token: "ci-fixture-not-a-real-credential",
              expiresAt: Date.now() + 120_000,
            },
          }
        : { status: 503, json: { error: "session_auth_not_configured" } },
    );
  });
  // The fixture host is loopback; no production agent or model is contacted.
  await app.open("/");
  await expect(screen.getByRole("heading", "Secure connection unavailable")).toBeVisible();
  await expect(
    screen.getByRole("main", "Angry Cat connection error").getByRole("alert"),
  ).toContainText("Secure interviewer setup is unavailable");
  available = true;
  await screen.getByRole("button", "Retry connection").click();
  await expect(screen.getByRole("complementary", "Study topics")).toBeVisible();
  await expect(screen.getByRole("heading", "Secure connection unavailable")).toBeHidden();
  await expect(screen.getByRole("combobox", "Questions")).toHaveValue("6");
  await screen.getByRole("combobox", "Questions").selectOption("3");
  await expect(screen.getByRole("combobox", "Questions")).toHaveValue("3");
  await screen.getByRole("link", "Privacy and data use").click();
  await expect(screen.getByRole("heading", "Privacy and data use")).toBeVisible();
  await expect(screen.getByRole("main")).toContainText("Do not enter protected health information");
  await screen.getByRole("link", "Back to the interviewer").click();
  await expect(screen.getByRole("complementary", "Study topics")).toBeVisible();
});

test("the built Worker enforces session and report boundaries", async ({ app }) => {
  const session = await fetch(`${app.baseUrl}/api/session`, {
    method: "POST",
    headers: { Origin: "https://other.example" },
  });

  expect(session.status).toBe(403);
  expect(await session.json()).toEqual({ error: "origin_not_allowed" });

  const socket = await fetch(`${app.baseUrl}/api/socket-check`, { method: "POST" });
  expect(socket.status).toBe(401);
  expect(socket.headers.get("cache-control")).toContain("no-store");

  const reports = await fetch(`${app.baseUrl}/reports`);
  expect(reports.status).toBe(200);
  expect(reports.headers.get("cache-control")).toContain("no-store");
  expect(reports.headers.get("x-frame-options")).toBe("DENY");
  expect(reports.headers.get("content-security-policy")).toContain("ws://127.0.0.1:8787");
  await reports.body?.cancel();
});

test("a typed interview recovers its review after a socket restart", async ({
  app,
  browser,
  screen,
}) => {
  const room = "web-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  let sessions = 0;
  await browser.route("**/api/session*", async (route) => {
    sessions += 1;
    await route.fulfill({
      json: { room, token: `fixture-session-${sessions}`, expiresAt: Date.now() + 120_000 },
    });
  });
  await app.open("/");
  await screen.getByRole("button", "Start 6-question interview").click();
  await expect(screen.getByRole("heading", "How would you introduce the visit?")).toBeVisible();
  await screen.getByRole("textbox", "Type your answer").fill("I would ask about their interests.");
  await screen.getByRole("button", "Send answer").click();
  await expect(screen.getByRole("complementary", "Interview review")).toContainText(
    "Reviewed answer: I would ask about their interests.",
  );
  expect(sessions).toBe(2);
});
