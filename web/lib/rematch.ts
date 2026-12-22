import type { JsonRecord } from "./reports";
import { z } from "zod";

const text = z.string().trim().min(1);
const reply = z.object({ question: text, answer: text });
const finding = z.object({ response: text, afterReplies: z.number().int().nonnegative() });

const exchange = reply.extend({
  followUps: z.array(reply).default([]),
  caseInformation: z.array(finding).default([]),
  feedback: text.optional(),
  idealResponse: text.optional(),
});

const snapshot = z.object({
  casePresentation: text,
  evaluation: z.object({ exchanges: z.array(exchange).min(1) }),
});

export function rematchFor(value: JsonRecord) {
  const parsed = snapshot.safeParse(value);

  if (!parsed.success) {
    return undefined;
  }

  const { casePresentation, evaluation } = parsed.data;

  const turns = evaluation.exchanges.flatMap((item) => {
    const replies = [item, ...item.followUps];

    return replies.map(({ question, answer }, index) => ({
      question,
      answer,
      findings: item.caseInformation
        .filter((info) => info.afterReplies === index)
        .map((info) => info.response),
      extra: item.caseInformation
        .filter((info) => index === replies.length - 1 && info.afterReplies >= replies.length)
        .map((info) => info.response),
      feedback: index === replies.length - 1 ? item.feedback : undefined,
      idealResponse: index === replies.length - 1 ? item.idealResponse : undefined,
    }));
  });

  return { casePresentation, turns };
}

export type Rematch = NonNullable<ReturnType<typeof rematchFor>>;
