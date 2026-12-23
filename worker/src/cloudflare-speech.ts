import { type OpeningSpeech } from "./opening-speech";

export const CLOUDFLARE_TTS_MODEL = "@cf/deepgram/aura-2-en" as const;

export const CLOUDFLARE_TTS_SAMPLE_RATE = 24_000;

const MAX_TTS_TEXT_CHARACTERS = 4_000;

const MAX_TTS_PCM_BYTES = 2_400_000;

async function readBoundedAudio(response: Response): Promise<Uint8Array> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`Cloudflare TTS failed with HTTP ${response.status}.`);
  }

  const declaredLength = Number(response.headers.get("Content-Length"));

  if (Number.isFinite(declaredLength) && declaredLength > MAX_TTS_PCM_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("Cloudflare TTS returned oversized audio.");
  }

  if (!response.body) {
    throw new Error("Cloudflare TTS returned no audio body.");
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

      if (received > MAX_TTS_PCM_BYTES) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- cancel the oversized stream before rejecting and releasing its reader
        await reader.cancel("audio response too large").catch(() => undefined);
        throw new Error("Cloudflare TTS returned oversized audio.");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (received < 2 || received % 2 !== 0) {
    throw new Error("Cloudflare TTS returned invalid PCM16 audio.");
  }

  const pcm = new Uint8Array(received);
  let offset = 0;

  for (const chunk of chunks) {
    pcm.set(chunk, offset);
    offset += chunk.byteLength;
  }

  // `container: none` must be raw PCM. Reject a provider regression to WAV or
  // another container instead of sending file headers to the audio device.
  if (
    pcm.byteLength >= 12 &&
    String.fromCodePoint(...pcm.subarray(0, 4)) === "RIFF" &&
    String.fromCodePoint(...pcm.subarray(8, 12)) === "WAVE"
  ) {
    throw new Error("Cloudflare TTS unexpectedly returned a WAV container.");
  }

  return pcm;
}

/** Generates raw PCM through the Worker binding without exposing credentials. */
export interface SpeechBinding {
  run(
    model: typeof CLOUDFLARE_TTS_MODEL,
    input: {
      text: string;
      speaker: string;
      encoding: string;
      container: string;
      sample_rate: number;
    },
    options: { returnRawResponse: true; signal: AbortSignal; tags: string[] },
  ): Promise<Response>;
}

export async function synthesizeCloudflareSpeech(
  ai: SpeechBinding,
  text: string,
): Promise<OpeningSpeech> {
  const normalized = text.replaceAll(/\s+/gu, " ").trim();

  if (!normalized || normalized.length > MAX_TTS_TEXT_CHARACTERS) {
    throw new Error("Cloudflare TTS input is invalid.");
  }

  const response = await ai.run(
    CLOUDFLARE_TTS_MODEL,
    {
      text: normalized,
      speaker: "orpheus",
      encoding: "linear16",
      container: "none",
      sample_rate: CLOUDFLARE_TTS_SAMPLE_RATE,
    },
    {
      returnRawResponse: true,
      signal: AbortSignal.timeout(30_000),
      tags: ["angry-cat", "opening-tts"],
    },
  );

  return {
    pcm: await readBoundedAudio(response),
    sampleRate: CLOUDFLARE_TTS_SAMPLE_RATE,
  };
}
