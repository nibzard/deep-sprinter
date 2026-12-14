set -euo pipefail

# Starts the API and a worker with the stored fixtures in one terminal. This is `bun run dev:api-worker`.
# `bun run dev` starts the web client too. See "Start the three processes with one command" in docs/setup.md.
# The script changes no file of the tree where it starts.

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

WEB=true
if [ "${1:-}" = '--no-web' ]; then WEB=false; shift; fi
if [ "$#" -ne 0 ]; then
  echo "Usage: bash scripts/dev.sh [--no-web]" >&2
  exit 2
fi

free_port() { bun -e "const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }); console.log(s.port); s.stop(true);"; }
# The value of one variable as the API and the worker read it: the environment first, then the `.env` file of the root.
# Bun reads that file for each command, and a variable of the command line has priority over the file.
configured() { bun -e "process.stdout.write(process.env.$1 ?? '')"; }

# Each server listens on a free port of the loopback interface when the variable names no port. The API and the web
# client must agree on the port of the API, so the script selects one port for the two processes.
API_PORT="$(configured PORT)"
if [ -z "$API_PORT" ] || [ "$API_PORT" = '0' ]; then API_PORT="$(free_port)"; fi
API_URL="${DEEP_SPRINTER_API_URL:-http://127.0.0.1:$API_PORT}"
# The web client sends the key of the API. The script gives it the key that the API reads.
API_KEY="$(configured DEEP_SPRINTER_API_KEY)"

API_PID='' WORKER_PID='' WEB_PID=''
STOPPED=false
COUNT=2

stop() {
  # A second call finds no process: the first call cleared the three variables.
  if "$STOPPED"; then return 0; fi
  STOPPED=true
  trap - INT TERM EXIT
  for pid in "$API_PID" "$WORKER_PID" "$WEB_PID"; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  done
  API_PID='' WORKER_PID='' WEB_PID=''
  wait 2>/dev/null || true
}
trap 'stop; exit 130' INT
trap 'stop; exit 143' TERM
trap stop EXIT

echo "The API listens on http://127.0.0.1:$API_PORT and one worker uses the stored fixtures."
PORT="$API_PORT" bun run src/api/index.ts &
API_PID=$!
PROVIDER_MODE=fixture bun run src/worker/index.ts &
WORKER_PID=$!
if "$WEB"; then
  WEB_PORT="${WEB_PORT:-$(free_port)}"
  COUNT=3
  echo "The web client is on http://127.0.0.1:$WEB_PORT."
  DEEP_SPRINTER_API_URL="$API_URL" DEEP_SPRINTER_API_KEY="$API_KEY" \
    bun run --cwd web dev --port "$WEB_PORT" &
  WEB_PID=$!
fi

# The command ends when one process ends. Ctrl+C in a terminal ends each process of the command.
while [ "$(jobs -pr | wc -l)" -eq "$COUNT" ]; do sleep 1; done
echo "A process of the command ended, so the command stops the others." >&2
exit 1
