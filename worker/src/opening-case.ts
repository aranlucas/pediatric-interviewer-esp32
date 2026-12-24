import { z } from "zod";

import { difficultyInstruction, type InterviewDifficulty } from "./interview-config";
import { type InterviewTopic } from "./interview-content";
import { isValidOpeningCasePresentation } from "./gemini-live-protocol";
import { workerLog } from "./log";
import { structuredCompletion, type StructuredRequest } from "./zerorouter";

/** The candidate waits for the case, so ask ZeroRouter for a fast model. */
export const OPENING_CASE_MODEL = "auto:fast" as const;

const MAX_OPENING_CASE_RESPONSE_CHARACTERS = 4_000;

const MAX_OPENING_CASE_ATTEMPTS = 2;

const MIN_VIGNETTE_WORDS = 20;

const MAX_VIGNETTE_WORDS = 60;

const OPENING_CASE_TIMEOUT_MS = 20_000;

const openingCaseJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    vignette: {
      type: "string",
      description:
        "A 20 to 60 spoken-word synthetic pediatric dentistry presentation with no question, diagnosis, answer, readiness prompt, or introductory label.",
    },
  },
  required: ["vignette"],
} as const;

export function openingCaseRequest(
  topic: InterviewTopic,
  difficulty: InterviewDifficulty,
): StructuredRequest {
  return {
    model: OPENING_CASE_MODEL,
    system:
      "Generate one synthetic pediatric dentistry oral-board opening vignette. " +
      "This is educational simulation content, not patient-specific medical advice. " +
      "Follow the requested domain boundary exactly and return only the schema-constrained JSON.",
    user:
      `Domain: ${topic.label}\n\n` +
      `Objectives: ${topic.objectives}\n\n` +
      `Case boundary: ${topic.caseScope}\n\n` +
      `Difficulty: ${difficulty}. ${difficultyInstruction(difficulty)}\n\n` +
      `Write ${MIN_VIGNETTE_WORDS} to ${MAX_VIGNETTE_WORDS} spoken words. ` +
      "Start with the child's age and presenting situation. Include only facts a candidate would reasonably receive at presentation. " +
      "Do not reveal the diagnosis, hidden findings, ideal plan, or answer. Do not ask a question. " +
      'Do not include "Here is your case" or "Are you ready to begin"; the runtime adds the case introduction and intentionally has no readiness gate.',
    schema: openingCaseJsonSchema,
    // Leaves room for reasoning tokens, which count against the limit on some models.
    maxTokens: 2_048,
    timeoutMs: OPENING_CASE_TIMEOUT_MS,
  };
}

function wordCount(value: string): number {
  return value.split(/\s+/u).filter(Boolean).length;
}

/**
 * Converts the structured response into the exact runtime-owned opening.
 * Schema conformance is not semantic validation, so every safety and product
 * boundary is checked again before the text can enter Durable Object state.
 */
export function parseOpeningCaseResponse(outputText: string): string {
  if (!outputText || outputText.length > MAX_OPENING_CASE_RESPONSE_CHARACTERS) {
    throw new Error("Opening case returned an empty or oversized response.");
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(outputText);
  } catch {
    throw new Error("Opening case returned invalid JSON.");
  }

  const result = z.object({ vignette: z.string() }).safeParse(parsed);

  if (!result.success) {
    throw new Error("Opening case omitted the vignette.");
  }

  const rawVignette = result.data.vignette;

  const vignette = rawVignette
    .replaceAll(/\s+/gu, " ")
    .trim()
    .replace(/^here is your case(?:[.:,])?\s*/iu, "")
    .trim();

  const words = wordCount(vignette);

  if (
    words < MIN_VIGNETTE_WORDS ||
    words > MAX_VIGNETTE_WORDS ||
    vignette.includes("?") ||
    /\bare you ready to begin\b/iu.test(vignette)
  ) {
    throw new Error("Opening case violated the spoken vignette boundary.");
  }

  const casePresentation = `Here is your case. ${vignette}`;

  if (!isValidOpeningCasePresentation(casePresentation)) {
    throw new Error("Opening case failed runtime validation.");
  }

  return casePresentation;
}

export async function generateOpeningCase(
  apiKey: string,
  topic: InterviewTopic,
  difficulty: InterviewDifficulty,
): Promise<string> {
  if (!apiKey.trim()) {
    throw new Error("ZEROROUTER_API_KEY is not configured.");
  }

  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_OPENING_CASE_ATTEMPTS; attempt += 1) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- retry only after the previous request or validation has failed
      const text = await structuredCompletion(
        apiKey,
        openingCaseRequest(topic, difficulty),
        "opening case",
      );

      return parseOpeningCaseResponse(text);
    } catch (error) {
      lastError = error;
      workerLog("warn", "opening_case_retry", {
        attempt,
        reason: error instanceof Error ? error.message.slice(0, 160) : "unknown failure",
      });
    }
  }

  throw new Error("Could not generate a valid opening case.", { cause: lastError });
}
