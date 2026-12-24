import { zeroRouterPost } from "./zerorouter";

export const OPENING_TTS_MODEL = "gemini-3.1-flash-tts-preview" as const;

// ZeroRouter's PCM is always mono 24 kHz signed 16-bit little-endian.
const OPENING_SAMPLE_RATE = 24_000;

const MAX_OPENING_TEXT_CHARACTERS = 4_000;

const MAX_OPENING_PCM_BYTES = 2_400_000;

const OPENING_TTS_TIMEOUT_MS = 45_000;

export type OpeningSpeech = {
  pcm: Uint8Array;
  sampleRate: number;
};

export async function readPcmResponse(response: Response, provider: string): Promise<Uint8Array> {
  if (!response.ok) {
    response.body?.cancel().catch(() => undefined);
    throw new Error(`${provider} TTS failed with HTTP ${response.status}.`);
  }

  const declaredLength = Number(response.headers.get("Content-Length"));

  if (Number.isFinite(declaredLength) && declaredLength > MAX_OPENING_PCM_BYTES) {
    response.body?.cancel().catch(() => undefined);
    throw new Error(`${provider} TTS returned oversized audio.`);
  }

  if (!response.body) {
    throw new Error(`${provider} TTS returned no audio body.`);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  try {
    while (true) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- stream reads must retain backpressure and enforce the byte limit before reading again
      const result = await reader.read();

      if (result.done) {
        break;
      }

      const value: unknown = result.value;

      if (!(value instanceof Uint8Array)) {
        throw new TypeError("Response stream returned a non-binary chunk.");
      }

      received += value.byteLength;

      if (received > MAX_OPENING_PCM_BYTES) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- cancel the oversized stream before rejecting and releasing its reader
        await reader.cancel("audio response too large").catch(() => undefined);
        throw new Error(`${provider} TTS returned oversized audio.`);
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (received < 2 || received % 2 !== 0) {
    throw new Error(`${provider} TTS returned invalid PCM16 audio.`);
  }

  const pcm = new Uint8Array(received);
  let offset = 0;

  for (const chunk of chunks) {
    pcm.set(chunk, offset);
    offset += chunk.byteLength;
  }

  // Both providers are asked for raw PCM. Reject a provider regression to WAV or
  // another container instead of sending file headers to the audio device.
  if (
    pcm.byteLength >= 12 &&
    String.fromCodePoint(...pcm.subarray(0, 4)) === "RIFF" &&
    String.fromCodePoint(...pcm.subarray(8, 12)) === "WAVE"
  ) {
    throw new Error(`${provider} TTS unexpectedly returned a WAV container.`);
  }

  return pcm;
}

/** Speaks the exact opening text when Cloudflare's speech is unavailable. */
export async function synthesizeOpeningSpeech(
  apiKey: string,
  text: string,
): Promise<OpeningSpeech> {
  const normalized = text.replaceAll(/\s+/gu, " ").trim();

  if (!apiKey.trim() || !normalized || normalized.length > MAX_OPENING_TEXT_CHARACTERS) {
    throw new Error("Opening speech input is invalid.");
  }

  const response = await zeroRouterPost(
    apiKey,
    "/audio/speech",
    { model: OPENING_TTS_MODEL, input: normalized, voice: "Charon", response_format: "pcm" },
    "opening speech",
    OPENING_TTS_TIMEOUT_MS,
  );

  return { pcm: await readPcmResponse(response, "ZeroRouter"), sampleRate: OPENING_SAMPLE_RATE };
}
