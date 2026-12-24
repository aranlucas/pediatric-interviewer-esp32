---
name: verify
description: Verify Angry Cat by running the web app and the interviewer Worker locally, signing in as a made-up user and completing a typed interview, plus socket checks on the interviewer Worker and firmware checks without a board. Use before shipping a change to web, worker, shared, simulator or firmware code; skip for docs-only or test-only changes.
---

# Verify Angry Cat

`AGENTS.md` lists the CI commands. This runs both Workers in the local Workers runtime and acts like a real person: sign in, answer, lose the connection, read the review. `web/test/verify/` replaces shared Auth, `worker/test/scripted-interview.ts` replaces the live examiner, and `worker/test/verify/` turns off Cloudflare's remote AI. All credentials are made up, and nothing reaches a real service. Run everything from the repository root, in one zsh shell.

`pnpm dev` starts the same servers with real secrets and the real model. Do not use it here.

## Launch

Each run has its own state folder, portless proxy, names, ports and Worker registry, so two runs can share a machine or a checkout. Set all four `PORTLESS_*` variables, or this uses the proxy of the person whose machine it is. Set the registry too: the two Workers find each other by name there.

```sh
pnpm install --frozen-lockfile
RUN=$(mktemp -d); EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)}; mkdir -p $EVIDENCE; echo "evidence: $EVIDENCE"
free() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
export PORTLESS_STATE_DIR=$RUN/portless PORTLESS_HTTPS=0 PORTLESS_SYNC_HOSTS=0 PORTLESS_PORT=$(free)
export CLOUDFLARE_DEV_REGISTRY_PATH=$RUN/registry VERIFY_STATE=$RUN/state AGENT_PORT=$(free)
PORTLESS=$PWD/node_modules/.bin/portless; portless() { $PORTLESS "$@"; }
export WEB=$(portless get verify.angry-cat --no-worktree) API=$(portless get api.verify.angry-cat --no-worktree)
web() { cd web && NEXT_PUBLIC_AGENT_HOST=127.0.0.1:$AGENT_PORT exec $PORTLESS run --no-worktree --name verify.angry-cat vite -c test/verify/vite.config.ts; }
api() { cd worker && exec $PORTLESS run --no-worktree --name api.verify.angry-cat vite -c test/verify/vite.config.ts; }
examiner() { cd worker && PORT=$AGENT_PORT exec node -e 'import("vite").then((v) => v.runnerImport("./test/scripted-interview.ts")).then(({ module }) => module.scriptedInterview().next())'; }
# up <pid> <status> <url> [curl options]: wait for the answer; stop at once if the server died
up() { local p=$1 want=$2; shift 2; for i in {1..90}; do [ "$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$@")" = $want ] && echo "up: $1" && return; kill -0 $p 2> /dev/null || break; sleep 1; done; echo "FAIL: $1 is not up, read $EVIDENCE"; return 1; }
start_examiner() { examiner >> $EVIDENCE/examiner.log 2>&1 < /dev/null & EXAMINER_PID=$!; up $EXAMINER_PID 426 http://127.0.0.1:$AGENT_PORT/; }
portless proxy start
web > $EVIDENCE/web.log 2>&1 < /dev/null & WEB_PID=$!
api > $EVIDENCE/api.log 2>&1 < /dev/null & API_PID=$!
start_examiner; up $API_PID 200 $API/health; up $WEB_PID 200 $WEB/ && up $WEB_PID 401 $WEB/api/session -X POST -H "Origin: $WEB"
```

The examiner speaks WebSocket only, so it has a plain port and answers 426 to HTTP. Ready when `doctor` passes, not when the servers answer.

## Doctor

Read-only. Run it after launch, and again when a result looks odd.

```sh
check() { [ "$2" = "$3" ] && echo "ok: $1" || echo "FAIL: $1 (got '$2', want '$3')"; }
route() { portless list --json | jq -r --arg h $1.localhost '.routes[] | select(.hostname == $h) | .pid'; }
socket() { curl -s -o /dev/null -m 3 -w '%{http_code}\n' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$@"; }
doctor() {
  portless doctor > $EVIDENCE/portless.txt; check "proxy is ours" $? 0
  check "web route is ours" "$(route verify.angry-cat)" $WEB_PID
  check "interviewer route is ours" "$(route api.verify.angry-cat)" $API_PID
  check "examiner port is ours" "$(lsof -t -nP -iTCP:$AGENT_PORT -sTCP:LISTEN)" $EXAMINER_PID
  check "web runs this checkout" "$(lsof -a -p $WEB_PID -d cwd -Fn | sed -n 's/^n//p')" "$(pwd -P)/web"
  check "interviewer runs this checkout" "$(lsof -a -p $API_PID -d cwd -Fn | sed -n 's/^n//p')" "$(pwd -P)/worker"
  check "sign-in stays on this machine" "$(curl -s -m 20 $WEB/api/auth/sign-in/social -H "Origin: $WEB" -H 'Content-Type: application/json' -d '{"provider":"sidequest"}' | jq -r '.url | split("?")[0]')" $WEB/verify/shared-auth/oauth2/authorize
  check "sign-in is configured" "$(curl -s -m 20 -X POST -H "Origin: $WEB" $WEB/api/session | head -c 200)" '{"error":"sign_in_required"}'
  check "interviewer has the fake device token" "$(socket -H 'X-Device-Token: verify-device-token' $API/agents/pediatric-interviewer/esp32)" 101
  echo "source: $(git rev-parse --short HEAD), $(git status --short | wc -l | tr -d ' ') uncommitted files"
}
doctor
```

Vite serves the working tree, so no build can be out of date and the source line is what you test. Stop at the first `FAIL`. If the proxy fails, another process has the port: clean up and launch again.

## Drive

Follow [features/README.md](features/README.md). Run the files your change touches, or all of them before a release.

## Evidence

Everything goes to `$EVIDENCE`, outside the repository: server logs, screenshots and page snapshots. Pair each action with the state it produced, and open every screenshot.

## Clean up

```sh
pw close
kill $EXAMINER_PID; wait $EXAMINER_PID
kill $API_PID; wait $API_PID   # one at a time: servers that stop together can leave a route entry behind
kill $WEB_PID; wait $WEB_PID
portless list --json   # expect no routes
portless proxy stop
rm -rf "${RUN:?}"
ls -d $EVIDENCE && echo "evidence kept"; git status --short
```

## Report

Give each step, the output that proves it and the paths in `$EVIDENCE`. If a server failed, quote its log. State that shared Auth and the examiner were replaced, and which firmware steps ran. Not covered: real accounts, the live model, grading, audio, the deployed Workers and the board.
