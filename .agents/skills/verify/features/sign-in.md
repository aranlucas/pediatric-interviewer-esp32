# Sign in and get a room

People sign in through shared Auth. The app keeps the session in an encrypted cookie and gives an allowed person a private interview room. Everyone else gets nothing.

## Sub-features

- Redirect sign-in with PKCE, state and nonce
- An interview room and a one-minute ticket for the signed-in person
- Refusal of a bad identity, a removed person, another origin and another person's room
- Sign out

## How to get to it (user POV)

Open the web app and choose **Sign in with Sidequest**. After sign-in the topic list appears, with **Sign out** below the settings.

## Driving it with Playwright CLI and curl

Preconditions: the [baseline](README.md#baseline-preconditions).

Sign in as someone who may practice. It must end on `"/"`. In the screenshot, **Sign out** must be a readable dark button above **Open report library**:

```sh
enter alice
pw screenshot --filename=signed-in.png > /dev/null
```

Check what the web app asked shared Auth for. The list must include `/oauth2/token`, `/jwks` and `/oauth2/userinfo`:

```sh
call $WEB/verify/requests | jq -c unique
```

Reports are for operators only. `alice` is not one, so the page must say `Access denied`:

```sh
pw goto $WEB/reports > /dev/null; page "return page.getByRole('main').or(page.locator('.connection-fallback')).first().innerText()"
```

Sign out. The page must offer `Sign in with Sidequest`, and a reload must not bring the session back:

```sh
pw goto $WEB/ > /dev/null; tap 'Sign out'
page "await page.getByRole('button', { name: 'Sign in with Sidequest' }).waitFor(); await page.reload(); await page.getByRole('button', { name: 'Sign in with Sidequest' }).waitFor(); return 'signed out'"
```

A person outside the allow list must be sent back to `/?denied=1` with `Access denied` on the page:

```sh
enter stranger; page "return page.locator('.connection-fallback').innerText()"
```

A profile that answers with a redirect must not sign anyone in. It ends on `error=unable_to_get_user_info`, the room request is a 401, and `/moved` was asked for 0 times:

```sh
signin mallory; session -b $VERIFY_STATE/mallory.jar $WEB/api/session
call $WEB/verify/requests | jq 'map(select(. == "/moved")) | length'
```

Ask for rooms. Expect 401 signed out, 200 with a `web-…` room, 403 from another origin, 400 for a bad room name, and 401 for a room this person does not own:

```sh
signin alice; A=$VERIFY_STATE/alice.jar
session $WEB/api/session
session -b $A $WEB/api/session | sed 's/"token":"[^"]*"/"token":"…"/'
ORIGIN=https://other.example session -b $A $WEB/api/session
session -b $A "$WEB/api/session?room=../esp32"
session -b $A "$WEB/api/session?room=web-0123456789abcdef0123456789abcdef"
```

Sign-in cannot produce an old session, so make one. Expect 200 for the control, 403 for a person who was removed from the allow list, and 401 for an expired session:

```sh
mint() { passed && (cd "$COPY/web" && iso node --input-type=module -e '
import { createHmac } from "node:crypto";
import { symmetricEncodeJWT } from "better-auth/crypto";
const [sub, hours] = process.argv.slice(1), secret = "verify-only-session-secret-32-characters";
const now = new Date(), expiresAt = new Date(Date.now() + hours * 3600000), dates = { createdAt: now, updatedAt: now };
const session = { id: "s1", token: "verify-token", userId: "u1", expiresAt, ...dates };
const user = { id: "u1", name: "Verify", email: "v@example.test", emailVerified: true, sub, ...dates };
const data = await symmetricEncodeJWT({ session, user, updatedAt: Date.now(), version: "1" }, secret, "better-auth-session", 86400);
const signature = createHmac("sha256", secret).update(session.token).digest("base64");
console.log(`better-auth.session_token=${encodeURIComponent(session.token + "." + signature)}; better-auth.session_data=${data}`);
' "$@"); }
for who in alice:24 removed:24 alice:-1; do session -o /dev/null -b "$(mint ${who%:*} ${who#*:})" $WEB/api/session; done
```

## Gotchas

- Node accepts fetch options that the Workers runtime rejects. A green `web/test/auth.test.ts` does not prove sign-in; this journey does.
- `mint` writes the two cookies that `web/lib/auth.ts` reads. If the control is not 200, the cookie format changed: fix `mint` before you trust the other two.
- The dev server refuses another origin itself (`Forbidden`). The app's own check is behind it; `make ci-e2e` proves that one on the built Worker.
- `web/test/verify/vite.config.ts` swaps shared Auth's address in every module it serves, and does not start when no source file has it. Do not work around that error: update the address there.
- Editing `web/test/verify/worker.ts` during a run makes new signing keys. Launch again.
