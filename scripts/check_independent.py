#!/usr/bin/env python3
"""Recompute the published ranking without touching the implementation.

This file re-derives every number in `results/measurements.json` from the run histories
using a second implementation written in Python from the documented rules. If the two
agree, the ranking is a property of the histories rather than a property of one program.

Three things keep it honest:

1. An `ast` walk over its own import graph. If it can reach anything inside this project,
   or shell out, or read a `.mjs` file, it refuses to run. The walk is proved against
   `scripts/probes/probe_*.py`: six that must be REFUSED and one that must be ACCEPTED.
2. A runtime guard on `open()` that raises for any path under `src/` or `bin/`.
3. Hand-written expectations, checked against both implementations, so that two
   implementations agreeing on a wrong answer still fails.
"""
import ast
import builtins
import json
import math
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SELF = pathlib.Path(__file__).resolve()
PROBES = ROOT / "scripts" / "probes"
FORBIDDEN_DIRS = (ROOT / "src", ROOT / "bin")

# ---------------------------------------------------------------------------
# 1. import-graph analysis
# ---------------------------------------------------------------------------

# Assembled at runtime so that this file does not match its own rule about naming the
# implementation. A literal here would make the checker refuse itself.
IMPL_EXT = "." + "mjs"
SHELLS = {"subprocess", "runpy", "pty", "multiprocessing"}
OS_EXEC = {"system", "popen", "execv", "execve", "execl", "spawnv", "spawnl"}


def local_module_names():
    """Module names that would resolve to a file inside this project."""
    names = set()
    for p in ROOT.rglob("*.py"):
        if "node_modules" in p.parts:
            continue
        names.add(p.stem)
    for p in ROOT.rglob("*" + IMPL_EXT):
        if "node_modules" in p.parts:
            continue
        names.add(p.stem)
    names.discard(SELF.stem)
    return names


def analyse(path):
    """Return a list of reasons this module may not be part of an independent check."""
    local = local_module_names()
    tree = ast.parse(pathlib.Path(path).read_text(), filename=str(path))
    reasons = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                top = alias.name.split(".")[0]
                if top in local:
                    reasons.append(f"imports project module {alias.name!r}")
                if top in SHELLS:
                    reasons.append(f"imports {alias.name!r}, which can run the implementation")
        elif isinstance(node, ast.ImportFrom):
            if node.level and node.level > 0:
                dots = "." * node.level
                reasons.append(f"relative import {dots}{node.module or ''} reaches into the project")
            mod = (node.module or "").split(".")[0]
            if mod in local:
                reasons.append(f"imports from project module {node.module!r}")
            if mod in SHELLS:
                reasons.append(f"imports from {node.module!r}, which can run the implementation")
        elif isinstance(node, ast.Call):
            name = call_name(node.func)
            if name in ("importlib.import_module", "__import__"):
                reasons.append(f"{name}() can name a module at runtime, so it cannot be checked here")
            if name in (f"os.{fn}" for fn in OS_EXEC):
                reasons.append(f"{name}() can run the implementation")
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            if node.value.endswith(IMPL_EXT):
                reasons.append(f"mentions the implementation file {node.value!r}")
    return sorted(set(reasons))


def call_name(func):
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        base = call_name(func.value)
        return f"{base}.{func.attr}" if base else func.attr
    return ""


def prove_refusal():
    """The analyser is worth nothing unless it is shown refusing and shown accepting."""
    expected = {
        "probe_direct.py": True,
        "probe_from.py": True,
        "probe_relative.py": True,
        "probe_importlib.py": True,
        "probe_subprocess.py": True,
        "probe_readsource.py": True,
        "probe_clean.py": False,
    }
    found = sorted(p.name for p in PROBES.glob("probe_*.py"))
    if found != sorted(expected):
        raise SystemExit(f"probe set changed: expected {sorted(expected)}, found {found}")
    for name, should_refuse in sorted(expected.items()):
        reasons = analyse(PROBES / name)
        if should_refuse and not reasons:
            raise SystemExit(f"{name} should have been refused and was not")
        if not should_refuse and reasons:
            raise SystemExit(f"{name} should have been accepted, refused for: {reasons}")
        verdict = "REFUSED" if reasons else "ACCEPTED"
        detail = f" ({reasons[0]})" if reasons else ""
        print(f"  probe {name}: {verdict}{detail}")
    mine = analyse(SELF)
    if mine:
        raise SystemExit(f"this checker fails its own rule: {mine}")
    print("  probe check_independent.py: ACCEPTED (it is allowed to check itself)")

    # The static walk cannot see a read that happens at runtime, so the runtime guard is
    # shown working too: once refusing, once allowing.
    blocked = ROOT / "src" / ("rank" + IMPL_EXT)
    try:
        open(blocked).close()
    except PermissionError:
        print(f"  runtime guard: REFUSED to open src/{blocked.name}")
    else:
        raise SystemExit("the runtime guard let a read of the implementation through")
    allowed = ROOT / "fixtures" / "histories" / "evidence_3runs.json"
    with open(allowed) as fh:
        fh.read(1)
    print("  runtime guard: ALLOWED fixtures/histories/evidence_3runs.json")


