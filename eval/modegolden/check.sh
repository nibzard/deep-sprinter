#!/usr/bin/env bash
# Replays the four modegolden cases two times. The replays must be identical, and their scores must equal the
# expected scores. The exit status is 0 when both hold, and 1 when a comparison fails.
# Usage: bash eval/modegolden/check.sh [OUTPUT_DIR]   The default output directory is eval/out/modegolden.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
output=${1:-$root/eval/out/modegolden}
if [[ "$output" != /* ]]; then output=$PWD/$output; fi
cd "$root"

mkdir -p "$output"
for entry in "$output"/*; do
  [[ -e "$entry" ]] || continue
  name=$(basename "$entry")
  if [[ "$name" != run-1 && "$name" != run-2 ]]; then
    echo "modegolden: $output holds \"$name\". A replay did not write it, so give an empty directory." >&2
    exit 2
  fi
done
rm -rf -- "$output/run-1" "$output/run-2"

for run in run-1 run-2; do
  bun --no-env-file run eval/modegolden/generate.ts "$output/$run"
  python3 -B -m eval.harness score-modegolden --reports "$output/$run" --output "$output/$run/scores.json"
done

status=0
diff -r "$output/run-1" "$output/run-2" || status=1
diff -u "$root/eval/modegolden/expected-scores.json" "$output/run-1/scores.json" || status=1
if [[ "$status" -ne 0 ]]; then
  echo "modegolden: the two replays differ, or their scores differ from eval/modegolden/expected-scores.json." >&2
  exit 1
fi
echo "modegolden: two replays are identical, and their scores equal the expected scores. Output: $output"
