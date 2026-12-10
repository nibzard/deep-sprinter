#!/usr/bin/env bash
set -euo pipefail

# Proves that the packages of production alone run the application. The script copies the tree without its
# dependencies, installs the packages of production in the copy, and then runs the migration, the worker in the
# fixture mode and the API on the database of DATABASE_URL. The worker serves that database for a few seconds.
# The script changes no file of the tree where it starts, and it starts no server. The step of CI runs this script.

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PREFIX="${LOOPER_RESOURCE_PREFIX:-ds_production_install}"
CLEANUP="${LOOPER_RESOURCE_CLEANUP_FILE:-}"
API_PID='' WORKER_PID=''
START="$(date +%s)"

fail() { echo "FAIL: $*" >&2; exit 1; }
# Quotes one value for a Bash word.
quote() { printf "'%s'" "${1//\'/\'\\\'\'}"; }
# True while the process runs. A process that ended and waits for `wait` has the state Z.
running() {
  local state
  state="$(awk '/^State:/ { print $2 }' "/proc/$1/status" 2>/dev/null)" || true
  [ -n "$state" ] && [ "$state" != Z ]
}
# The commands of the copy get these four variables and no other one: no key of the caller, and no limit with a value
# that is not a number. `exec` makes the Bun process the child of the script, so the script can stop it by its number.
# The home directory of the caller is `HOME`, or the one of its user in the system when the caller has no `HOME`.
CLEAN=(env -i "PATH=$PATH" "HOME=${HOME:-$(echo ~)}" "TMPDIR=${TMPDIR:-/tmp}" "LANG=${LANG:-C.UTF-8}")
show() { tail -n 30 "$1" >&2 2>/dev/null || true; }

[ -n "${DATABASE_URL:-}" ] || fail 'DATABASE_URL is not set. The script migrates that database and starts the worker and the API on it.'
[ "$(command -v curl)" ] || fail 'curl is not installed.'

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ds-production-install.XXXXXXXX")"
WORK="$(cd -- "$WORK" && pwd -P)"
COPY="$WORK/tree"

cleanup() {
  local status="$1" pid n
  trap '' INT TERM HUP
  set +e
  for pid in "$API_PID" "$WORKER_PID"; do [ -z "$pid" ] || kill -TERM "$pid" 2>/dev/null; done
  for pid in "$API_PID" "$WORKER_PID"; do
    [ -z "$pid" ] && continue
    n=0
    while [ "$n" -lt 150 ] && running "$pid"; do sleep 0.2; n=$((n + 1)); done
    kill -KILL "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
  done
  rm -rf -- "$WORK"
  exit "$status"
}
trap 'cleanup $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# The block stops each process of the copy and removes the directory when the script cannot do it.
if [ -n "$CLEANUP" ]; then
  echo "$PREFIX" > "$WORK/looper-resource-prefix"
  cat >> "$CLEANUP" <<INSTALL_BLOCK
