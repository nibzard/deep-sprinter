"""A stand-in for the legacy harness in the tests of the subprocess adapter and of the legacy batch.

It takes the command line of the legacy bridge and writes the files that the bridge writes. The topic names the
behavior: `completed`, `noreport`, `failed`, `long-error`, `empty-report`, `one-byte` or `hang`. A child with
`long-error` ends with a long text of error. A child with `empty-report` writes a report that has no content. A child
with `one-byte` writes a report of one byte. A child that hangs ends by itself after `HANG_SECONDS`, so that a test
cannot wait forever. With the environment variable `STUB_LOG`, the stand-in adds one line to that file for each run.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import time

arguments = dict(zip(sys.argv[1::2], sys.argv[2::2]))
output = Path(arguments["--output"])
usage = Path(arguments["--usage-output"])
output.parent.mkdir(parents=True, exist_ok=True)
if os.environ.get("STUB_LOG"):
    with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as log:
        log.write(json.dumps({"topic": arguments["--topic"], "cache": os.environ.get("BENCH_CACHE_KEY")}) + "\n")
HANG_SECONDS = 20
if arguments["--topic"] == "hang":
    # A child of the stand-in shows whether the adapter stops the whole process group.
    sleeper = subprocess.Popen([sys.executable, "-c", f"import time; time.sleep({HANG_SECONDS})"])
    output.with_suffix(".pids").write_text(json.dumps([os.getpid(), sleeper.pid]), encoding="utf-8")
    # A line each tenth of a second shows when the stand-in stopped.
    with output.with_suffix(".heartbeat").open("a", encoding="utf-8") as heartbeat:
        for _ in range(HANG_SECONDS * 10):
            heartbeat.write(f"{time.time()}\n")
            heartbeat.flush()
            time.sleep(0.1)
elif arguments["--topic"] == "failed":
    print("Task failed: the provider refused the request.", file=sys.stderr)
    sys.exit(1)
elif arguments["--topic"] == "long-error":
    print("E" * 900, file=sys.stderr)
    sys.exit(2)
elif arguments["--topic"] == "empty-report":
    output.write_text("", encoding="utf-8")
elif arguments["--topic"] == "one-byte":
    output.write_text("x", encoding="utf-8")
elif arguments["--topic"] != "noreport":
    output.write_text("# Report\n\nThe gate closed.\n", encoding="utf-8")
    output.with_suffix(".meta.json").write_text(json.dumps({"mode": "survey"}), encoding="utf-8")
usage.write_text(json.dumps({
    "arguments": arguments,
    "directory": os.getcwd(),
    "cache": os.environ.get("BENCH_CACHE_KEY"),
    "max": os.environ.get("MAX_DURATION"),
}), encoding="utf-8")
