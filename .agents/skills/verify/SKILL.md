---
name: verify
description: Verify Angry Cat by running the web app and the interviewer Worker locally, signing in as a made-up user and completing a typed interview, plus socket checks on the interviewer Worker and firmware checks without a board. Use before shipping a change to web, worker, shared, simulator or firmware code; skip for docs-only or test-only changes.
---

# Verify Angry Cat

`AGENTS.md` lists the CI commands. This runs both Workers in the local Workers runtime and acts like a real person: sign in, answer, lose the connection, read the review. `web/test/verify/` replaces shared Auth, `worker/test/scripted-interview.ts` replaces the live examiner, and `worker/test/verify/` turns off Cloudflare's remote AI. All credentials are made up.

Both Workers refuse every `fetch`, WebSocket and `node:http` call to another machine (`shared/test/loopback-only.ts`), so neither shared Auth nor the paid model can be reached. Raw sockets (`node:net`, `node:tls`, `cloudflare:sockets`) are not covered; the app uses none. Two things still use the internet: Launch installs packages from npm, and the web server downloads the page's fonts from `fonts.googleapis.com` and `fonts.gstatic.com`. Launch turns off the runtime's own request to `workers.cloudflare.com`.

`pnpm dev` starts the same servers with real secrets and the real model. Do not use it here. Run everything from the repository root, in one zsh or bash shell.

## Launch

The run builds a copy of your working tree, without ignored files such as `.dev.vars` and without any `.env` file, and uses a temporary home folder. Each run has its own proxy, names, ports and Worker registry, so two runs can share a machine or a checkout. After an edit, clean up and launch again. For firmware only, run the first block and go to [firmware.md](features/firmware.md).