# BEGIN ds-production-install
# The directory of the install of production of this operation. It belongs to the operation when its marker has the prefix.
if [ -f $(quote "$WORK/looper-resource-prefix") ] && [ "\$(cat $(quote "$WORK/looper-resource-prefix") 2>/dev/null)" = $(quote "$PREFIX") ]; then
  for _ds_install_p in /proc/[0-9]*; do
    case "\$(readlink "\$_ds_install_p/cwd" 2>/dev/null)" in $(quote "$COPY")|$(quote "$COPY")/*) kill -KILL "\${_ds_install_p#/proc/}" 2>/dev/null || true ;; esac
  done
  rm -rf -- $(quote "$WORK")
fi
# END ds-production-install

INSTALL_BLOCK
fi

# The copy has no dependency, no file of a secret and no file of the backlog. Bun reads `.env.development`,
# `.env.production` and `.env.test` as it reads `.env`, so the copy has none of the three.
mkdir -p "$COPY"
tar -cf - --exclude=.git --exclude=.env --exclude=.env.local --exclude='.env.*.local' --exclude='*.pem' --exclude='*.key' \
  --exclude=.env.development --exclude=.env.production --exclude=.env.test \
  --exclude=node_modules --exclude=.next --exclude=.venv --exclude=__pycache__ --exclude=dist --exclude=coverage --exclude='*.tsbuildinfo' \
  --exclude=./to-do.json --exclude=./to-do.schema.json --exclude=./to-do.json.context -C "$ROOT" . | tar -xf - -C "$COPY"
[ -f "$COPY/bun.lock" ] || fail 'bun.lock is missing. bun install --frozen-lockfile needs it.'

# An install of production has the packages of "dependencies" only. NODE_ENV can change what Bun installs, so the
# install runs without it. Then the script reads the packages of the copy.
(cd "$COPY" && env -u NODE_ENV bun install --production --frozen-lockfile) > "$WORK/install.log" 2>&1 || { show "$WORK/install.log"; fail 'bun install --production --frozen-lockfile failed in the copy.'; }
for package in typescript @types/bun @types/pg; do
  [ ! -e "$COPY/node_modules/$package" ] || fail "The copy has the package $package of development, so its install is not an install of production."
done
for package in absurd-sdk pg zod; do
  [ -d "$COPY/node_modules/$package" ] || fail "The copy has no package $package, so bun install --production removed a package of production."
done
echo "production install: $(grep -o -E '[0-9]+ packages? installed' "$WORK/install.log" | head -n 1 || echo 'the packages') in the clean copy, and no package of development."

(cd "$COPY" && exec "${CLEAN[@]}" DATABASE_URL="$DATABASE_URL" bun run db:migrate) < /dev/null > "$WORK/migrate.log" 2>&1 || { show "$WORK/migrate.log"; fail 'bun run db:migrate failed in the copy.'; }
echo 'production install: the migration ran on the database of DATABASE_URL.'

(cd "$COPY" && exec "${CLEAN[@]}" DATABASE_URL="$DATABASE_URL" PROVIDER_MODE=fixture bun run src/worker/index.ts) < /dev/null > "$WORK/worker.log" 2>&1 &
WORKER_PID=$!
n=0
until grep -q '"message":"The worker started in the fixture mode.' "$WORK/worker.log" 2>/dev/null; do
  running "$WORKER_PID" || { show "$WORK/worker.log"; fail 'The worker of the copy did not start in the fixture mode.'; }
  n=$((n + 1))
  [ "$n" -lt 300 ] || { show "$WORK/worker.log"; fail 'The worker of the copy did not write its start-up line in 60 seconds.'; }
  sleep 0.2
done
echo 'production install: the worker started in the fixture mode.'

(cd "$COPY" && exec "${CLEAN[@]}" DATABASE_URL="$DATABASE_URL" PORT=0 bun run src/api/index.ts) < /dev/null > "$WORK/api.log" 2>&1 &
API_PID=$!
n=0
until grep -q -E '^deep-sprinter API listening on http://[^ ]+$' "$WORK/api.log" 2>/dev/null; do
  running "$API_PID" || { show "$WORK/api.log"; fail 'The API of the copy did not start.'; }
  n=$((n + 1))
  [ "$n" -lt 300 ] || { show "$WORK/api.log"; fail 'The API of the copy did not write its start-up line in 60 seconds.'; }
  sleep 0.2
done
ORIGIN="$(grep -o -E '^deep-sprinter API listening on http://[^ ]+$' "$WORK/api.log" | head -n 1 | sed -e 's/^deep-sprinter API listening on //')"
for path in /healthz /v1/capabilities; do
  code="$(curl --max-time 10 -s -o /dev/null -w '%{http_code}' "$ORIGIN$path" || true)"
  [ "$code" = 200 ] || { show "$WORK/api.log"; fail "The API of the copy answered $code on $path."; }
done
echo "production install: the API of the copy answered 200 on /healthz and on /v1/capabilities, on $ORIGIN."

# A deployment stops each process with SIGTERM. The two entries end with the status 0.
STATUS_API=0 STATUS_WORKER=0
for pid in "$API_PID" "$WORKER_PID"; do kill -TERM "$pid" 2>/dev/null || true; done
n=0
while [ "$n" -lt 150 ] && { running "$API_PID" || running "$WORKER_PID"; }; do sleep 0.2; n=$((n + 1)); done
for pid in "$API_PID" "$WORKER_PID"; do running "$pid" && kill -KILL "$pid" 2>/dev/null || true; done
wait "$API_PID" 2>/dev/null || STATUS_API=$?
wait "$WORKER_PID" 2>/dev/null || STATUS_WORKER=$?
# The two processes ended, so their numbers can belong to a new process. The cleanup must not signal them.
API_PID='' WORKER_PID=''
[ "$STATUS_API" = 0 ] && [ "$STATUS_WORKER" = 0 ] || { show "$WORK/api.log"; show "$WORK/worker.log"; fail "After SIGTERM, the API ended with the status $STATUS_API and the worker with the status $STATUS_WORKER."; }
echo 'production install: the worker and the API ended with the status 0 after SIGTERM.'
echo "production install passed in $(( $(date +%s) - START )) seconds."
