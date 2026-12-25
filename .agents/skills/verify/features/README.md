# Angry Cat features

| Feature                                   | Covers                                                                |
| ----------------------------------------- | --------------------------------------------------------------------- |
| [sign-in.md](sign-in.md)                  | Sign in, sign out, who is refused, who gets an interview room         |
| [interview.md](interview.md)              | Setup, typed answers, a dropped connection, the review, small screens |
| [interviewer-door.md](interviewer-door.md) | Who the interviewer Worker lets in: devices, browsers, reports       |
| [firmware.md](firmware.md)                | Message protocol, simulator settings and images, without a board      |

## Baseline preconditions

Launch and Doctor from [SKILL.md](../SKILL.md) passed in this shell. `firmware.md` needs only `passed` from here, no server, and has its own check. Then define these helpers. All of them refuse to run until Doctor has passed:

```sh
# passed [what]: stops a step when Doctor has not passed
passed() { [ "$(cat "${RUN:-/nowhere}/passed" 2> /dev/null)" = "${1:-web}" ] || { echo "STOP: Doctor has not passed" >&2; return 1; }; }
pw() { passed && browser "$@"; }
call() { passed && curl -s "$@"; }
socket() { passed && handshake "$@"; }
page() { pw --raw run-code "async page => { $1 }"; }
tap() { page "await page.getByRole('button', { name: '$1' }).click()"; }
# enter <user>: sign in through the page, from a clean browser
enter() {
  pw cookie-clear > /dev/null; pw goto $WEB/ > /dev/null; tap 'Sign in with Sidequest'
  page "await page.getByRole('link', { name: 'Sign in as $1' }).click(); await page.getByRole('button', { name: 'Sign out' }).or(page.getByText('Access denied')).waitFor(); return page.evaluate(() => location.pathname + location.search)"
}
# signin <user>: the same flow with curl; prints where it ends
signin() {
  passed || return 1
  J=$VERIFY_STATE/$1.jar
  U=$(curl -s -b $J -c $J $WEB/api/auth/sign-in/social -H "Origin: $WEB" -H 'Content-Type: application/json' -d '{"provider":"sidequest","callbackURL":"/","errorCallbackURL":"/?denied=1"}' | jq -r .url)
  curl -s -o /dev/null -L -b $J -c $J -w '%{url_effective}\n' "$U&user=$1"
}
# session <curl options>: ask for an interview room
session() { call -w ' %{http_code}\n' -X POST -H "Origin: ${ORIGIN:-$WEB}" "$@"; }
pw open $WEB/ > /dev/null && pw resize 1440 1000 > /dev/null; echo "browser $?"
for p in $(pgrep -f "${RUN:?}/cli"); do track $p; done
```

Expect `browser 0`. `alice` may practice, `stranger` may not, and `mallory`'s profile answers with a redirect.

## Proof rules

- Check the server's answer as well as the screen.
- Predict a value before you run a step. Another value is a finding, not a new expectation.
- Sign-in and room requests share a limit of 12 a minute each. A 429 in the middle of a file means you repeated steps: wait a minute.