```sh
REPO=$PWD EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)} SUMS= WEB_PID= API_PID= EXAMINER_PID=
RUN=$(mktemp -d) && RUN=$(cd "${RUN:?}" && pwd -P) COPY=$RUN/app   # the real path: arduino-cli fails behind a symlink
[ -d "$HOME/Library/Caches" ] && BROWSERS=$HOME/Library/Caches/ms-playwright || BROWSERS=$HOME/.cache/ms-playwright
private() { export HOME="${RUN:?}/home" PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$BROWSERS}"; unset PNPM_HOME XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_STATE_HOME CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID OPERATOR_SUBS; }
iso() { (private && "$@" < /dev/null); }
files() { (cd "$REPO" && comm -23 <(git ls-files -co --exclude-standard | sort -u) <(git ls-files -d | sort -u) | awk '!/\/third_party\// && (/\.env\.schema$/ || !/(^|\/)\.env[^\/]*$/)'); }
sums() { files | (cd "$REPO" && tr '\n' '\0' | xargs -0 shasum 2> /dev/null); }
copy() { [ -n "$RUN" ] && mkdir -p "$EVIDENCE" "$RUN/home" "$1" && : >> "$RUN/procs" && { [ -n "$SUMS" ] || SUMS=$(sums); [ -n "$SUMS" ]; } && files | tar -C "$REPO" -cf - -T - | tar -xf - -C "$1"; }
free() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
tree() { local p; for p in $(pgrep -P $1); do echo $p; tree $p; done; }
# track <pid>: remember this process and all its children, with their start times
track() { ps -ww -o pid=,lstart=,command= -p "$( (echo $1; tree $1) | paste -sd, -)" >> "$RUN/procs"; }
servers() { local p; for p in $WEB_PID $API_PID $EXAMINER_PID; do track $p; done; }
strays() { ps -axww -o pid=,lstart=,command= | grep -F "${RUN:?}/" | grep -vF 'grep -F' >> "$RUN/procs"; }   # started from this run's folder, and not tracked yet
alive() { ps -ww -o pid=,lstart=,command= -p "$(awk '{print $1}' "$RUN/procs" | sort -u | paste -sd, -)" 2> /dev/null | grep -Fxf "$RUN/procs" | awk '{print $1}' | sort -u; }
browser() { (cd "$EVIDENCE" && iso "$RUN/cli/node_modules/.bin/playwright-cli" -s="angry-cat-$PORTLESS_PORT" "$@"); }
portless() { iso "$COPY/node_modules/.bin/portless" "$@"; }
web() { private && cd "$COPY/web" && NEXT_PUBLIC_AGENT_HOST=127.0.0.1:$AGENT_PORT exec ../node_modules/.bin/portless run --no-worktree --name verify.angry-cat vite -c test/verify/vite.config.ts; }
api() { private && cd "$COPY/worker" && exec ../node_modules/.bin/portless run --no-worktree --name api.verify.angry-cat vite -c test/verify/vite.config.ts; }
examiner() { private && cd "$COPY/worker" && PORT=$AGENT_PORT exec node -e 'import("vite").then((v) => v.runnerImport("./test/scripted-interview.ts")).then(({ module }) => module.scriptedInterview().next())'; }
# up <pid> <status> <url> [curl options]: wait for the answer; stop at once if the server died
up() { local p=$1 want=$2 rc=1 i; shift 2; for i in {1..90}; do servers; [ "$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$@")" = $want ] && rc=0 && break; kill -0 $p 2> /dev/null || break; sleep 1; done; servers; [ $rc = 0 ] && echo "up: $1" || echo "FAIL: $1 is not up, read $EVIDENCE"; return $rc; }
start_examiner() { examiner >> "$EVIDENCE/examiner.log" 2>&1 < /dev/null & EXAMINER_PID=$!; up $EXAMINER_PID 426 http://127.0.0.1:$AGENT_PORT/; }
launch() {
  copy "$COPY" && (cd "$COPY" && iso pnpm install --frozen-lockfile && iso npm install --silent --no-audit --no-fund --prefix "$RUN/cli" @playwright/cli@0.1.27) > "$EVIDENCE/install.log" 2>&1 || return 1
  export PORTLESS_STATE_DIR=$RUN/portless PORTLESS_HTTPS=0 PORTLESS_SYNC_HOSTS=0 PORTLESS_PORT=$(free) AGENT_PORT=$(free)
  export CLOUDFLARE_DEV_REGISTRY_PATH=$RUN/registry CLOUDFLARE_CF_FETCH_ENABLED=false VERIFY_STATE=$RUN/state
  export WEB=$(portless get verify.angry-cat --no-worktree) API=$(portless get api.verify.angry-cat --no-worktree)
  portless proxy start && track "$(cat "$PORTLESS_STATE_DIR/proxy.pid")" || return 1
  web > "$EVIDENCE/web.log" 2>&1 < /dev/null & WEB_PID=$!
  api > "$EVIDENCE/api.log" 2>&1 < /dev/null & API_PID=$!
  start_examiner; local ready=$?
  up $API_PID 200 $API/health || ready=1; up $WEB_PID 200 $WEB/ && up $WEB_PID 401 $WEB/api/session -X POST -H "Origin: $WEB" || ready=1
  return $ready
}
```

```sh
launch; echo "launch $?"
```

The examiner speaks WebSocket only, so it has a plain port and answers 426 to HTTP. If the last line is not `launch 0`, read the logs in `$EVIDENCE`, clean up and stop. `verify: shared auth is swapped in …` in `web.log` names the file that held the real address; without such a file the server does not start.

## Doctor

Read-only. Run it after Launch, and again when a result looks odd.

