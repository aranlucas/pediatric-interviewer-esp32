# A tiny cat. A full oral-boards grilling.

[![CI](https://github.com/aranlucas/pediatric-interviewer-esp32/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aranlucas/pediatric-interviewer-esp32/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/aranlucas/pediatric-interviewer-esp32)](LICENSE)
![ESP32](https://img.shields.io/badge/ESP32-S3-E7352C?logo=espressif&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Worker-F38020?logo=cloudflare&logoColor=white)

[Open the browser interviewer](https://boards-api.lucasarango.space/) · [Check the voice service](https://esp32.lucasarango.space/health) · [Set up sign-in](web/README.md#shared-sign-in)

Practice pediatric dentistry oral boards with a grumpy examiner. A session has six questions on the Waveshare ESP32-S3-Touch-LCD-3.5B or 3–10 in the browser. Both clients use the same Cloudflare Worker and give you a review after the interview.

![The orange Angry Cat examiner with a microphone, a model tooth and a set of study cards.](web/public/cover.jpg)

This is study and practice software, not diagnosis, treatment advice or a
validated assessment. Use synthetic cases without patient or guardian
identifiers, and review clinical answers against the
[AAPD Reference Manual](https://www.aapd.org/research/oral-health-policies--recommendations/).

## Build the device

Install Arduino CLI, then run `make setup`. Copy
[`interviewer_config.h.example`](firmware/angry_cat_pediatric_interviewer/interviewer_config.h.example)
to `interviewer_config.h` beside it. Supply the reachable Worker WebSocket URL,
matching `DEVICE_TOKEN`, and trusted root CA certificate; keep TLS verification
enabled. With the board connected:

```sh
make compile
make upload    # PORT=/dev/cu.<your-device> overrides the serial port
make monitor
```

Without hardware, use the [Wokwi simulator](simulator/wokwi/README.md).

For scored or ungraded GPT-Live practice with an ESP-IDF app, see the
[OpenAI ESP32 SDK adapter](firmware/openai-live/README.md). The Arduino
interviewer continues to use the Worker’s scored Gemini Live sessions.

### Speaker buffering

The firmware adapts the [OpenAI Live ESP32 playback strategy](https://github.com/openai/openai-live-esp32/blob/main/docs/core.md#esp-idf-adapter)
to the Worker’s 24 kHz mono PCM16 stream. It starts playback when two 100 ms
frames have accumulated, 200 ms have elapsed since the speaker task saw the
first samples, or the Worker signals listening, whichever comes first.
After an underrun it builds a fresh reserve. The 64 KiB queue still absorbs
larger bursts.

Use `make monitor` to compare the logged buffering time with the session’s
underrun count and maximum frame gap. Buffering time excludes network and
model latency before the first samples arrive.

## Web and Worker development

Run `pnpm install --frozen-lockfile` at the repository root using the Node and
pnpm versions in `.node-version` and `package.json`. Configure secrets using the
[Worker guide](worker/README.md#local-development) and
[web guide](web/README.md#local-development), then run `pnpm dev`. Its first run
may request `sudo` to bind port 443 and trust a local certificate.

The web origin is `https://pediatric-interviewer-esp32.localhost`. Set
`NEXT_PUBLIC_AGENT_HOST=api.pediatric-interviewer-esp32.localhost` in
`web/.env.local` and include the web origin in the Worker's `WEB_ORIGINS`.
The ESP32 needs its own reachable Worker host.

Keep device tokens, provider credentials, and private interview reports out of Git.

## Checks

`CI=1 make ci` runs the required CI job, `CI=1 make ci-e2e` the browser job.
On Linux the browser install may require `sudo`.
