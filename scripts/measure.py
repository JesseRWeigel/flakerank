#!/usr/bin/env python3
"""Measure what flakerank does, without judging whether it is right.

Every number here is an observation: the exact ranking produced for eleven fixed run
histories, the exact quarantine patch produced for the demo suite, and the exact run
records the reporter rebuilds when a recorded history is replayed through it.

Prints the measurements as JSON on stdout and `FINGERPRINT <sha256>` on stderr. The
fingerprint is taken over the canonical JSON, so any change in any of those outputs
moves it.

  measure.py [--out <path>]
"""
import hashlib
import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
HISTORIES = ROOT / "fixtures" / "histories"
DEMO_SUITE = ROOT / "fixtures" / "demo-suite"
CLI = ROOT / "bin" / "flakerank.mjs"
REPLAY = ROOT / "scripts" / "replay_reporter.mjs"

SCENARIOS = [
    "all_broken",
    "deleted_test",
    "demo",
    "duplicate_names",
    "evidence_150runs",
    "evidence_3runs",
    "infra_outlier",
    "interrupted",
    "module_error",
    "same_name_two_files",
    "single_run",
    "unreliable",
]

# Fields of a ranking row that are measurements rather than restatements of the input.
ROW_FIELDS = [
    "file",
    "name",
    "bucket",
    "failures",
    "passes",
    "skips",
    "observations",
    "runsSeen",
    "duplicated",
    "distinctErrors",
    "topError",
    "presentInLastRun",
]


def node(args):
    proc = subprocess.run(
        ["node", *[str(a) for a in args]], capture_output=True, text=True, cwd=str(ROOT)
    )
    if proc.returncode not in (0, 3):
        sys.stderr.write(proc.stderr)
        raise SystemExit(f"node {args} exited {proc.returncode}")
    return proc.stdout, proc.stderr


def r9(x):
    """Nine decimal places: far beyond anything the ranking depends on, and stable."""
    return round(float(x), 9)


def scenario(name):
    path = HISTORIES / f"{name}.json"
    out, err = node([CLI, "rank", "--in", path, "--json"])
    report = json.loads(out)
    rows = []
    for row in report["ranking"]:
        measured = {k: row[k] for k in ROW_FIELDS}
        measured["score"] = r9(row["score"])
        measured["wilsonLow"] = r9(row["wilsonLow"])
        measured["wilsonHigh"] = r9(row["wilsonHigh"])
        measured["failureRate"] = r9(row["failureRate"])
        measured["coverage"] = r9(row["coverage"])
        measured["eligible"] = row["quarantine"]["eligible"]
        measured["blockedBy"] = row["quarantine"]["blockedBy"]
        rows.append(measured)
    md, _ = node([CLI, "rank", "--in", path])
    return {
        "runs": report["runs"],
        "unreliable": report["unreliable"],
        "unreliableReason": report["unreliableReason"],
        "suspectRuns": report["suspectRuns"],
        "runStats": [
            {**s, "failRate": r9(s["failRate"])} for s in report["runStats"]
        ],
        "moduleErrorRuns": report["moduleErrorRuns"],
        "renameCandidates": [
            {**c, "similarity": r9(c["similarity"])} for c in report["renameCandidates"]
        ],
        "ranking": rows,
        "summaryLine": err.strip(),
        "markdown": md,
    }


def quarantine_demo():
    out, err = node(
        [CLI, "quarantine", "--in", HISTORIES / "demo.json", "--root", DEMO_SUITE]
    )
    return {"patch": out, "log": [ln for ln in err.strip().split("\n") if ln]}


def reporter_replay():
    out, _ = node([REPLAY, HISTORIES / "demo.json"])
    return json.loads(out)


def measure():
    return {
        "scenarios": {name: scenario(name) for name in SCENARIOS},
        "quarantine_demo": quarantine_demo(),
        "reporter_replay": reporter_replay(),
    }


def canonical(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def main(argv):
    out_path = None
    if len(argv) == 2 and argv[0] == "--out":
        out_path = pathlib.Path(argv[1])
    elif argv:
        sys.stderr.write(__doc__)
        return 2

    data = measure()
    blob = canonical(data)
    digest = hashlib.sha256(blob.encode("utf-8")).hexdigest()
    text = json.dumps(data, indent=2, sort_keys=True) + "\n"
    if out_path:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(text)
    sys.stdout.write(text)
    sys.stderr.write(f"FINGERPRINT {digest}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
