import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { ReportRematch } from "@/components/report-rematch";
import { rematchFor } from "@/lib/rematch";

it("withholds original answers and later findings until their turn and clears each draft", () => {
  const practice = rematchFor({
    casePresentation: "Same case",
    evaluation: {
      exchanges: [
        {
          question: "First prompt",
          answer: "First attempt",
          feedback: "Original comments",
          followUps: [{ question: "Follow-up", answer: "Second attempt" }],
          caseInformation: [{ afterReplies: 1, response: "New finding" }],
        },
      ],
    },
  });

  if (!practice) {
    throw new Error("Expected a playable case");
  }

  render(<ReportRematch {...practice} />);
  expect(screen.getByText("Same case")).toBeTruthy();
  expect(screen.queryByText("First attempt")).toBeNull();
  expect(screen.queryByText("New finding")).toBeNull();
  const answer = screen.getByRole("textbox");
  fireEvent.change(answer, { target: { value: "Revised answer" } });
  fireEvent.click(screen.getByText("Compare answers"));
  expect(screen.getByText("First attempt")).toBeTruthy();
  expect(screen.getByText("Revised answer")).toBeTruthy();
  expect(screen.queryByText("Original comments")).toBeNull();
  fireEvent.click(screen.getByText("Next prompt"));
  expect(screen.getByText("New finding")).toBeTruthy();
  expect(screen.queryByText("Second attempt")).toBeNull();
  expect(screen.getByRole("textbox")).toHaveProperty("value", "");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Another try" } });
  fireEvent.click(screen.getByText("Compare answers"));
  expect(screen.getByText("Original comments")).toBeTruthy();
  fireEvent.click(screen.getByText("Practice again"));
  expect(screen.queryByText("First attempt")).toBeNull();
});

it("does not invent a vignette for legacy or incomplete reports", () => {
  expect(
    rematchFor({ evaluation: { exchanges: [{ question: "Q", answer: "A" }] } }),
  ).toBeUndefined();
  expect(rematchFor({ casePresentation: "Case", evaluation: { exchanges: [] } })).toBeUndefined();
});

it("starts at a chosen reviewed prompt with a fresh draft and the matching comparison", () => {
  const practice = rematchFor({
    casePresentation: "Same case",
    evaluation: {
      exchanges: [
        { question: "First prompt", answer: "First attempt" },
        { question: "Second prompt", answer: "Second attempt", feedback: "Explain your choice" },
      ],
    },
  });

  if (!practice) {
    throw new Error("Expected a playable case");
  }

  render(<ReportRematch {...practice} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Unfinished draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Choose a prompt" }));
  expect(screen.getByRole("list").textContent).toContain("Explain your choice");
  expect(screen.queryByText("Second attempt")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Practice prompt 2" }));
  expect(screen.getByRole("heading", { name: "Second prompt" })).toBeTruthy();
  expect(screen.queryByRole("list")).toBeNull();
  expect(screen.getByRole("textbox")).toHaveProperty("value", "");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "A new explanation" } });
  fireEvent.click(screen.getByText("Compare answers"));
  expect(screen.getByText("Second attempt")).toBeTruthy();
  expect(screen.getByText("Explain your choice")).toBeTruthy();
});
