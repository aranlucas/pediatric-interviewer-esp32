# Angry Cat web client

The browser interviewer runs on Cloudflare Workers through [Vinext](https://vinext.dev/) and Vite.
Use synthetic cases only; `/privacy` explains the practice-only data boundary.

## Local development

Install dependencies at the
[repository root](../README.md#web-and-worker-development). In `web/`, create
an ignored `.dev.vars` with a development-only `WEB_TOKEN_SECRET` of at least
32 characters, matching the interviewer Worker's secret. Missing configuration
produces a recoverable secure-setup error.

Set `NEXT_PUBLIC_AGENT_HOST` in `.env.local` to the interviewer hostname and
optional port, without a path. The root guide gives the Portless hostname;
the default points at the deployed Worker, so set it explicitly for local work.
Include the web origin in the interviewer's `WEB_ORIGINS`.

For a fresh local auth database, run these commands from the repository root.
The [D1 migration CLI](https://developers.cloudflare.com/d1/reference/migrations/)
requires a UUID. Use the same synthetic ID for the migration and every local
dev session so Vite's `AUTH_DB` binding reads the migrated database in
`web/.cloudflare/state/`. Keep `--local` and use this ID only for development.

```sh
pnpm --dir web exec cf d1 migrations apply 00000000-0000-4000-8000-000000000001 --local
AUTH_DATABASE_ID=00000000-0000-4000-8000-000000000001 pnpm dev
```

The migration skips files already applied. The inline assignment applies only
to `pnpm dev`.

From `web/`, `pnpm test` and `pnpm check` run the local checks; `check`
regenerates ignored Cloudflare types. Both `pnpm build` and `pnpm build:worker`
produce a Worker and static assets in `.cloudflare/output/v1/` for
`cf deploy --prebuilt`. Use `pnpm preview` to build and serve the Worker locally.

[`cloudflare.config.ts`](cloudflare.config.ts) owns bindings and asset routing.
Vinext builds the App Router pages and API routes through the Cloudflare Vite
plugin. Server handlers read the request's bindings from `cloudflare:workers`.
Set `NEXT_PUBLIC_AGENT_HOST` before building so the client and the content
security policy use the same host.

## Shared sign-in

Browser practice is for a signed-in trainee or clinician. There is no family
intake or public signup. The privacy page remains public. Each account needs
its shared Auth user ID (OIDC `sub`) in `INTERVIEWER_SUBS`. For new people,
an Auth operator runs `pnpm run create-user email@example.test "Display Name"`
in sidequest-labs/auth with its remote D1 provisioning credentials, saves and
delivers the generated password securely and obtains the user ID from Auth.
No Auth admin role is needed.

On [the operator page](https://auth.aranlucas.workers.dev/account/operator)
use **Create client** for a confidential web client per environment, authorization
code with PKCE, HTTP Basic (client_secret_basic) and scopes `openid profile email`.

| Environment | Callback                                                                            |
| ----------- | ----------------------------------------------------------------------------------- |
| Production  | https://angry-cat-oral-boards.aranlucas.workers.dev/api/auth/callback/sidequest     |
| Development | https://angry-cat-oral-boards-dev.aranlucas.workers.dev/api/auth/callback/sidequest |

Sign-out clears the local session and returns to the app root. Register no
post-logout URI. Shared Auth retains its own session.

- Provision a dedicated D1 database named `angry-cat-auth` for `AUTH_DB` and
  apply [0001_auth.sql](migrations/0001_auth.sql) once to the empty database.
  Production already has one, with this migration applied; its ID is in
  [Rollout](#rollout).
  Existing R2 artifacts and room IDs require no migration. For emulated D1
  and R2, see [Local development](#local-development).
- Set `AUTH_DATABASE_ID` for [production builds](#rollout) and `BETTER_AUTH_URL` to the
  callback origin. For interactive development use the registered HTTPS development host with isolated Workers, D1 and R2. Point both INTERVIEWER_SERVICE and AUTH_SERVICE at the development pair and configure WEB_ORIGINS and NEXT_PUBLIC_AGENT_HOST accordingly. Loopback development uses mocked sign-in only. Optionally export comma-separated `OPERATOR_SUBS`
  at build time for trusted operators who may recover interviews and read
  any private report by ID. These IDs must also appear in `INTERVIEWER_SUBS`.
  Empty disables operator access.
- Set web Worker secrets `BETTER_AUTH_CLIENT_ID`, `BETTER_AUTH_CLIENT_SECRET`,
  `BETTER_AUTH_SECRET` (independent random 32+ bytes), `INTERVIEWER_SUBS`
  (comma-separated) and `WEB_TOKEN_SECRET` in the ignored secrets files
  for each environment. Rotate the latter together on both Workers during
  rollout to invalidate old anonymous transport tokens. Start fresh rooms.
  Never reuse production secrets locally.

## Session and privacy boundary

`POST /api/session` requires a currently allowlisted Better Auth session and the same origin and creates a random
`web-<32 lowercase hex>` room. It returns a 60-second room-scoped handshake ticket bound to the local session and sets separate signed owner/report capabilities in Secure, HttpOnly,
SameSite cookies. Refreshing with `?room=...` requires that room's owner cookie and the original account.
Knowing a room name does not confer ownership. The rate limiter allows 12
session requests per client IP per minute.

The browser refreshes the ticket through authenticated session setup after disconnect. The interviewer checks the local session and subject through AUTH_SERVICE on every upgrade and every five seconds while connected. Logout, expiry and allowlist removal close sockets across tabs on the next check. A stalled check closes the relay eight seconds after its last successful check. Microphone failure
leaves playback, captions and typed answers available.

`/api/reports/<report-id>?kind=report|cheatsheet` proxies private downloads
only for the signed-in owner with a matching download cookie. The server issues a 30-second report token only to `INTERVIEWER_SERVICE`. The interviewer
checks the report's persisted session identity. Keep `WEB_TOKEN_SECRET`
server-side; it must never be a `NEXT_PUBLIC_*` variable. See the
[Worker contract](../worker/README.md#client-and-report-contracts) for token
format and device/operator access.

## Publishing a reviewed report collection

`/reports` and `/api/report-library/<report-id>` form a read-only library for signed-in operators in both allowlists
only when `REPORT_LIBRARY_ENABLED=true`. They read
`pediatric-oral-boards/public-reports/`, never the private
`pediatric-oral-boards/reports/` prefix.

To publish deliberately, create redacted JSON and Markdown copies under the
public prefix, review all artifacts for patient, guardian and other identifying
information, then enable the flag. Curated JSON downloads additionally strip
`sessionId`; that is not a substitute for reviewing the full content. Keep the
library route separate from the private prefix.

## Rollout

Deploy the [interviewer Worker first](../worker/README.md#provisioning-and-rollout).
Supply the matching `WEB_TOKEN_SECRET` in ignored `web/.dev.vars.production`.
`AUTH_DATABASE_ID` pins the build to the production `angry-cat-auth` D1 database.
The ID is not a secret. Set it on every production build, including one made by
`pnpm run deploy`. The dry run prints the same bindings with or without it, so
`jq` checks the built config instead. From `web/`:

```sh
pnpm test
pnpm check
AUTH_DATABASE_ID=cdd450e2-25c8-4c6a-bcff-dc5a18198e24 pnpm build:worker
jq -e .env.AUTH_DB.id .cloudflare/output/v1/workers/default/worker.config.json
pnpm exec cf deploy --prebuilt --dry-run
pnpm exec cf deploy --prebuilt --secrets-file .dev.vars.production
```

Before treating rollout as complete, verify:

1. Authenticated same-origin `POST /api/session` creates a room and owner/report cookies;
   refreshing that room without its owner cookie returns `401`.
2. The browser connects without exposing `DEVICE_TOKEN`; a forced reconnect
   preserves saved answers.
3. Completed report/cheatsheet downloads work through `/api/reports`, while
   missing, expired and wrong-session credentials remain unauthorized.
4. The disabled library exposes no R2 content. An intentionally enabled library
   lists only reviewed copies, and curated JSON contains no room identifier.
