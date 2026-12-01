"""A stand-in for the legacy harness in the tests of the subprocess adapter.

It takes the command line of the legacy bridge and writes the files that the bridge writes. The topic names the
behavior: `completed`, `noreport`, `failed` or `hang`.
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
if arguments["--topic"] == "hang":
    # A child of the stand-in shows whether the adapter stops the whole process group.
    sleeper = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    output.with_suffix(".pids").write_text(json.dumps([os.getpid(), sleeper.pid]), encoding="utf-8")
    time.sleep(120)
elif arguments["--topic"] == "failed":
    print("Task failed: the provider refused the request.", file=sys.stderr)
    sys.exit(1)
elif arguments["--topic"] != "noreport":
    output.write_text("# Report\n\nThe gate closed.\n", encoding="utf-8")
    output.with_suffix(".meta.json").write_text(json.dumps({"mode": "survey"}), encoding="utf-8")
usage.write_text(json.dumps({
    "arguments": arguments,
    "directory": os.getcwd(),
    "cache": os.environ.get("BENCH_CACHE_KEY"),
    "max": os.environ.get("MAX_DURATION"),
}), encoding="utf-8")
