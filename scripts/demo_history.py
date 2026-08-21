#!/usr/bin/env python3
"""Assemble a history file from a directory of run-*.json files.

Used to turn seven real vitest runs into `fixtures/histories/demo.json`. verify.sh runs
the demo suite for real and compares the result against the checked-in file, so the
fixture cannot drift away from what vitest actually produces.

  demo_history.py <run-dir> [--note "..."]
"""
import json
import pathlib
import re
import sys

NOTE = ("Seven real runs of fixtures/demo-suite through the reporter. "
        "Run 4 had FLAKERANK_INFRA=1 set, which is a stand-in for the CI box falling over.")


def natural(name):
    return [int(p) if p.isdigit() else p for p in re.split(r"(\d+)", name)]


def main(argv):
    if not argv:
        print(__doc__, file=sys.stderr)
        return 2
    d = pathlib.Path(argv[0])
    note = NOTE
    if len(argv) >= 3 and argv[1] == "--note":
        note = argv[2]
    runs = []
    for p in sorted(d.glob("run-*.json"), key=lambda p: natural(p.name)):
        run = json.loads(p.read_text())
        run["commit"] = ""
        runs.append(run)
    if not runs:
        print(f"no run-*.json in {d}", file=sys.stderr)
        return 1
    doc = {"schema": "flakerank/history@1", "note": note, "runs": runs}
    sys.stdout.write(json.dumps(doc, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
