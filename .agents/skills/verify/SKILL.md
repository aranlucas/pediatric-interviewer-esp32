---
name: verify
description: Verify Angry Cat by running the web app and the interviewer Worker locally, signing in as a made-up user and completing a typed interview, plus socket checks on the interviewer Worker and firmware checks without a board. Use before shipping a change to web, worker, shared, simulator or firmware code; skip for docs-only or test-only changes.
---

# Verify Angry Cat

`AGENTS.md` lists the CI commands. This runs both Workers in the local Workers runtime and acts like a real person: sign in, answer, lose the connection, read the review. `web/test/verify/` replaces shared Auth, `worker/test/scripted-interview.ts` replaces the live examiner, and `worker/test/verify/` turns off Cloudflare's remote AI. All credentials are made up.

Both Workers refuse every `fetch`, WebSocket and `node:http` call to another machine (`shared/test/loopback-only.ts`), so neither shared Auth nor the paid model can be reached. Raw sockets (`node:net`, `node:tls`, `cloudflare:sockets`) are not covered; the app uses none. Two things still use the internet: Launch installs packages from npm, and the web server downloads the page's fonts from `fonts.googleapis.com` and `fonts.gstatic.com`. Launch turns off the runtime's own request to `workers.cloudflare.com`.

`pnpm dev` starts the same servers with real secrets and the real model. Do not use it here. Run everything from the repository root, in one zsh or bash shell with Python 3 and lsof.

## Launch

The run builds a copy of your working tree, without ignored files such as `.dev.vars` and without any `.env` file, and uses a temporary home folder. Each run has its own proxy, names, ports and Worker registry, so two runs can share a machine or a checkout. After an edit, clean up and launch again. For firmware only, run the first block and go to [firmware.md](features/firmware.md).

