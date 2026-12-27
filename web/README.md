# Angry Cat web client

[Practice with Angry Cat](https://boards-api.lucasarango.space/) · [Voice service](https://esp32.lucasarango.space/health)

The browser interviewer runs on Cloudflare Workers through [Vinext](https://vinext.dev/) and Vite.
Use synthetic cases only.

## Local development

Install dependencies at the [repository root](../README.md#web-and-worker-development).
In `web/`, create an ignored `.dev.vars` with a development-only
`WEB_TOKEN_SECRET` of at least 32 characters, matching the interviewer Worker's.
Set `NEXT_PUBLIC_AGENT_HOST` in `.env.local` to the interviewer hostname, without
a path; the default points at the deployed Worker. Set it before building.

Run `pnpm test` and `pnpm check` from `web/`.

## Shared sign-in

On [the operator page](https://auth.lucasarango.space/account/operator), create
a confidential web client per environment with the authorization code grant, PKCE,
`client_secret_basic`, scopes `openid profile email` and no post-logout URI.
Register both production callbacks so the browser returns to its starting host.

- `https://boards-api.lucasarango.space/api/auth/callback/sidequest`
- `https://angry-cat-oral-boards.aranlucas.workers.dev/api/auth/callback/sidequest`

Register the same path on the development Worker for development.
Loopback development uses mocked sign-in only. For real sign-in, use the development host with isolated Workers and R2. An Auth operator
creates accounts with `pnpm run create-user <email> "<name>"` in sidequest-labs/auth.

- Leave `BETTER_AUTH_URL` at the original Worker URL in production. The web app also recognizes the registered custom domain when a session starts there.
- `NEXT_PUBLIC_AGENT_HOST` defaults to `esp32.lucasarango.space` and must match the host allowed by the web app’s connection policy.
- Secrets: `BETTER_AUTH_CLIENT_ID`, `BETTER_AUTH_CLIENT_SECRET`, `BETTER_AUTH_SECRET`
  (random, 32+ bytes), `WEB_TOKEN_SECRET`, and `INTERVIEWER_SUBS`, the comma-separated
  shared Auth user IDs (`sub`) allowed to practice. Never reuse production secrets locally.
- `OPERATOR_SUBS` (optional, build time): operators who may recover interviews and
  read any private report by ID. They must also be in `INTERVIEWER_SUBS`.

Removing someone from `INTERVIEWER_SUBS` closes their open interview. Sign-out only
clears that browser's cookie; to sign everyone out, rotate `BETTER_AUTH_SECRET`.
`WEB_TOKEN_SECRET` must never be a `NEXT_PUBLIC_*` variable; rotate it on both Workers together.

## Publishing a reviewed report collection

`REPORT_LIBRARY_ENABLED=true` opens a read-only library at `/reports` for operators.
It reads `pediatric-oral-boards/public-reports/`, never the private
`pediatric-oral-boards/reports/` prefix; keep them separate. Before enabling it, put
redacted JSON and Markdown copies there and review them for patient, guardian and
other identifying information. Stripping `sessionId` from downloads does not replace that review.

## Rollout

Deploy the [interviewer Worker first](../worker/README.md#provisioning-and-rollout). Put
the secrets in ignored `web/.dev.vars.production`, then from `web/`:

```sh
pnpm test && pnpm check && pnpm build:worker
pnpm exec cf deploy --prebuilt --dry-run
pnpm exec cf deploy --prebuilt --secrets-file .dev.vars.production
```

Then verify that refreshing a room without its owner cookie returns `401`, the browser
connects without exposing `DEVICE_TOKEN`, a forced reconnect preserves answers, report
downloads reject missing, expired and wrong-session credentials, and the disabled
library exposes no R2 content.
