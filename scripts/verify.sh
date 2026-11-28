set -euo pipefail

# Steps 1 to 4 of the quickstart in README.md, on a copy of this tree with one private PostgreSQL server.
# The script changes no file of the tree where it starts.

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
PREFIX="${LOOPER_RESOURCE_PREFIX:-ds_verify}"
COMPOSE_PROJECT="${PREFIX}_db"
CLEANUP="${LOOPER_RESOURCE_CLEANUP_FILE:-}"
# A caller can name a server on the local host. The script then starts none.
GIVEN_URL="${TEST_DATABASE_URL:-}"

# The result depends on the tree and on the `.env` of the copy. So the database variables, the endpoints and the
# credentials of the caller do not reach the commands in the copy. No test can spend money with a key of the caller.
UNSET=(DATABASE_URL TEST_DATABASE_URL SPIKE_PG_BIN SPIKE_TMPDIR HOST PORT NODE_ENV FORCE_COLOR
  PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE
  COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PATH_SEPARATOR COMPOSE_PROFILES COMPOSE_ENV_FILES POSTGRES_PORT)
for name in $(compgen -e | grep -E '_API_KEY$|_BASE_URL$' || true); do UNSET+=("$name"); done
UNSET_ARGS=()
for name in "${UNSET[@]}"; do UNSET_ARGS+=(-u "$name"); done
unset "${UNSET[@]}"

SERVER='' URL='' PGPORT='' PG_DIR='' PG_PID='' COMPOSE_UP=false PGBIN=''
COMPOSE=() STEP_PID='' STEP=0 LOG=''
WORK="$(mktemp -d "${TMPDIR:-/tmp}/ds-verify.XXXXXXXX")"
WORK="$(cd -- "$WORK" && pwd -P)"
COPY="$WORK/clean"
START="$(date +%s)"

fail() { echo "FAIL: $*" >&2; exit 1; }
tail_log() { tail -n 40 "$1" >&2 2>/dev/null || true; }
# Quotes one value for a YAML string and for a Bash word.
yaml_quote() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
quote() { printf "'%s'" "${1//\'/\'\\\'\'}"; }
free_port() { bun -e "const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }); console.log(s.port); s.stop(true);"; }
# True while the process runs. A process that ended and waits for `wait` has the state Z.
running() {
  local state
  state="$(awk '/^State:/ { print $2 }' "/proc/$1/status" 2>/dev/null)" || true
  [ -n "$state" ] && [ "$state" != Z ]
}
# Adds the block on the standard input to the cleanup script of Looper. Call it before the resource exists.
# Looper runs that script under `set -e` after this script ends.
add_cleanup() { [ -n "$CLEANUP" ] || return 0; cat >> "$CLEANUP"; }

# Runs a command in the background with a time limit, and waits. A signal that ends the script does not wait for
# the command. `timeout` is the leader of the process group of the command, so `cleanup` stops the whole group.
limited() {
  local limit="$1" log="$2" status=0
  shift 2
  timeout -k 10 "$limit" "$@" > "$log" 2>&1 < /dev/null &
  STEP_PID=$!
  wait "$STEP_PID" || status=$?
  STEP_PID=''
  return "$status"
}

# Runs one command of the quickstart in the copy. The copy has its own `.env` and its own temporary directory.
step() {
  local limit="$1" status=0
  shift
  STEP=$((STEP + 1)); LOG="$WORK/step-$STEP.log"
  echo "copy, limit of $limit seconds: $*"
  limited "$limit" "$LOG" env "${UNSET_ARGS[@]}" NO_COLOR=1 TMPDIR="$WORK/tmp" sh -c 'cd "$1" && shift && exec "$@"' sh "$COPY" "$@" || status=$?
  if [ "$status" -ne 0 ]; then
    grep -E '^\(fail\) ' "$LOG" | tail -n 25 >&2 || true
    tail_log "$LOG"
    fail "$* ended with status $status in the copy. 124 is the end of the time limit."
  fi
}