```sh
REPO=$PWD RUN= COPY= SUMS= CHECKED= START= SEAL= OWNED= OPENED= WEB_PID= API_PID= EXAMINER_PID= PROXY= PORTLESS_PORT= PORTLESS_STATE_DIR= AGENT_PORT=
identity() { printf '%s\n' "$REPO" "$RUN" "$COPY" "$EVIDENCE" "$$" "$OWNED" "$OPENED" "$WEB_PID" "$API_PID" "$EXAMINER_PID" "$PROXY" "$PORTLESS_PORT" "$PORTLESS_STATE_DIR" "$AGENT_PORT"; }
prepare_run() {
  EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)} && [ -n "$EVIDENCE" ] && [ ! -L "$EVIDENCE" ] && mkdir -p "$EVIDENCE" &&
    EVIDENCE=$(cd "$EVIDENCE" && pwd -P) && RUN=$(mktemp -d) && [ -n "$RUN" ] && RUN=$(cd "$RUN" && pwd -P) || { RUN=; return 1; }
  COPY=$RUN/app; START=$(identity) && SEAL=$START && printf '%s\n' "$SEAL" > "$RUN/.verify-run"
}
valid_run() {
  [ -n "$RUN" ] && [ -n "$SEAL" ] && [ "$COPY" = "$RUN/app" ] && [ -d "$EVIDENCE" ] && [ ! -L "$EVIDENCE" ] &&
    [ "$(cd "$RUN" && pwd -P)" = "$RUN" ] && [ "$(cd "$EVIDENCE" && pwd -P)" = "$EVIDENCE" ] &&
    [ -f "$RUN/.verify-run" ] && [ ! -L "$RUN/.verify-run" ] && [ "$(identity)" = "$SEAL" ] &&
    printf '%s\n' "$START" | cmp - "$RUN/.verify-run"
}
prepare_run
[ -d "$HOME/Library/Caches" ] && BROWSERS=$HOME/Library/Caches/ms-playwright || BROWSERS=$HOME/.cache/ms-playwright
private() { export HOME="${RUN:?}/home" PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$BROWSERS}"; unset PNPM_HOME XDG_CONFIG_HOME XDG_CACHE_HOME XDG_DATA_HOME XDG_STATE_HOME CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID OPERATOR_SUBS; }
iso() { (private && "$@" < /dev/null); }
files() { (cd "$REPO" && comm -23 <(git ls-files -co --exclude-standard | sort -u) <(git ls-files -d | sort -u) | awk '!/\/third_party\// && (/\.env\.schema$/ || !/(^|\/)\.env[^\/]*$/)'); }
sums() { files | (cd "$REPO" && tr '\n' '\0' | xargs -0 shasum 2> /dev/null); }
copy() { valid_run && mkdir -p "$EVIDENCE" "$RUN/home" "$1" && { [ -n "$SUMS" ] || SUMS=$(sums); [ -n "$SUMS" ]; } && files | tar -C "$REPO" -cf - -T - | tar -xf - -C "$1"; }
free() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
remember() {
  local row
  row=$(LC_ALL=C ps -p "$1" -o pid=,ppid=,lstart=) && [ "$(printf '%s\n' "$row" | awk '{print $2}')" = "$$" ] || return 1
  OWNED="${OWNED}
$row"; SEAL=$(identity)
}
inspect_run() {
  valid_run && [ -n "$START" ] || return 1
  case "$(command -v ps):$(command -v lsof):$(command -v python3)" in /*:/*:/*) ;; *) return 1 ;; esac
  LC_ALL=C python3 -I - "$$" "$RUN" "$EVIDENCE" "$OWNED" "$1" "$PORTLESS_PORT" "$AGENT_PORT" <<'PYTHON'
import os, signal, socket, subprocess, sys
shell, run, evidence, saved, action, *ports = sys.argv[1:]
def lines(*args):
    return subprocess.check_output(args, text=True, errors="replace").splitlines()
rows = [line.split(None, 7) for line in lines("ps","-axww","-o","pid=,ppid=,lstart=,command=")]
ps = {r[0]:r for r in rows if len(r)>=7}
cwd, logs, listeners = {}, set(), {}
for line in lines("lsof","-nP","-d","cwd,1,2","-iTCP","-sTCP:LISTEN","-Fpn"):
    if line.startswith("p"): pid = line[1:]
    if line.startswith("f"): fd = line[1:]
    if line.startswith("n"):
        if fd=="cwd": cwd[pid] = line[1:]
        elif line[1:].startswith((run+"/", evidence+"/")): logs.add(pid)
        elif ":" in line: listeners.setdefault(line.rsplit(":",1)[1],set()).add(pid)
for pid in (shell, str(os.getpid())): assert pid in ps and pid in cwd
owned = set()
for row in saved.splitlines():
    if not row: continue
    pid, parent, *start = row.split()
    assert len(start)==5 and int(pid)>1
    if pid in ps:
        assert ps[pid][2:7]==start
        owned.add(pid)
    else:
        try: os.kill(int(pid),0)
        except ProcessLookupError: continue
        sys.exit("Incomplete ps")
while True:
    children = {p for p,r in ps.items() if r[1] in owned} - owned
    if not children: break
    owned.update(children)
for pid in owned: assert (cwd[pid]+"/").startswith(run+"/")
assert logs <= owned and all(p in owned for p,c in cwd.items() if (c+"/").startswith(run+"/"))
assert all(p in owned or all(x not in r[-1] for x in (run+"/log",run+"/app/")) for p,r in ps.items())
for port in filter(None, ports):
    assert listeners.get(port,set()) <= owned
    if port not in listeners:
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
            sock.bind(("127.0.0.1",int(port)))
if action.startswith("child:"):
    target = action[6:]
    assert target in owned and ps[target][1]==shell
    owned = {target}
if action!="check":
    for pid in owned:
        if ps[pid][1] in owned: continue
        current = lines("ps","-ww","-p",pid,"-o","lstart=,command=")
        assert current[0].split(None,5)==ps[pid][2:]
        os.kill(int(pid),signal.SIGTERM)
for pid in owned: print(*ps[pid][:7])
print("complete")
PYTHON
}
stop_child() { valid_run && [ -n "$1" ] && inspect_run "child:$1" > /dev/null; }
snapshot_run() {
  local rows
  rows=$(inspect_run check) && [ "${rows##*complete}" = "" ] && [ -n "$rows" ] && OWNED=${rows%complete} && SEAL=$(identity)
}
proxy_ready() {
  [ ! -L "$RUN/portless" ] && [ ! -L "$RUN/portless/proxy.pid" ] && [ -n "$PROXY" ] &&
    [ "$(cat "$RUN/portless/proxy.pid")" = "$PROXY" ] && portless doctor > "$EVIDENCE/portless.txt" &&
    grep -Fq "PID file points to the responding proxy process: $PROXY" "$EVIDENCE/portless.txt"
}
start_proxy() {
  local i
  valid_run && [ "$PORTLESS_STATE_DIR" = "$RUN/portless" ] && [ ! -L "$PORTLESS_STATE_DIR" ] && [ -n "$PORTLESS_PORT" ] || return 1
  (cd "$COPY" && export HOME=$RUN/home && exec node_modules/.bin/portless proxy start --foreground) > "$EVIDENCE/proxy.log" 2>&1 & PROXY=$!
  remember "$PROXY" || return 1
  for i in {1..50}; do [ -s "$RUN/portless/proxy.pid" ] && proxy_ready && return 0; sleep 0.2; done
  return 1
}
browser() { valid_run || return 1; if [ "$1" = open ]; then OPENED=$RUN; SEAL=$(identity); fi; (cd "$EVIDENCE" && iso "$RUN/cli/node_modules/.bin/playwright-cli" -s="angry-cat-${RUN##*/}" "$@"); }
portless() { iso "$COPY/node_modules/.bin/portless" "$@"; }
web() { private && cd "$COPY/web" && NEXT_PUBLIC_AGENT_HOST=127.0.0.1:$AGENT_PORT exec ../node_modules/.bin/portless run --no-worktree --name verify.angry-cat vite -c test/verify/vite.config.ts; }
api() { private && cd "$COPY/worker" && exec ../node_modules/.bin/portless run --no-worktree --name api.verify.angry-cat vite -c test/verify/vite.config.ts; }
examiner() { private && cd "$COPY/worker" && PORT=$AGENT_PORT exec node -e 'import("vite").then((v) => v.runnerImport("./test/scripted-interview.ts")).then(({ module }) => module.scriptedInterview().next())'; }
# up <pid> <status> <url> [curl options]: wait for the answer; stop at once if the server died
up() { local p=$1 want=$2 rc=1 i; shift 2; for i in {1..90}; do [ "$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$@")" = $want ] && rc=0 && break; kill -0 $p 2> /dev/null || break; sleep 1; done; snapshot_run || return 1; [ $rc = 0 ] && echo "up: $1" || echo "FAIL: $1 is not up, read $EVIDENCE"; return $rc; }
start_examiner() { valid_run || return 1; examiner >> "$EVIDENCE/examiner.log" 2>&1 < /dev/null & EXAMINER_PID=$! ; remember "$EXAMINER_PID" && up "$EXAMINER_PID" 426 http://127.0.0.1:$AGENT_PORT/; }
launch() {
  copy "$COPY" && (cd "$COPY" && iso pnpm install --frozen-lockfile && iso npm install --silent --no-audit --no-fund --prefix "$RUN/cli" @playwright/cli@0.1.27) > "$EVIDENCE/install.log" 2>&1 || return 1
  export PORTLESS_STATE_DIR=$RUN/portless PORTLESS_HTTPS=0 PORTLESS_SYNC_HOSTS=0 PORTLESS_PORT=$(free) AGENT_PORT=$(free)
  export CLOUDFLARE_DEV_REGISTRY_PATH=$RUN/registry CLOUDFLARE_CF_FETCH_ENABLED=false VERIFY_STATE=$RUN/state
  SEAL=$(identity)
  export WEB=$(portless get verify.angry-cat --no-worktree) API=$(portless get api.verify.angry-cat --no-worktree)
  start_proxy || return 1
  web > "$EVIDENCE/web.log" 2>&1 < /dev/null & WEB_PID=$!
  remember "$WEB_PID" || return 1
  api > "$EVIDENCE/api.log" 2>&1 < /dev/null & API_PID=$!
  remember "$API_PID" || return 1
  start_examiner; local ready=$?
  up $API_PID 200 $API/health || ready=1; up $WEB_PID 200 $WEB/ && up $WEB_PID 401 $WEB/api/session -X POST -H "Origin: $WEB" || ready=1
  return $ready
}
```

