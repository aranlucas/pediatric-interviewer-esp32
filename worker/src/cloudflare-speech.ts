import { readPcmResponse, type OpeningSpeech } from "./opening-speech";

export const CLOUDFLARE_TTS_MODEL = "@cf/deepgram/aura-2-en" as const;

export const CLOUDFLARE_TTS_SAMPLE_RATE = 24_000;

const MAX_TTS_TEXT_CHARACTERS = 4_000;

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
    pcm: await readPcmResponse(response, "Cloudflare"),
    sampleRate: CLOUDFLARE_TTS_SAMPLE_RATE,
  };
}
