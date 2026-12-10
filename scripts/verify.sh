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
# The variables that a step needs above the environment that `step` makes.
STEP_ENV=()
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

# Prints the message of each failed test in the log of a step. Bun prints that message at the point of the failure,
# before the line `(fail)` of the test, so the end of the log does not have it.
# The message starts at a line `error:` (or `TypeError:`, `ProviderError:` and so on), or at the line after the
# marker `^` of the lines of the source, and it ends at its lines `at`.
# One test has at most `max_lines` lines here: its line `(fail)` and the lines of its message without the blank
# lines and the context lines of a difference, with at most `max_positions` lines `at`. The lines of the source come
# before the message, so they are not here. Bun prints the message of a test that reached its time limit after its
# line `(fail)`.
# Looper keeps the last 24 lines and 2,048 bytes of the output of a check as the context of a failure
# (`maxFailureContextLines` and `maxFailureContextBytes` in `internal/looper/failure.go` of Looper 0.12.1).
# So the lines of one test have at most `max_bytes` bytes. A line that has more than `max_line` bytes ends with `…`
# after a cut. The lines `at` keep their bytes before the other lines of the message.
# The section has the blocks of at most `max_tests` tests and at most `max_total` lines with its heading.
# Bun lists the failed tests again at the end of the run. Each test has one block here, and its name comes one time
# in the list of the names.
# The bytes are counted in the locale C, and a cut removes the part of a character of more than one byte.
failed_messages() {
  LC_ALL=C awk -v max_tests=25 -v max_lines=12 -v max_positions=2 -v max_line=240 -v max_bytes=1600 -v max_total=300 '
    function is_result(line) { return line ~ /^\((pass|fail|skip|todo)\) / }
    function is_start(line) { return line ~ /^([A-Za-z_$][A-Za-z0-9_$.]*)?[Ee]rror:/ }
    function is_position(line) { return line ~ /^ *at .*:[0-9]+:[0-9]+\)?$/ }
    function is_list(line) { return line ~ /^[0-9]+ tests? (failed|skipped|todo):$/ }
    # True for the line `(fail)` of a test that Bun lists again at the end of the run. That list comes after its line
    # with the count, and no line of a message comes between them.
    function is_repeat(    i) {
      if (!listed) return 0
      for (i = hi; i >= lo; i--) if (reg[i] !~ /^ *$/ && !is_list(reg[i])) return 0
      return 1
    }
    # Returns the line with at most `cap` bytes.
    function cut(line, cap) {
      if (length(line) <= cap) return line
      line = substr(line, 1, cap - 3)
      sub(partial, "", line)
      return line "…"
    }
    # Adds one line at the end of the block of the current test. The block has at most `budget` bytes, and the line
    # has at most `cap` bytes, or only `budget` limits it when `cap` is 0. A line with less than 8 bytes left is not
    # added.
    function add(line, cap,    room) {
      room = budget - bytes - 1
      if (cap == 0 || cap > room) cap = room
      if (length(line) > cap && cap < 8) return
      line = cut(line, cap)
      lines[count, ++size] = line
      bytes += length(line) + 1
    }
    # Makes the block of one failed test from the lines before its line `(fail)`: from the first line of its message
    # to its lines `at`.
    function keep(name,    s, i, f, n, positions, reserved) {
      count++
      names[count] = name
      size = 0; bytes = 0; budget = max_bytes
      add(name, max_line)
      # Bun prints the message after the marker `^` of the lines of the source. That line is the start when no line
      # has the form above, for example `Name: ...` of an error with another name.
      s = 0
      for (i = hi; i >= lo; i--) if (is_start(reg[i])) { s = i; break }
      if (!s && mark >= lo) s = mark
      plain[count] = !s
      if (!s) { sizes[count] = size; return }
      # Bun prints the lines `at` of a message at its end. The block keeps the last `max_positions` of them, and their
      # bytes are reserved for the other lines of the message.
      f = hi + 1
      while (f > s + 1 && is_position(reg[f - 1])) f--
      if (hi - f + 1 > max_positions) f = hi - max_positions + 1
      for (i = f; i <= hi; i++) {
        positions[++n] = cut(reg[i], max_line)
        reserved += length(positions[n]) + 1
      }
      budget = max_bytes - reserved
      add(reg[s], max_line)
      for (i = s + 1; i < f; i++) {
        # A line of the context of a difference starts with a space. A line `at` that starts with a space is a line
        # of the message.
        if (reg[i] ~ /^ / && !is_position(reg[i])) continue
        if (reg[i] ~ /^@@/ || reg[i] ~ /^ *$/) continue
        if (size + n >= max_lines) break
        add(reg[i], max_line)
      }
      budget = max_bytes
      for (i = 1; i <= n; i++) add(positions[i], 0)
      sizes[count] = size
    }
    BEGIN {
      high = ""
      for (i = 128; i < 256; i++) high = high sprintf("%c", i)
      # The bytes 0x80 to 0xBF continue a character of two bytes or more. The three classes start a character of two,
      # three and four bytes. `partial` is the part of such a character at the end of a cut line.
      cont = "[" substr(high, 1, 64) "]"
      partial = "([" substr(high, 65, 32) "]|[" substr(high, 97, 16) "]" cont "|[" substr(high, 113, 16) "]" cont cont ")$"
      lo = 1; hi = 0; count = 0; mark = 0
    }
    {
      if (is_result($0)) {
        # Bun lists the failed tests again at the end of the run when many lines come after the last failure.
        if ($0 ~ /^\(fail\) / && is_repeat()) {
          lo = 1; hi = 0; mark = 0
          next
        }
        listed = 0
        after_fail = 0
        if ($0 ~ /^\(fail\) /) {
          after_fail = 1
          keep($0)
        }
        lo = 1; hi = 0; mark = 0
        next
      }
      if (is_list($0)) listed = 1
      if (after_fail) {
        after_fail = 0
        # Bun prints the message of a test that reached its time limit after its line `(fail)`, and no line before.
        # The block of that test has its name only. A line that the next test prints comes at the same place, so only
        # a block with its name only takes the next line.
        if (plain[count] && $0 ~ /^ *\^/) {
          size = 0; bytes = 0; budget = max_bytes
          add(names[count], max_line)
          add($0, max_line)
          sizes[count] = size
          next
        }
      }
      # Bun does not cut a difference, so the line of the error can be far before the line `(fail)`.
      reg[++hi] = $0
      if (hi > lo && reg[hi - 1] ~ /^ *\^/) mark = hi
      if (hi - lo >= 20000) delete reg[lo++]
    }
    END {
      # The blocks of the last failed tests, in the order of the log, while the section has at most `max_total` lines.
      used = 1; shown = 0
      for (t = count; t >= 1 && shown < max_tests; t--) {
        if (used + sizes[t] > max_total) break
        used += sizes[t]; shown++; first = t
      }
      if (!shown) exit
      printf "messages of the failed tests (%d of %d, at most %d lines for each, a cut line ends with …):\n", shown, count, max_lines
      for (t = first; t <= count; t++) for (j = 1; j <= sizes[t]; j++) print lines[t, j]
    }
  ' "$1"
}