```sh
launch && echo "launch 0"
```

The examiner speaks WebSocket only, so it has a plain port and answers 426 to HTTP. If the last line is not `launch 0`, read the logs in `$EVIDENCE`, clean up and stop. `verify: shared auth is swapped in …` in `web.log` names the file that held the real address; without such a file the server does not start.

## Doctor

Read-only. Run it after Launch, and again when a result looks odd.

```sh
handshake() { curl -s -o /dev/null -m 3 -w '%{http_code}\n' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$@"; }
refuses() { [ "$(curl -s -m 20 $1/verify/outside)" = "verify: refused a call to https://outside.invalid" ]; }
web_checks() {
  proxy_ready && echo "proxy is ours" &&
    [ "$(portless list --json | jq -r '.routes[] | "\(.hostname) \(.pid)"' | sort)" = "$(printf '%s\n' "api.verify.angry-cat.localhost $API_PID" "verify.angry-cat.localhost $WEB_PID")" ] && echo "routes are ours" &&
    [ "$(lsof -t -nP -iTCP:$AGENT_PORT -sTCP:LISTEN)" = "$EXAMINER_PID" ] && echo "examiner is ours" &&
    [ -n "$SUMS" ] && [ "$SUMS" = "$(sums)" ] && echo "copy is current" &&
    refuses $WEB && refuses $API && echo "both Workers refuse a fetch to other machines" &&
    [ "$(curl -s -m 20 $WEB/api/auth/sign-in/social -H "Origin: $WEB" -H 'Content-Type: application/json' -d '{"provider":"sidequest"}' | jq -r '.url | split("?")[0]')" = $WEB/verify/shared-auth/oauth2/authorize ] && echo "sign-in stays on this machine" &&
    [ "$(curl -s -m 20 -X POST -H "Origin: $WEB" $WEB/api/session)" = '{"error":"sign_in_required"}' ] && echo "sign-in is configured" &&
    [ "$(handshake -H 'X-Device-Token: verify-device-token' $API/agents/pediatric-interviewer/esp32)" = 101 ] && echo "interviewer has the fake device token"
}
doctor() { valid_run && rm -f "$RUN/passed" && snapshot_run || return 1; "${1:-web}_checks" > "$EVIDENCE/doctor.txt" 2>&1 && echo "${1:-web}" > "$RUN/passed"; cat "$EVIDENCE/doctor.txt"; [ -f "${RUN:-/nowhere}/passed" ] || { echo "STOP: Doctor failed after the last line above"; return 1; }; }
doctor && echo "doctor 0"
```

