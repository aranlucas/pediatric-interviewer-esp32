import { z } from "zod";

import { workerLog } from "./log";

const ZEROROUTER_BASE_URL = "https://router.lucasarango.space/v1";

// A provider request must never keep a Durable Object pinned indefinitely.
// The structured responses are deliberately small; rejecting an unexpectedly
// large body also prevents a malformed upstream response from exhausting the
// isolate before Zod gets a chance to validate it. ZeroRouter itself spends up
// to 45 seconds failing over between providers.
const COMPLETION_TIMEOUT_MS = 60_000;

const LIVE_TOKEN_TIMEOUT_MS = 10_000;

const MAX_RESPONSE_BYTES = 1_000_000;

export class ProviderHttpError extends Error {
  constructor(
    operation: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(`ZeroRouter ${operation} failed with HTTP ${status}.`);
    this.name = "ProviderHttpError";
  }
}

async function readBoundedResponse(response: Response): Promise<string> {
  const declaredLength = Number(response.headers.get("Content-Length"));

  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    response.body?.cancel().catch(() => undefined);
    throw new Error(`Provider response exceeded ${MAX_RESPONSE_BYTES} bytes.`);
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";

  try {
    while (true) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- stream reads must retain ordering and enforce the byte limit before reading again
      const result = await reader.read();

      if (result.done) {
        break;
      }

      const value: unknown = result.value;

      if (!(value instanceof Uint8Array)) {
        throw new TypeError("Response stream returned a non-binary chunk.");
      }

      received += value.byteLength;

      if (received > MAX_RESPONSE_BYTES) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- cancel the oversized stream before rejecting and releasing its reader
        await reader.cancel("response too large").catch(() => undefined);
        throw new Error(`Provider response exceeded ${MAX_RESPONSE_BYTES} bytes.`);
      }

      text += decoder.decode(value, { stream: true });
    }

    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

type ChatCompletionRequest = {
  model: string;
  messages: { role: "system" | "user"; content: string }[];
  max_tokens: number;
  response_format: {
    type: "json_schema";
    json_schema: { name: string; strict: true; schema: object };
  };
};

type SpeechRequest = { model: string; input: string; voice: string; response_format: "pcm" };

type LiveTokenRequest = { model: string };

type LiveOffer = { model: string; sdp: string; instructions: string };

type ZeroRouterRequest = ChatCompletionRequest | SpeechRequest | LiveTokenRequest | LiveOffer;

/** Posts to ZeroRouter and returns only successful responses. Error bodies are never read or logged. */
export async function zeroRouterPost(
  apiKey: string,
  path: string,
  body: ZeroRouterRequest,
  operation: string,
  timeoutMs: number,
): Promise<Response> {
  const response = await fetch(`${ZEROROUTER_BASE_URL}${path}`, {
    method: "POST",
    // Workers reject "error"; "manual" leaves a redirect as a failed response.
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    response.body?.cancel().catch(() => undefined);
    workerLog("error", "provider_http_error", { operation, status: response.status });
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw new ProviderHttpError(operation, response.status, retryable);
  }

  return response;
}

const completionSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })).min(1),
});

export type StructuredRequest = {
  model: string;
  system: string;
  user: string;
  maxTokens: number;
  schema: object;
  timeoutMs?: number;
};

/** Returns schema-constrained JSON text. Callers still validate it with Zod. */
export async function structuredCompletion(
  apiKey: string,
  request: StructuredRequest,
  operation: string,
): Promise<string> {
  const response = await zeroRouterPost(
    apiKey,
    "/chat/completions",
    {
      model: request.model,
      messages: [
        { role: "system", content: request.system },
        { role: "user", content: request.user },
      ],
      max_tokens: request.maxTokens,
      response_format: {
        type: "json_schema",
        json_schema: { name: "result", strict: true, schema: request.schema },
      },
    },
    operation,
    request.timeoutMs ?? COMPLETION_TIMEOUT_MS,
  );

  const text = completionSchema
    .parse(JSON.parse(await readBoundedResponse(response)))
    .choices[0].message.content?.trim();

  if (!text) {
    throw new Error(`ZeroRouter ${operation} returned no structured result.`);
  }

  return text;
}

const liveTokenSchema = z.object({
  protocol: z.literal("gemini-live"),
  model: z.string().min(1),
  token: z.string().startsWith("auth_tokens/"),
});

/**
 * Gets a single-use token for one Gemini Live connection. Audio then goes
 * straight to Google, and the provider key stays in ZeroRouter.
 */
export async function createLiveToken(apiKey: string, model: string) {
  const response = await zeroRouterPost(
    apiKey,
    "/live/tokens",
    { model },
    "live token",
    LIVE_TOKEN_TIMEOUT_MS,
  );

  return liveTokenSchema.parse(JSON.parse(await readBoundedResponse(response)));
}

// Match the ESP32 SDK's LIVE_MAX_SDP_BYTES. Keep SDP opaque, including CRLF
// and the DTLS fingerprint that authenticates the remote peer.
const audioSdp = z
  .string()
  .max(8192)
  .regex(/^v=0\r?\n/u)
  .regex(/^m=audio /mu)
  .refine((value) => !value.includes("\0") && new TextEncoder().encode(value).length <= 8192);

export const liveOfferSchema = z.object({
  transport: z.object({ type: z.literal("webrtc"), sdp: audioSdp }),
});

const liveAnswerSchema = z.object({ type: z.literal("answer"), sdp: audioSdp });

/** The gateway owns the OpenAI credential. Only the SDP goes back to the board. */
export async function exchangeLiveOffer(
  apiKey: string,
  sdp: string,
  instructions = "Run an ungraded pediatric dentistry oral-board practice session. Use a fictional case and ask one question at a time. Do not request patient identifiers or claim to save a report.",
) {
  const response = await zeroRouterPost(
    apiKey,
    "/live/sessions",
    {
      model: "gpt-live-latest",
      sdp,
      instructions,
    },
    "GPT-Live WebRTC",
    20_000,
  );

  return liveAnswerSchema.parse(JSON.parse(await readBoundedResponse(response)));
}
