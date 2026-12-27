# Pediatric Interviewer Worker

One Agents Durable Object per session, SQLite for saved exchanges, Gemini Live for
voice, and private R2 objects for completed reviews.

## Local development

Install dependencies from the [repository root](../README.md#web-and-worker-development).
Secrets come from the maintainer's Infisical, using a login in the macOS Keychain. Without that
login, set `NO_INFISICAL=true` and put your own values in an ignored `worker/.env.local`.
A `worker/.dev.vars` file replaces all of these, so delete an old one.

- `DEVICE_TOKEN` authenticates devices, for WebSocket upgrades only. Never give it to operators.
- `ZEROROUTER_API_KEY` is an app key (`sk-cp-`) from [ZeroRouter](https://router.lucasarango.space).
- `WEB_TOKEN_SECRET` must match the web service and be at least 32 characters.
- `WEB_ORIGINS` is a comma-separated list of exact browser origins. Allowing the production Boards Worker also permits its HTTPS alias `boards-api.lucasarango.space`. Verify connectivity at [the health endpoint](https://esp32.lucasarango.space/health).

Never expose these through `NEXT_PUBLIC_*` variables. Run `pnpm dev`, `pnpm test` and
`pnpm check` from `worker/`.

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