Expect all eight lines and `doctor 0`. The checks stop at the first that fails, and every later step then refuses to run.

## Drive

Follow [features/README.md](features/README.md). Run the files your change touches, or all of them before a release.

## Evidence

Everything goes to `$EVIDENCE`, outside the repository: server logs, screenshots and page snapshots. Pair each action with the state it produced, and open every screenshot. `grep -h 'refused a call' "$EVIDENCE"/*.log` lists what the Workers tried to call; Doctor's own `outside.invalid` must be the only one.

## Clean up

```sh
cleanup() {
  local live i
  snapshot_run || return 1
  [ ! -L "$RUN/portless" ] && [ ! -L "$RUN/portless/proxy.pid" ] || return 1
  if [ -e "$RUN/portless/proxy.pid" ]; then [ -n "$PROXY" ] && [ "$(cat "$RUN/portless/proxy.pid")" = "$PROXY" ] || return 1; fi
  if [ -n "$OPENED" ]; then [ "$OPENED" = "$RUN" ] && browser close || return 1; OPENED=; SEAL=$(identity); fi
  for i in {1..10}; do
    live=$(inspect_run stop) || return 1
    [ "$live" = complete ] && break
    sleep 0.5
  done
  [ "$live" = complete ] && valid_run && rm -rf "${RUN:?}" && [ -d "$EVIDENCE" ] && echo "all processes stopped; evidence kept: $EVIDENCE" && git status --short
}
cleanup
```

Use the same shell. Launch saves child PIDs and start times. Cleanup checks their working directories and descendants. An unrelated log writer blocks cleanup. If ownership or inspection fails, keep the run and logs for inspection. Never retry with a guessed PID.

## Report

Give each step, the output that proves it and the paths in `$EVIDENCE`. If a server failed, quote its log. State that shared Auth and the examiner were replaced, and which firmware steps ran. Not covered: real accounts, the live model, grading, audio, the deployed Workers and the board.
