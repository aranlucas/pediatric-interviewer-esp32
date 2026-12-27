# Pediatric Interviewer Worker

One Agents Durable Object per session, SQLite for saved exchanges, Gemini Live or GPT-Live for
voice, and private R2 objects for completed reviews.

## Local development

Install dependencies from the [repository root](../README.md#web-and-worker-development).
Secrets come from the maintainer's Infisical, using a login in the macOS Keychain. Without that
login, set `NO_INFISICAL=true` and put your own values in an ignored `worker/.env.local`.
A `worker/.dev.vars` file replaces all of these, so delete an old one.

- `DEVICE_TOKEN` authenticates device WebSocket upgrades and GPT-Live requests. Never give it to operators.
- `ZEROROUTER_API_KEY` is an app key (`sk-cp-`) from [ZeroRouter](https://router.lucasarango.space).
- `WEB_TOKEN_SECRET` must match the web service and be at least 32 characters.
- `WEB_ORIGINS` is a comma-separated list of exact browser origins. Allowing the production Boards Worker also permits its HTTPS alias `boards-api.lucasarango.space`. Verify connectivity at [the health endpoint](https://esp32.lucasarango.space/health).

Never expose these through `NEXT_PUBLIC_*` variables. Run `pnpm dev`, `pnpm test` and
`pnpm check` from `worker/`.

## Live credentials through ZeroRouter

The interviewer requests a single-use token from `POST /v1/live/tokens` for
`@google/gemini-live-latest`. The Worker passes it to the Google SDK. The ESP32
only authenticates to the Worker.

For [ESP-IDF GPT-Live practice](../firmware/openai-live/README.md), the device
sends its SDK offer to `POST /v1/live/sessions` with `X-Device-Token`. The Worker
limits requests by IP, accepts at most 16 KiB of JSON and forwards only the audio
SDP to ZeroRouter along with its own model and instructions. ZeroRouter selects
the OpenAI key. The Worker returns HTTP 201 with the answer type and SDP.
Keep offers and answers out of logs because they contain connection details.

For a scored call the SDK adds a fresh `X-Interview-Id` (32 lowercase hex
characters) and an `X-Interview-Topic` from the shared topic list. The Worker
creates an isolated interview, generates the case, and supplies the case and
six skill targets to GPT-Live. Omitting the ID keeps ungraded practice.
Both modes can incur provider charges.

Audio goes directly to OpenAI. During scoring the device also posts transcripts
to `/v1/live/turns` with the same ID and device credential. Keep both headers
private. Each JSON body has `sequence`, `answer`, `examiner`, and `finish`.
Sequence 1 carries the first examiner prompt with an empty answer. Later
messages contain the answer to the previous prompt and the subsequent
examiner reply. A final answer can have an empty reply at disconnect.
The Worker acknowledges the sequence and returns the saved answer count.
Retry the latest sequence after a lost response. A gap returns 409.

The existing interview engine groups follow-ups and case disclosures, stores
exchanges and grades completed or stopped interviews. A completed response
includes the report ID, outcome and compact scores. Report storage and study
sheet generation follow the same path as Gemini.

## Reports and recovery

The bucket's `pediatric-oral-boards/reports/` prefix is private; keep it that way.
Operators sign in to the [web app](../web/README.md#shared-sign-in) and open
`/api/operator?artifact=<report-id>.md` (also `.json` or `-cheatsheet.md`).

To grade the saved answers of an interrupted interview, stop it, then run this from the
signed-in web origin with the interview object's 64-hex ID. It returns `409` if the
interview is active or has no saved work.

```js
await fetch("/api/operator", {
  method: "POST",
  headers: { "X-Durable-Object-Id": DURABLE_OBJECT_ID },
});
```

## Live verification

These contact real providers and create private reports. From `worker/` on macOS:

```sh
pnpm simulate:interview --topic behavior_guidance
pnpm simulate:suite
```

They read the URL and token from the firmware `interviewer_config.h`, or from
`INTERVIEWER_WS_URL` and `DEVICE_TOKEN`. `smoke:web` is also a live-service test.

## Provisioning and rollout

Create the private bucket once:

```sh
pnpm exec cf r2 buckets create --name pediatric-oral-boards-reports --location-hint wnam
```

Rate-limit namespace IDs must stay unique within the Cloudflare account. Put the four
values above in ignored `worker/.dev.vars.production`, then from `worker/`:

```sh
pnpm test && pnpm check && pnpm exec cf deploy --dry-run
pnpm exec cf deploy --secrets-file .dev.vars.production
```

Verify `/health` and an authenticated report, then follow the [web rollout](../web/README.md#rollout).
