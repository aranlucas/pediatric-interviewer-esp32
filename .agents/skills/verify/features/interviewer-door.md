# The interviewer Worker's door

The interviewer Worker talks to the paid model, so it must let in only known devices and people with a fresh ticket from the web app.

## Sub-features

- Device token for the board
- Browser origin and one-minute ticket, tied to one room
- A check with the web app that the person is still allowed
- Private reports

## How to get to it (user POV)

People never see it. The board connects with its token, and the web app connects in the background when a room opens.

## Driving it with curl

Preconditions: the [baseline](README.md#baseline-preconditions). `socket` comes from Doctor.

Connect as a device. Expect 401 without a token, 401 with a wrong one, 101 with the right one, and 426 for a plain request:

```sh
DOOR=$API/agents/pediatric-interviewer; socket $DOOR/esp32
socket -H 'X-Device-Token: wrong' $DOOR/esp32
socket -H 'X-Device-Token: verify-device-token' $DOOR/esp32
curl -s -w ' %{http_code}\n' -H 'X-Device-Token: verify-device-token' $DOOR/esp32
```

Connect as a browser, with a real ticket. The 101 also proves that this Worker asked the web app about the person. Then expect 403 from another origin, 401 without a ticket, 401 for another room, and 401 for a changed ticket:

```sh
signin alice; curl -s -b $VERIFY_STATE/alice.jar -X POST -H "Origin: $WEB" $WEB/api/session > $RUN/room.json
ROOM=$(jq -r .room $RUN/room.json); TICKET=$(jq -r .token $RUN/room.json); OTHER=web-0123456789abcdef0123456789abcdef
socket -H "Origin: $WEB" "$DOOR/$ROOM?token=$TICKET"
socket -H 'Origin: https://other.example' "$DOOR/$ROOM?token=$TICKET"
socket -H "Origin: $WEB" $DOOR/$ROOM
socket -H "Origin: $WEB" "$DOOR/$OTHER?token=$TICKET"
socket -H "Origin: $WEB" "$DOOR/$ROOM?token=${TICKET}x"
```

Ask for a private report without permission. Expect 401 without a token, 401 with a browser ticket, and 404 for a name that is not a report:

```sh
REPORT=$API/interviewer/reports/12345678-1234-4234-8234-123456789abc.json
curl -s -w ' %{http_code}\n' $REPORT
curl -s -w ' %{http_code}\n' -H "Authorization: Bearer $TICKET" $REPORT
curl -s -w ' %{http_code}\n' $API/interviewer/reports/secret.json
```

Run this one last, because it uses up the minute's allowance. Of 14 room requests, some must be 200 and the rest 429, never more than 12 of them 200:

```sh
for i in {1..14}; do session -o /dev/null -b $VERIFY_STATE/alice.jar $WEB/api/session; done | sort | uniq -c
```

## Gotchas

- Stop at the handshake. A `start_call` message makes this Worker call the real model service, even with a fake key.
- `000` means curl got no answer. Read `$EVIDENCE/api.log`.
- If the first ticket step answers 401, check that `$CLOUDFLARE_DEV_REGISTRY_PATH` lists both Workers. Without the web app's answer, this Worker refuses everyone.