cleanup() {
  local status="$1" p n
  trap '' INT TERM HUP
  set +e
  if [ -n "$STEP_PID" ]; then
    kill -TERM -- "-$STEP_PID" 2>/dev/null
    n=0
    while [ "$n" -lt 100 ] && running "$STEP_PID"; do sleep 0.1; n=$((n + 1)); done
    kill -KILL -- "-$STEP_PID" 2>/dev/null
    wait "$STEP_PID" 2>/dev/null
  fi
  for p in /proc/[0-9]*; do
    case "$(readlink "$p/cwd" 2>/dev/null)" in "$COPY"|"$COPY"/*) kill -KILL "${p#/proc/}" 2>/dev/null ;; esac
  done
  if [ -n "$PG_PID" ]; then
    kill -INT "$PG_PID" 2>/dev/null
    n=0
    while [ "$n" -lt 100 ] && running "$PG_PID"; do sleep 0.1; n=$((n + 1)); done
    kill -KILL "$PG_PID" 2>/dev/null
    wait "$PG_PID" 2>/dev/null
  fi
  if [ "$COMPOSE_UP" = true ]; then
    timeout 60 docker compose --project-name "$COMPOSE_PROJECT" down --volumes --remove-orphans >/dev/null 2>&1
  fi
  rm -rf -- "$WORK"
  exit "$status"
}
trap 'cleanup $?' EXIT
# A signal ends the script with the status of that signal, and the trap on EXIT then removes each resource.
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

case "$WORK" in "$ROOT"|"$ROOT"/*) fail "the temporary directory $WORK is in the tree. Set TMPDIR to a directory outside the tree." ;; esac
# Bun 1.4.4 installs without a lockfile and does not fail with `--frozen-lockfile`. A tree without a lockfile must fail.
for lock in bun.lock web/bun.lock; do
  [ -f "$ROOT/$lock" ] || [ -f "$ROOT/${lock}b" ] || fail "$lock is missing. bun install --frozen-lockfile needs it (quickstart step 3)."
done

# Step 1 of the quickstart: one private PostgreSQL server.
if [ -n "$GIVEN_URL" ]; then
  host="$(bun -e 'try { console.log(new URL(process.argv[1]).hostname) } catch { console.log("invalid") }' "$GIVEN_URL" 2>/dev/null)"
  case "$host" in
    ''|localhost|127.0.0.1|'\[::1\]'|/*)
      SERVER=given
      URL="$GIVEN_URL"
      echo 'PostgreSQL server: the server of TEST_DATABASE_URL'
      ;;
    *)
      fail "TEST_DATABASE_URL names the server on '$host'. The verify command uses a server on the local host only. Unset the variable to start a private server."
      ;;
  esac
else
  if command -v docker >/dev/null 2>&1 && timeout 20 docker info >/dev/null 2>&1 && timeout 20 docker compose version >/dev/null 2>&1; then
    SERVER=compose
  else
    PGBIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$PGBIN" ] && [ -x "$PGBIN/initdb" ] && [ -x "$PGBIN/postgres" ] && [ -x "$PGBIN/pg_isready" ] && [ -x "$PGBIN/createdb" ] && [ "$(id -u)" != 0 ]; then
      SERVER=cluster
    else
      fail 'no PostgreSQL server is available: Docker with Compose is not usable, and /usr/lib/postgresql has no server binaries, or the script runs as root.'
    fi
  fi
fi

if [ "$SERVER" = compose ]; then
  : > "$WORK/compose.env"
  # Compose reads no `.env` of the tree, and it labels the container for the Docker cleanup of Looper.
  cat > "$WORK/compose.labels.yml" <<EOF
services:
  postgres:
    labels:
      io.looper.resource-prefix: "$(yaml_quote "$PREFIX")"
      io.looper.artifact: "$(yaml_quote "${LOOPER_ARTIFACT_DIR:-}")"
EOF
  COMPOSE=(docker compose --project-name "$COMPOSE_PROJECT" --project-directory "$ROOT" --env-file "$WORK/compose.env"
    -f "$ROOT/docker-compose.yml" -f "$WORK/compose.labels.yml")
  add_cleanup <<EOF
# BEGIN ds-verify-compose
# The Compose project of this operation. The block removes the project when each of its containers has the label
# io.looper.resource-prefix with the prefix of this operation.
_ds_verify_containers="\$(docker ps -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" 2>/dev/null || true)"
_ds_verify_other="\$(docker inspect --format '{{index .Config.Labels "io.looper.resource-prefix"}}' \$_ds_verify_containers 2>/dev/null | grep -c -v -x $(quote "$PREFIX") || true)"
if [ "\$_ds_verify_other" = 0 ]; then
  timeout 20 docker compose --project-name $(quote "$COMPOSE_PROJECT") down --volumes --remove-orphans >/dev/null 2>&1 || true
fi
# END ds-verify-compose

EOF
  COMPOSE_UP=true
  limited 180 "$WORK/compose-up.log" "${COMPOSE[@]}" up -d || { tail_log "$WORK/compose-up.log"; fail 'docker compose up -d failed (quickstart step 1)'; }
  line="$("${COMPOSE[@]}" port postgres 5432 2>/dev/null | head -n 1 || true)"
  case "$line" in
    127.0.0.1:[0-9]*) PGPORT="${line#127.0.0.1:}" ;;
    *) fail "docker compose port postgres 5432 printed '$line'. docker-compose.yml must publish the database on 127.0.0.1." ;;
  esac
  n=0
  until "${COMPOSE[@]}" exec -T postgres pg_isready -U postgres -d deep_sprinter >/dev/null 2>&1; do
    n=$((n + 1))
    [ "$n" -lt 60 ] || { tail_log "$WORK/compose-up.log"; fail 'the Compose database did not become ready in 30 seconds'; }
    sleep 0.5
  done
  echo "private PostgreSQL server: Compose project $COMPOSE_PROJECT on 127.0.0.1:$PGPORT"
fi

if [ "$SERVER" = cluster ]; then
  PG_DIR="$WORK/pg"
  mkdir -p "$PG_DIR"
  echo "$PREFIX" > "$PG_DIR/looper-resource-prefix"
  add_cleanup <<EOF
# BEGIN ds-verify-cluster
# The directory belongs to this operation only when its marker has the resource prefix.
if [ -f $(quote "$PG_DIR/looper-resource-prefix") ] && [ "\$(cat $(quote "$PG_DIR/looper-resource-prefix") 2>/dev/null)" = $(quote "$PREFIX") ]; then
  if [ -f $(quote "$PG_DIR/data/postmaster.pid") ]; then
    _ds_verify_pid="\$(head -n 1 $(quote "$PG_DIR/data/postmaster.pid") 2>/dev/null || true)"
    if [ -n "\$_ds_verify_pid" ] && [ -e "/proc/\$_ds_verify_pid/cmdline" ] && grep -q -a -F -- $(quote "$PG_DIR/data") "/proc/\$_ds_verify_pid/cmdline"; then
      kill -INT "\$_ds_verify_pid" 2>/dev/null || true
      _ds_verify_n=0
      while [ "\$_ds_verify_n" -lt 50 ] && [ -e "/proc/\$_ds_verify_pid" ]; do sleep 0.2; _ds_verify_n=\$((_ds_verify_n + 1)); done
      kill -9 "\$_ds_verify_pid" 2>/dev/null || true
    fi
  fi
  rm -rf -- $(quote "$PG_DIR")
fi
# END ds-verify-cluster

EOF
  "$PGBIN/initdb" -D "$PG_DIR/data" -U postgres --auth=trust --no-sync --no-locale -E UTF8 > "$WORK/initdb.log" 2>&1 || { tail_log "$WORK/initdb.log"; fail 'initdb of the private cluster failed'; }
  PGPORT="$(free_port)"
  # The cluster has no Unix socket, so its directory can have a long path.
  "$PGBIN/postgres" -D "$PG_DIR/data" -p "$PGPORT" -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off -c synchronous_commit=off > "$WORK/postgres.log" 2>&1 &
  PG_PID=$!
  n=0
  until "$PGBIN/pg_isready" -h 127.0.0.1 -p "$PGPORT" -q -t 2 >/dev/null 2>&1; do
    running "$PG_PID" || { tail_log "$WORK/postgres.log"; fail 'the private PostgreSQL cluster stopped at its start'; }
    n=$((n + 1))
    [ "$n" -lt 50 ] || { tail_log "$WORK/postgres.log"; fail 'the private PostgreSQL cluster did not become ready'; }
    sleep 0.2
  done
  reported="$(sed -n '4p' "$PG_DIR/data/postmaster.pid" 2>/dev/null || true)"
  [ "$reported" = "$PGPORT" ] || fail "the private cluster reports the port '$reported' and not $PGPORT."
  "$PGBIN/createdb" -h 127.0.0.1 -p "$PGPORT" -U postgres deep_sprinter || fail 'createdb failed on the private cluster.'
  echo "private PostgreSQL server: cluster from $PGBIN on 127.0.0.1:$PGPORT"
fi

if [ "$SERVER" != given ]; then URL="postgresql://postgres:postgres@127.0.0.1:$PGPORT/deep_sprinter"; fi

# Step 2 of the quickstart on a copy of the tree: `.env` from `.env.example`, with the URL of the server.
# A script that stops with SIGKILL cannot stop the commands of the copy. The block stops each process in the copy.
add_cleanup <<EOF
# BEGIN ds-verify-processes
# The processes that run in the copy of this operation, for example a test of a script that stopped.
for _ds_verify_p in /proc/[0-9]*; do
  case "\$(readlink "\$_ds_verify_p/cwd" 2>/dev/null)" in $(quote "$COPY")|$(quote "$COPY")/*) kill -KILL "\${_ds_verify_p#/proc/}" 2>/dev/null || true ;; esac
done
# END ds-verify-processes

EOF
mkdir -p "$COPY" "$WORK/tmp"
# The copy has no secret, no dependency and no output that `.gitignore` names, and no file of the backlog.
tar -cf - --exclude=.git --exclude=.env --exclude=.env.local --exclude='.env.*.local' --exclude='*.pem' --exclude='*.key' \
  --exclude=node_modules --exclude=.next --exclude=.venv --exclude=__pycache__ --exclude=dist --exclude=coverage --exclude='*.tsbuildinfo' \
  --exclude=./to-do.json --exclude=./to-do.schema.json --exclude=./to-do.json.context -C "$ROOT" . | tar -xf - -C "$COPY"
if [ -f "$COPY/.env.example" ]; then cp "$COPY/.env.example" "$COPY/.env"; else : > "$COPY/.env"; fi
[ -z "$(tail -c 1 "$COPY/.env")" ] || echo '' >> "$COPY/.env"
for key in DATABASE_URL TEST_DATABASE_URL; do
  if grep -q "^$key=" "$COPY/.env"; then
    awk -v k="$key" -v v="$URL" 'index($0, k "=") == 1 { print k "=" v; next } { print }' "$COPY/.env" > "$WORK/env.tmp"
    mv "$WORK/env.tmp" "$COPY/.env"
  else
    echo "$key=$URL" >> "$COPY/.env"
  fi
done
echo "copy of the tree: $COPY"

# Steps 3 and 4 of the quickstart.
step 600 bun install --frozen-lockfile
step 600 bun install --frozen-lockfile --cwd web
step 900 bun run typecheck
step 2400 bun run test

ran="$(grep -c -E '^Ran [0-9]+ tests? across [0-9]+ files?' "$LOG" || true)"
passes="$(grep -E '^[[:space:]]+[0-9]+ pass$' "$LOG" | awk '{ t += $1 } END { print t + 0 }' || true)"
fails="$(grep -E '^[[:space:]]+[0-9]+ fail$' "$LOG" | awk '{ t += $1 } END { print t + 0 }' || true)"
[ "${ran:-0}" -ge 1 ] || { tail_log "$LOG"; fail 'bun run test printed no summary line.'; }
echo "bun run test: $passes pass, $fails fail, in $ran summary lines."
[ "$fails" = 0 ] || fail "bun run test reported $fails failed test(s)."
echo "verify passed in $(( $(date +%s) - START )) seconds."