# ---------------------------------------------------------------------------
# 2. runtime guard
# ---------------------------------------------------------------------------

_real_open = builtins.open


def guarded_open(file, *args, **kwargs):
    try:
        resolved = pathlib.Path(file).resolve()
    except TypeError:
        return _real_open(file, *args, **kwargs)
    for d in FORBIDDEN_DIRS:
        if d == resolved or d in resolved.parents:
            raise PermissionError(f"independent check may not read {resolved}")
    return _real_open(file, *args, **kwargs)


builtins.open = guarded_open


# ---------------------------------------------------------------------------
# 3. a second implementation of the ranking
# ---------------------------------------------------------------------------

Z = 1.96
MIN_RUNS_FOR_BROKEN = 3
THRESHOLD = 0.2
MIN_COVERAGE = 0.5
SUSPECT_RATE = 0.5
SUSPECT_MARGIN = 0.4
SUSPECT_MIN_RUNS = 3
SUSPECT_MIN_TESTS = 4
MAX_SUSPECT_FRACTION = 1 / 3
RENAME_SIMILARITY = 0.6
BUCKET_ORDER = ["flaky", "broken", "insufficient", "no_evidence", "stable"]


def wilson(f, n, z=Z):
    if n == 0:
        return 0.0, 1.0
    z2 = z * z
    denom = n + z2
    centre = (f + z2 / 2) / denom
    half = (z / denom) * math.sqrt((f * (n - f)) / n + z2 / 4)
    return max(0.0, centre - half), min(1.0, centre + half)


def median(xs):
    if not xs:
        return 0.0
    s = sorted(xs)
    mid = len(s) // 2
    return s[mid] if len(s) % 2 else (s[mid - 1] + s[mid]) / 2


def dice(a, b):
    if a == b:
        return 1.0
    if len(a) < 2 or len(b) < 2:
        return 0.0
    ga, gb = {}, {}
    for s, g in ((a, ga), (b, gb)):
        for i in range(len(s) - 1):
            g[s[i:i + 2]] = g.get(s[i:i + 2], 0) + 1
    shared = sum(min(c, gb[k]) for k, c in ga.items() if k in gb)
    return 2 * shared / (sum(ga.values()) + sum(gb.values()))


def pct(x):
    return f"{x * 100:.1f}%"