```sh
handshake() { curl -s -o /dev/null -m 3 -w '%{http_code}\n' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$@"; }
refuses() { [ "$(curl -s -m 20 $1/verify/outside)" = "verify: refused a call to https://outside.invalid" ]; }
web_checks() {
  [ -s "$PORTLESS_STATE_DIR/proxy.pid" ] && [ "$(lsof -t -nP -iTCP:$PORTLESS_PORT -sTCP:LISTEN | sort -u)" = "$(cat "$PORTLESS_STATE_DIR/proxy.pid")" ] &&
    portless doctor > "$EVIDENCE/portless.txt" && echo "proxy is ours" &&
    [ "$(portless list --json | jq -r '.routes[] | "\(.hostname) \(.pid)"' | sort)" = "$(printf '%s\n' "api.verify.angry-cat.localhost $API_PID" "verify.angry-cat.localhost $WEB_PID")" ] && echo "routes are ours" &&
    [ "$(lsof -t -nP -iTCP:$AGENT_PORT -sTCP:LISTEN)" = "$EXAMINER_PID" ] && echo "examiner is ours" &&
    [ -n "$SUMS" ] && [ "$SUMS" = "$(sums)" ] && echo "copy is current" &&
    refuses $WEB && refuses $API && echo "both Workers refuse a fetch to other machines" &&
    [ "$(curl -s -m 20 $WEB/api/auth/sign-in/social -H "Origin: $WEB" -H 'Content-Type: application/json' -d '{"provider":"sidequest"}' | jq -r '.url | split("?")[0]')" = $WEB/verify/shared-auth/oauth2/authorize ] && echo "sign-in stays on this machine" &&
    [ "$(curl -s -m 20 -X POST -H "Origin: $WEB" $WEB/api/session)" = '{"error":"sign_in_required"}' ] && echo "sign-in is configured" &&
    [ "$(handshake -H 'X-Device-Token: verify-device-token' $API/agents/pediatric-interviewer/esp32)" = 101 ] && echo "interviewer has the fake device token"
}
doctor() { rm -f "${RUN:-/nowhere}/passed"; "${1:-web}_checks" > "$EVIDENCE/doctor.txt" 2>&1 && echo "${1:-web}" > "$RUN/passed"; cat "$EVIDENCE/doctor.txt"; [ -f "${RUN:-/nowhere}/passed" ] || { echo "STOP: Doctor failed after the last line above"; return 1; }; }
doctor; echo "doctor $?"; git --no-pager log -1 --format='source: %h' && git status --short
```

Expect all eight lines and `doctor 0`. The checks stop at the first that fails, and every later step then refuses to run.

## Drive

Follow [features/README.md](features/README.md). Run the files your change touches, or all of them before a release.

## Evidence

Everything goes to `$EVIDENCE`, outside the repository: server logs, screenshots and page snapshots. Pair each action with the state it produced, and open every screenshot. `grep -h 'refused a call' "$EVIDENCE"/*.log` lists what the Workers tried to call; Doctor's own `outside.invalid` must be the only one.

## Clean up

```sh
cleanup() {
  [ -f "${RUN:-/nowhere}/procs" ] || { echo "nothing to clean up: Launch did not run"; return 1; }
  rm -f "$RUN/passed"; [ -x "$RUN/cli/node_modules/.bin/playwright-cli" ] && browser close
  strays; [ -s "$RUN/portless/proxy.pid" ] && portless proxy stop   # without its own pid file this would stop another run's proxy
  alive | xargs kill 2> /dev/null; for i in {1..20}; do [ -z "$(alive)" ] && break; sleep 0.5; done
  alive | xargs kill -9 2> /dev/null; sleep 0.2; [ -z "$(alive)" ] && echo "all processes stopped" || { echo "FAIL: still running: $(alive)"; return 1; }
  rm -rf "${RUN:?}" || { echo "FAIL: $RUN is not removed"; return 1; }; ls "$EVIDENCE" && echo "evidence kept: $EVIDENCE"; git status --short
}
cleanup
```

Expect `all processes stopped`. This also works after a crash or an interrupted Launch: it stops the processes that Launch recorded in `$RUN/procs` and those that run from `$RUN`, and no others.

## Report

Give each step, the output that proves it and the paths in `$EVIDENCE`. If a server failed, quote its log. State that shared Auth and the examiner were replaced, and which firmware steps ran. Not covered: real accounts, the live model, grading, audio, the deployed Workers and the board.