# Prints what the log of a failed step shows: the names of the failed tests, the end of the log and the message of
# each failed test.
report() {
  grep -E '^\(fail\) ' "$1" | awk '!seen[$0]++' | tail -n 25 >&2 || true
  tail_log "$1"
  failed_messages "$1" >&2 || true
}

# Runs one command of the quickstart in the copy. The copy has its own `.env` and its own temporary directory.
# A step gets the variables of `STEP_ENV` after the variables that the script removes.
step() {
  local limit="$1" status=0
  shift
  STEP=$((STEP + 1)); LOG="$WORK/step-$STEP.log"
  echo "copy, limit of $limit seconds: $*"
  limited "$limit" "$LOG" env "${UNSET_ARGS[@]}" NO_COLOR=1 TMPDIR="$WORK/tmp" ${STEP_ENV[@]+"${STEP_ENV[@]}"} sh -c 'cd "$1" && shift && exec "$@"' sh "$COPY" "$@" || status=$?
  if [ "$status" -ne 0 ]; then
    report "$LOG"
    fail "$* ended with status $status in the copy. 124 is the end of the time limit."
  fi
}

# Keeps the log of the database of Compose when the run fails. The cleanup removes the container, and the container
# holds that log. So the log goes to its own directory, and that directory stays after the run. A failed run needs the
# directory once, so its name has the number of the process.
# A run of Looper has a directory of artifacts. The log goes there, because the cleanup of Looper removes the
# temporary resources after the operation, and the log must be there for the review of a failed check. Without that
# directory, the log is next to the directory of work, and the block in the cleanup of Looper removes it after the
# operation.
keep_compose_log() {
  local artifacts="${LOOPER_ARTIFACT_DIR:-}" parent dir
  [ "$COMPOSE_UP" = true ] || return 0
  if [ -n "$artifacts" ] && [ -d "$artifacts" ] && [ -w "$artifacts" ]; then
    parent="$artifacts"
  else
    parent="${TMPDIR:-/tmp}"
    add_cleanup <<CLEANUP_BLOCK
# BEGIN ds-verify-postgres-log
# The directory of the log of the Compose database of this operation. It belongs to the operation when its marker has the prefix.
if [ -f $(quote "$parent/ds-verify-postgres-log.$$/looper-resource-prefix") ] && [ "\$(cat $(quote "$parent/ds-verify-postgres-log.$$/looper-resource-prefix") 2>/dev/null)" = $(quote "$PREFIX") ]; then
  rm -rf -- $(quote "$parent/ds-verify-postgres-log.$$")
fi
# END ds-verify-postgres-log

CLEANUP_BLOCK
  fi
  dir="$parent/ds-verify-postgres-log.$$"
  if ! mkdir -- "$dir"; then
    echo "FAIL: the run failed, and the script cannot make the directory $dir for the log of the PostgreSQL container." >&2
    return 0
  fi
  [ "$parent" = "$artifacts" ] || echo "$PREFIX" > "$dir/looper-resource-prefix"
  if timeout 60 "${COMPOSE[@]}" logs --no-color postgres > "$dir/postgres.log" 2>&1 && [ -s "$dir/postgres.log" ]; then
    echo "FAIL: the run failed. The log of the PostgreSQL container of Compose is in $dir/postgres.log" >&2
  else
    echo "FAIL: the run failed, and docker compose logs gave no log of the PostgreSQL container: $(tail -n 3 "$dir/postgres.log" 2>/dev/null | tr '\n' ' ')" >&2
  fi
}