def rank(runs):
    stats = []
    for r in runs:
        passed = sum(1 for t in r["tests"] if t["status"] == "passed")
        failed = sum(1 for t in r["tests"] if t["status"] == "failed")
        n = passed + failed
        stats.append({"runId": r["runId"], "passed": passed, "failed": failed, "n": n,
                      "failRate": 0.0 if n == 0 else failed / n})

    suspect = {}
    for i, r in enumerate(runs):
        reasons = []
        if r["status"] == "interrupted":
            reasons.append("run reported status=interrupted")
        if r.get("unhandledErrors", 0) > 0:
            reasons.append(
                f"run reported {r['unhandledErrors']} unhandled error(s) outside any test"
            )
        s = stats[i]
        if len(runs) >= SUSPECT_MIN_RUNS and s["n"] >= SUSPECT_MIN_TESTS and s["failRate"] >= SUSPECT_RATE:
            others = [x["failRate"] for j, x in enumerate(stats) if j != i]
            base = median(others)
            if s["failRate"] - base >= SUSPECT_MARGIN:
                reasons.append(
                    f"{s['failed']} of {s['n']} tests failed ({pct(s['failRate'])}), against a "
                    f"median of {pct(base)} across the other {len(others)} runs"
                )
        if reasons:
            suspect[r["runId"]] = reasons

    usable = [r for r in runs if r["runId"] not in suspect]
    unreliable = len(runs) > 0 and len(suspect) > len(runs) * MAX_SUSPECT_FRACTION

    tests = {}
    for r in runs:
        per_run = {}
        seen = set()
        for t in r["tests"]:
            key = (t["file"], t["name"])
            entry = tests.setdefault(key, {"passed": 0, "failed": 0, "skipped": 0,
                                           "seen_in": [], "duplicated": False, "errors": {}})
            if key in seen:
                entry["duplicated"] = True
            seen.add(key)
            worst = {"skipped": 0, "passed": 1, "failed": 2}
            prev = per_run.get(key)
            if prev is None or worst[t["status"]] > worst[prev["status"]]:
                per_run[key] = {"status": t["status"], "error": t["error"] or (prev or {}).get("error", "")}
            elif not per_run[key]["error"]:
                per_run[key]["error"] = t["error"]
        if r["runId"] in suspect:
            continue
        for key, v in per_run.items():
            entry = tests[key]
            entry["seen_in"].append(r["runId"])
            if v["status"] == "passed":
                entry["passed"] += 1
            elif v["status"] == "failed":
                entry["failed"] += 1
                if v["error"]:
                    entry["errors"][v["error"]] = entry["errors"].get(v["error"], 0) + 1
            else:
                entry["skipped"] += 1

    last_usable = usable[-1]["runId"] if usable else None
    rows = []
    for (file, name), e in tests.items():
        n = e["passed"] + e["failed"]
        low, high = wilson(e["failed"], n)
        if n == 0:
            bucket = "no_evidence"
        elif e["failed"] == 0:
            bucket = "stable"
        elif e["failed"] < n:
            bucket = "flaky"
        elif n >= MIN_RUNS_FOR_BROKEN:
            bucket = "broken"
        else:
            bucket = "insufficient"
        top = ""
        best = -1
        for msg in sorted(e["errors"]):
            if e["errors"][msg] > best:
                top, best = msg, e["errors"][msg]
        rows.append({
            "file": file, "name": name, "bucket": bucket,
            "score": low if bucket == "flaky" else 0.0,
            "wilsonLow": low, "wilsonHigh": high,
            "failures": e["failed"], "passes": e["passed"], "skips": e["skipped"],
            "observations": n, "failureRate": 0.0 if n == 0 else e["failed"] / n,
            "runsSeen": len(e["seen_in"]),
            "coverage": 0.0 if not usable else len(e["seen_in"]) / len(usable),
            "presentInLastRun": last_usable is not None and last_usable in e["seen_in"],
            "duplicated": e["duplicated"],
            "distinctErrors": len(e["errors"]), "topError": top,
        })

    rows.sort(key=lambda r: (BUCKET_ORDER.index(r["bucket"]), -r["score"], -r["failures"],
                             -r["observations"], r["file"], r["name"]))

    renames = find_renames(rows, usable)
    renamed_away = {(c["file"], c["disappeared"]) for c in renames}

    for row in rows:
        blocked = []
        if unreliable:
            blocked.append("history is unreliable")
        if row["bucket"] != "flaky":
            blocked.append(f"bucket is {row['bucket']}, not flaky")
        if row["score"] < THRESHOLD:
            blocked.append(f"score {row['score']:.4f} is below the threshold {THRESHOLD}")
        if row["coverage"] < MIN_COVERAGE:
            blocked.append(f"seen in only {row['runsSeen']} of the usable runs")
        if not row["presentInLastRun"]:
            blocked.append("not present in the most recent usable run")
        if row["duplicated"]:
            blocked.append("the same full name appears more than once in a run")
        if (row["file"], row["name"]) in renamed_away:
            blocked.append("looks like it was renamed rather than deleted")
        row["eligible"] = not blocked
        row["blockedBy"] = blocked

    return {
        "runs": {"total": len(runs), "usable": len(usable),
                 "ids": [r["runId"] for r in runs],
                 "usableIds": [r["runId"] for r in usable]},
        "unreliable": unreliable,
        "suspectRuns": [{"runId": k, "reasons": v} for k, v in suspect.items()],
        "runStats": stats,
        "renameCandidates": renames,
        "ranking": rows,
    }


