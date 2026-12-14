set -euo pipefail

# ABOUTME: Starts a command in a session of the credential proxy of Varlock, so that the process holds no key.
# ABOUTME: Usage from any directory: bash scripts/proxy.sh <command> [argument ...]. This is how `bun run dev:worker:live` starts the worker.
# docs/setup.md, "The keys of the providers in a password store", has the details. The script changes no file of the tree.

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

# A variable of the environment has priority over the store, and the proxy puts that value on the wire. Thus the script
# removes each key that `.env.schema` binds to a host before the session starts. Then `.env` or the password store gives
# each value. A test compares this list with the schema.
exec env -u ANTHROPIC_API_KEY -u CEREBRAS_API_KEY -u EXA_API_KEY -u PARALLEL_API_KEY -u PERPLEXITY_API_KEY \
  -u TYPESAFE_API_KEY varlock proxy run --inject vars -- "$@"