cleanup() {
  local status="$1" p n
  trap '' INT TERM HUP
  set +e
  [ "$status" -eq 0 ] || keep_compose_log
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

# Step 2 of the quickstart: one private PostgreSQL server.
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
  limited 180 "$WORK/compose-up.log" "${COMPOSE[@]}" up -d || { tail_log "$WORK/compose-up.log"; fail 'docker compose up -d failed (quickstart step 2)'; }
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

# Step 1 of the quickstart on a copy of the tree: `.env` from `.env.example`, with the URL of the server.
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
# Bun reads `.env.development`, `.env.production` and `.env.test` as it reads `.env`, so the copy has none of the
# three. The copy keeps `.env.example`, so the exclusions name the files and not `.env.*`.
tar -cf - --exclude=.git --exclude=.env --exclude=.env.local --exclude='.env.*.local' --exclude='*.pem' --exclude='*.key' \
  --exclude=.env.development --exclude=.env.production --exclude=.env.test \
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
# Each step replaces `LOG`. The summary of the tests reads the log of that step, so it keeps its own name.
TEST_LOG="$LOG"
ran="$(grep -c -E '^Ran [0-9]+ tests? across [0-9]+ files?' "$TEST_LOG" || true)"
passes="$(grep -E '^[[:space:]]+[0-9]+ pass$' "$TEST_LOG" | awk '{ t += $1 } END { print t + 0 }' || true)"
fails="$(grep -E '^[[:space:]]+[0-9]+ fail$' "$TEST_LOG" | awk '{ t += $1 } END { print t + 0 }' || true)"
[ "${ran:-0}" -ge 1 ] || { tail_log "$TEST_LOG"; fail 'bun run test printed no summary line.'; }
echo "bun run test: $passes pass, $fails fail, in $ran summary lines."
[ "$fails" = 0 ] || { report "$TEST_LOG"; fail "bun run test reported $fails failed test(s)."; }

# The two checks of the evaluation (eval/README.md). They need the server of the tests: the replay makes a private
# database on it and removes it at its end, and the tests of the service of the benchmark do the same. The script
# starts one server for the run. `step` removes TEST_DATABASE_URL from the environment of the caller, so each step
# here gets the URL of the server of this run. CI gives the same server to the same two commands.
STEP_ENV=(TEST_DATABASE_URL="$URL")
# The tests of Python need Bun. A test of the service of the benchmark ends with the removal of its database, and
# that removal makes the server write its data to the disk. That write can stall under load, so the limit has one
# long stall for each of the tests of the service, above the time of a run without a stall.
step 900 python3 -B -m unittest discover -s eval/tests
step 900 bun run modegolden
echo "verify passed in $(( $(date +%s) - START )) seconds."