def find_renames(rows, usable):
    index = {r["runId"]: i for i, r in enumerate(usable)}
    span = {}
    for r in usable:
        i = index[r["runId"]]
        for t in r["tests"]:
            key = (t["file"], t["name"])
            first, last = span.get(key, (10 ** 9, -1))
            span[key] = (min(first, i), max(last, i))
    last_idx = len(usable) - 1
    gone = [(k, v) for k, v in span.items() if v[1] < last_idx]
    arrived = [(k, v) for k, v in span.items() if v[0] > 0]
    out = []
    for (file, name), (_, glast) in sorted(gone):
        best = None
        for (afile, aname), (afirst, _) in sorted(arrived):
            if afile != file or afirst <= glast:
                continue
            sim = dice(name, aname)
            if sim < RENAME_SIMILARITY:
                continue
            if best is None or sim > best[0] or (sim == best[0] and aname < best[1]):
                best = (sim, aname, usable[afirst]["runId"])
        if best:
            out.append({"file": file, "disappeared": name,
                        "lastSeenRun": usable[glast]["runId"],
                        "appeared": best[1], "appearedAtRun": best[2],
                        "similarity": best[0]})
    out.sort(key=lambda c: (-c["similarity"], c["file"], c["disappeared"]))
    return out


# ---------------------------------------------------------------------------
# 4. comparison against the published measurements
# ---------------------------------------------------------------------------

EPS = 1e-9
FLOAT_FIELDS = ["score", "wilsonLow", "wilsonHigh", "failureRate", "coverage"]
EXACT_FIELDS = ["file", "name", "bucket", "failures", "passes", "skips", "observations",
                "runsSeen", "duplicated", "distinctErrors", "topError", "presentInLastRun",
                "eligible", "blockedBy"]


def load_history(name):
    doc = json.loads((ROOT / "fixtures" / "histories" / f"{name}.json").read_text())
    runs = doc["runs"] if isinstance(doc, dict) and "runs" in doc else [doc]
    for r in runs:
        r.setdefault("unhandledErrors", 0)
        for t in r["tests"]:
            t.setdefault("error", "")
    return runs


def compare(name, published, mine):
    problems = []
    if len(published["ranking"]) != len(mine["ranking"]):
        problems.append(
            f"{name}: {len(published['ranking'])} rows published, {len(mine['ranking'])} recomputed"
        )
        return problems
    for i, (p, m) in enumerate(zip(published["ranking"], mine["ranking"])):
        for f in EXACT_FIELDS:
            if p[f] != m[f]:
                problems.append(f"{name}: row {i} field {f}: published {p[f]!r}, recomputed {m[f]!r}")
        for f in FLOAT_FIELDS:
            if abs(p[f] - m[f]) > EPS:
                problems.append(f"{name}: row {i} field {f}: published {p[f]}, recomputed {m[f]}")
    if published["runs"] != mine["runs"]:
        problems.append(f"{name}: run accounting differs: {published['runs']} vs {mine['runs']}")
    if published["unreliable"] != mine["unreliable"]:
        problems.append(f"{name}: unreliable flag differs")
    if published["suspectRuns"] != mine["suspectRuns"]:
        problems.append(
            f"{name}: suspect runs differ: {published['suspectRuns']} vs {mine['suspectRuns']}"
        )
    pubren = [{**c, "similarity": round(c["similarity"], 9)} for c in published["renameCandidates"]]
    minren = [{**c, "similarity": round(c["similarity"], 9)} for c in mine["renameCandidates"]]
    if pubren != minren:
        problems.append(f"{name}: rename candidates differ: {pubren} vs {minren}")
    return problems


