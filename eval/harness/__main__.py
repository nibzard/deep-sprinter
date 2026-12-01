"""The commands of the evaluation harness. Run them from the repository root with `python3 -B -m eval.harness COMMAND`."""

import argparse
import json
import os
from pathlib import Path

from . import datasets, manifests, scoring
from .modegolden import score_reports

EVAL = Path(__file__).resolve().parents[1]
MANIFESTS = EVAL / "manifests"
DEFAULT_CACHE = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "deep-sprinter" / "datasets"


def write_json(path, value) -> None:
    Path(path).write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Run local evaluation commands. Report generation and grading are separate stages.")
    commands = parser.add_subparsers(dest="command", required=True)

    score = commands.add_parser("score-modegolden", help="Grade the saved reports of a modegolden replay. This stage makes no model call.")
    score.add_argument("--reports", type=Path, required=True, help="The directory with the files <case>.md.")
    score.add_argument("--key", type=Path, default=EVAL / "modegolden" / "key.json")
    score.add_argument("--output", type=Path, required=True)

    fetch = commands.add_parser("fetch-datasets", help="Download the two pinned dataset files into a cache, or confirm that the cache has them.")
    fetch.add_argument("--manifest", type=Path, default=MANIFESTS / "development-v1.json", help="The manifest that pins the datasets.")
    fetch.add_argument("--cache", type=Path, default=DEFAULT_CACHE, help="A directory outside the repository.")

    heldout = commands.add_parser("select-heldout", help="Write the held-out manifest from two pinned dataset files.")
    heldout.add_argument("--development", type=Path, default=MANIFESTS / "development-v1.json")
    heldout.add_argument("--draco", type=Path, required=True, help="The pinned file test.jsonl of DRACO.")
    heldout.add_argument("--researchrubrics", type=Path, required=True, help="The pinned file processed_data.jsonl of ResearchRubrics.")
    heldout.add_argument("--output", type=Path, required=True)

    verdicts = commands.add_parser("score-verdicts", help="Score stored verdict files of one benchmark. This stage makes no model call.")
    verdicts.add_argument("--benchmark", choices=datasets.BENCHMARKS, required=True)
    verdicts.add_argument("--dataset", type=Path, required=True, help="The pinned dataset file of that benchmark.")
    verdicts.add_argument("--verdicts", type=Path, required=True, help="The directory with the files <task id>.jsonl.")
    verdicts.add_argument("--manifest", type=Path, default=MANIFESTS / "development-v1.json", help="The manifest that pins the dataset.")
    verdicts.add_argument(
        "--all-tasks",
        action="store_true",
        help="Score each task of the dataset that has a verdict file. Without it, only the tasks of the manifest are scored.",
    )
    verdicts.add_argument("--output", type=Path, required=True)
    return parser


def fetch_datasets(manifest_path, cache_dir) -> None:
    manifest, _ = manifests.read_manifest(manifest_path, "development")
    for benchmark, pin in manifest["benchmarks"].items():
        path = datasets.fetch_dataset(pin, cache_dir)
        print(f"{benchmark} {path}")


def score_verdicts(args) -> dict:
    pin = manifests.read_manifest(args.manifest, "development")[0]["benchmarks"][args.benchmark]
    tasks = datasets.load_tasks(args.benchmark, datasets.read_rows(args.dataset, pin["sha256"]))
    if not args.all_tasks:
        tasks = datasets.select_tasks(tasks, pin, pin["tasks"])
    return {
        "version": 1,
        "dataset": {name: pin[name] for name in ("publisher", "revision", "file", "sha256")},
        **scoring.score_verdict_files(args.benchmark, tasks, args.verdicts),
    }


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "score-modegolden":
            result = score_reports(args.reports, args.key)
        elif args.command == "select-heldout":
            result = manifests.select_heldout(args.development, {"draco": args.draco, "researchrubrics": args.researchrubrics})
        elif args.command == "score-verdicts":
            result = score_verdicts(args)
        else:
            fetch_datasets(args.manifest, args.cache)
            return
        write_json(args.output, result)
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"{args.command}: {error}\n")


if __name__ == "__main__":
    main()
