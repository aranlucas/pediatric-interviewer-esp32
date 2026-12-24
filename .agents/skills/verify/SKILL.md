---
name: verify
description: Verify Angry Cat by running the built web Worker, signing in with a seeded session and completing a typed interview, plus socket checks on the interviewer Worker and firmware checks without a board. Use before shipping a change to web, worker, shared, simulator or firmware code; skip for docs-only or test-only changes.
---

# Verify Angry Cat

`AGENTS.md` lists the CI commands. Their browser journey fakes `/api/session`; this drives the real one in the Workers runtime against a seeded local D1. A scripted interviewer (`worker/test/scripted-interview.ts`) stands in for the live model. Everything here is local and needs no real secrets. Run it from the repository root in one shell.

## Launch

Ports 3010, 8787 and 8797 must be free. Stop if `web/.dev.vars` or `worker/.dev.vars` already exists: those are the developer's.

```sh
OUT=$(mktemp -d); WEB=http://127.0.0.1:3010; API=http://127.0.0.1:8797
pnpm install --frozen-lockfile
ls web/.dev.vars worker/.dev.vars 2>/dev/null && echo "STOP: move these aside first"
export AUTH_DATABASE_ID=00000000-0000-4000-8000-0000000000ff
cat > web/.dev.vars <<'EOV'
BETTER_AUTH_SECRET=verify-only-better-auth-secret-0123456789
BETTER_AUTH_CLIENT_ID=verify
BETTER_AUTH_CLIENT_SECRET=verify
INTERVIEWER_SUBS=verify-user
WEB_TOKEN_SECRET=verify-only-web-token-secret-0123456789
EOV
cat > worker/.dev.vars <<'EOV'
DEVICE_TOKEN=verify-device-token
ZEROROUTER_API_KEY=not-a-real-key
WEB_TOKEN_SECRET=verify-only-web-token-secret-0123456789
WEB_ORIGINS=http://127.0.0.1:3010
EOV
NEXT_PUBLIC_AGENT_HOST=127.0.0.1:8787 BETTER_AUTH_URL=$WEB pnpm --dir web build > $OUT/build.log 2>&1; echo "build $?"
pnpm --dir web exec cf d1 migrations apply $AUTH_DATABASE_ID --local > $OUT/migrate.log 2>&1; echo "migrate $?"
DB=$(ls -t web/.cloudflare/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite | grep -v metadata | head -1)
sqlite3 $DB "insert into user values ('u1','Verify','v@example.test',1,null,'2026-01-01','2026-01-01');
insert into account (id,accountId,providerId,userId,createdAt,updatedAt) values ('a1','verify-user','sidequest','u1','2026-01-01','2026-01-01');
insert into session values ('s1','2099-01-01T00:00:00.000Z','verify-token','2026-01-01','2026-01-01',null,null,'u1');"
pnpm --dir web exec vite preview --host 127.0.0.1 --port 3010 --strictPort > $OUT/web.log 2>&1 &
pnpm --dir worker exec cf dev --host 127.0.0.1 --port 8797 > $OUT/worker.log 2>&1 &
npx -y tsx@4 -e 'import("./worker/test/scripted-interview.ts").then((m) => m.scriptedInterview().next())' > $OUT/script.log 2>&1 &
curl -s -o /dev/null -w 'web %{http_code}\n' --retry 40 --retry-delay 1 --retry-connrefused $WEB/
curl -s --retry 40 --retry-delay 1 --retry-connrefused $API/health; echo
COOKIE=$(node -p 'encodeURIComponent("verify-token." + crypto.createHmac("sha256", "verify-only-better-auth-secret-0123456789").update("verify-token").digest("base64"))')
```

Ready when both answer: `web 200`, and `/health` with `"ok":true`.

## Drive

1. The session route. Expect 401 signed out, 200 with a `web-…` room signed in, 403 from another origin, and 401 for a room this account does not own.

   ```sh
   session() { curl -s -w ' %{http_code}\n' -X POST -H "origin: ${ORIGIN:-$WEB}" "$@"; }
   session $WEB/api/session
   session -b "better-auth.session_token=$COOKIE" $WEB/api/session
   ORIGIN=https://other.example session -b "better-auth.session_token=$COOKIE" $WEB/api/session
   session -b "better-auth.session_token=$COOKIE" "$WEB/api/session?room=web-0123456789abcdef0123456789abcdef"
   ```

2. An interview in the browser. The script drops the socket after the answer, so the review also proves reconnect and recovery. The last line must be `true`; look at the screenshot too.

   ```sh
   pw() { (cd $OUT && npx -y @playwright/cli@latest -s=angry-cat "$@"); }
   pw open $WEB
   pw cookie-set better-auth.session_token "$COOKIE"
   pw reload
   pw click 'getByRole("button", { name: "Start 6-question interview" })'
   pw fill 'getByRole("textbox", { name: "Type your answer" })' 'I would ask about their interests.'
   pw click 'getByRole("button", { name: "Send answer" })'
   sleep 4
   pw screenshot --filename=$OUT/review.png
   pw console error
   pw --raw eval '() => document.body.innerText.includes("Reviewed answer: I would ask about their interests.")'
   ```

3. The real interviewer Worker's door, for the device and the browser. Expect 401, 401, 101, 403.

   ```sh
   socket() { curl -s -o /dev/null -m 2 -w '%{http_code}\n' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$@"; }
   socket $API/agents/pediatric-interviewer/esp32
   socket -H 'X-Device-Token: wrong' $API/agents/pediatric-interviewer/esp32
   socket -H 'X-Device-Token: verify-device-token' $API/agents/pediatric-interviewer/esp32
   socket -H 'Origin: https://other.example' $API/agents/pediatric-interviewer/web-0123456789abcdef0123456789abcdef
   ```

   Stop at the handshake. `start_call` makes this Worker call the real ZeroRouter service, which costs money and needs the user's go-ahead.

4. Firmware, for changes under `firmware/`, `simulator/` or the message protocol: `make setup` once (it installs Arduino libraries globally, so ask first), then `make test-host simulator-config-check compile-simulator`. `make simulate` runs the image but needs `wokwi-cli` and `WOKWI_CLI_TOKEN`. Screen, touch, audio and Wi-Fi need the real board. `make upload` writes to it: only when asked.

Then aim at your change: end the interview before answering, an empty or 5,000-character answer, a second tab on the same room, a 390 px wide window, 13 session requests in a minute (429), `delete from session` in `$DB` mid-interview (the next session request must be 401).

A real sign-in needs the shared Auth service. Without it, `curl -H "origin: $WEB" -H 'content-type: application/json' -d '{"provider":"sidequest","callbackURL":"/"}' $WEB/api/auth/sign-in/social` shows the authorize URL, but the callback stays unproven. Say so when you change `web/lib/auth.ts`.

## Clean up

```sh
pw close; kill $(lsof -t -nP -iTCP:3010 -iTCP:8787 -iTCP:8797 -sTCP:LISTEN)
rm web/.dev.vars worker/.dev.vars $DB
```

Screenshots and logs stay in `$OUT`.

## Report

Give each command, its status codes and what the screenshot shows. If something failed to start, quote its log from `$OUT`. State that the model was scripted and the session seeded, and which firmware steps ran.