# Hand-written expectations. These are not derived from either implementation; they are
# what the scenarios were built to show, written out by hand.
EXPECTATIONS = [
    ("demo", "top of the ranking", lambda r: r["ranking"][0]["name"] == "api > handles a 500 from upstream"),
    ("demo", "top score is 5 failures in 6 runs", lambda r: (r["ranking"][0]["failures"], r["ranking"][0]["observations"]) == (5, 6)),
    ("demo", "the wilson bound for 5 of 6 is 0.4365", lambda r: abs(r["ranking"][0]["score"] - 0.4365) < 5e-5),
    ("demo", "the infrastructure run is excluded", lambda r: [s["runId"] for s in r["suspectRuns"]] == ["4"]),
    ("demo", "six of seven runs are usable", lambda r: r["runs"]["usable"] == 6),
    ("demo", "exactly two tests are quarantined", lambda r: sum(1 for x in r["ranking"] if x["eligible"]) == 2),
    ("demo", "the always-failing test is broken and not quarantined",
     lambda r: next(x for x in r["ranking"] if x["name"] == "api > parses the v2 receipt")["bucket"] == "broken"),
    ("demo", "the test that ran once is insufficient",
     lambda r: next(x for x in r["ranking"] if x["name"] == "parses the v1 receipt")["bucket"] == "insufficient"),
    ("demo", "the skipped test has no evidence",
     lambda r: next(x for x in r["ranking"] if x["name"] == "api > sorts results by relevance")["bucket"] == "no_evidence"),
    ("demo", "the rename is reported", lambda r: len(r["renameCandidates"]) == 1),
    ("evidence_3runs", "one failure in three scores 0.0615",
     lambda r: abs(r["ranking"][0]["score"] - 0.0615) < 5e-5),
    ("evidence_3runs", "and is not quarantined", lambda r: not r["ranking"][0]["eligible"]),
    ("evidence_150runs", "fifty failures in a hundred and fifty scores 0.2629",
     lambda r: abs(r["ranking"][0]["score"] - 0.2629) < 5e-5),
    ("evidence_150runs", "and is quarantined", lambda r: r["ranking"][0]["eligible"]),
    # The published measurement is rounded to nine decimals, so the comparison is made
    # at that resolution rather than at the resolution of a double.
    ("evidence_150runs", "at the same failure rate as the three-run history",
     lambda r: abs(r["ranking"][0]["failureRate"] - 1 / 3) < 1e-9),
    ("all_broken", "no run is excluded", lambda r: r["suspectRuns"] == []),
    ("all_broken", "every test is broken", lambda r: all(x["bucket"] == "broken" for x in r["ranking"])),
    ("all_broken", "nothing is quarantined", lambda r: not any(x["eligible"] for x in r["ranking"])),
    ("infra_outlier", "the wipeout run is excluded", lambda r: [s["runId"] for s in r["suspectRuns"]] == ["4"]),
    ("infra_outlier", "five of the six tests come out stable",
     lambda r: sum(1 for x in r["ranking"] if x["bucket"] == "stable") == 5),
    ("interrupted", "the interrupted run is excluded", lambda r: [s["runId"] for s in r["suspectRuns"]] == ["3"]),
    ("unreliable", "the history is declared unreliable", lambda r: r["unreliable"]),
    ("unreliable", "and nothing is quarantined", lambda r: not any(x["eligible"] for x in r["ranking"])),
    ("single_run", "a single failing run is insufficient, not broken",
     lambda r: sorted({x["bucket"] for x in r["ranking"]}) == ["insufficient", "stable"]),
    ("deleted_test", "the deleted test was seen in two runs of five",
     lambda r: next(x for x in r["ranking"] if x["name"] == "helper cleans up")["runsSeen"] == 2),
    ("deleted_test", "and is not quarantined",
     lambda r: not next(x for x in r["ranking"] if x["name"] == "helper cleans up")["eligible"]),
    ("duplicate_names", "the duplicated name is flaky above the threshold",
     lambda r: r["ranking"][0]["score"] >= THRESHOLD),
    ("duplicate_names", "and is still not quarantined", lambda r: not r["ranking"][0]["eligible"]),
    ("same_name_two_files", "the same name in two files is two tests",
     lambda r: len([x for x in r["ranking"] if x["name"] == "renders"]) == 2),
    ("same_name_two_files", "and only the one that flaked is flaky",
     lambda r: next(x for x in r["ranking"] if x["name"] == "renders" and x["file"] == "t/b.test.js")["bucket"] == "stable"),
    ("module_error", "the run with a load failure is still usable", lambda r: r["runs"]["usable"] == 4),
    ("module_error", "the tests it lost have three observations",
     lambda r: next(x for x in r["ranking"] if x["name"] == "charlie")["observations"] == 3),
]


def main():
    print("import-graph analysis:")
    prove_refusal()

    measurements = json.loads((ROOT / "results" / "measurements.json").read_text())
    published = measurements["scenarios"]

    problems = []
    recomputed = {}
    for name in sorted(published):
        mine = rank(load_history(name))
        recomputed[name] = mine
        problems.extend(compare(name, published[name], mine))
    print(f"recomputed {len(published)} scenarios from the histories in Python")

    checked = 0
    for name, label, fn in EXPECTATIONS:
        for source, tag in ((published[name], "published"), (recomputed[name], "recomputed")):
            if not fn(source):
                problems.append(f"{name}: hand-written expectation failed against {tag}: {label}")
            checked += 1
    print(f"checked {len(EXPECTATIONS)} hand-written expectations against both implementations "
          f"({checked} assertions)")

    if problems:
        print(f"\nINDEPENDENT CHECK FAILED, {len(problems)} disagreement(s):")
        for p in problems[:40]:
            print(f"  {p}")
        return 1
    total_rows = sum(len(v["ranking"]) for v in published.values())
    print(f"INDEPENDENT CHECK PASSED: {total_rows} ranked rows agree, computed twice")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
