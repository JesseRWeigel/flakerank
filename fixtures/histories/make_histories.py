#!/usr/bin/env python3
"""Regenerate the synthetic run histories in this directory.

Every scenario here is a case where a naive ranker gets the answer wrong. They are
generated rather than hand-typed so that a reader can see the rule that made each one,
and `scripts/verify.sh` re-runs this script and fails if the checked-in files differ.

The eleventh history, demo.json, is NOT generated here. It is what real vitest actually
printed through the reporter, and verify.sh reproduces it by running the suite.
"""
import json
import pathlib

HERE = pathlib.Path(__file__).resolve().parent
RUN_SCHEMA = "flakerank/run@1"
HISTORY_SCHEMA = "flakerank/history@1"


def test(file, name, status, error=""):
    return {"file": file, "name": name, "status": status, "error": error}


def run(run_id, tests, status=None, unhandled=0, module_errors=()):
    tests = sorted(tests, key=lambda t: (t["file"], t["name"], t["status"]))
    if status is None:
        status = "failed" if any(t["status"] == "failed" for t in tests) else "passed"
    return {
        "schema": RUN_SCHEMA,
        "runId": str(run_id),
        "status": status,
        "commit": "",
        "unhandledErrors": unhandled,
        "moduleErrors": [{"file": f, "message": m} for f, m in module_errors],
        "tests": tests,
    }


def write(name, runs, note):
    doc = {"schema": HISTORY_SCHEMA, "note": note, "runs": runs}
    path = HERE / name
    path.write_text(json.dumps(doc, indent=2) + "\n")
    return path


OOM = "JavaScript heap out of memory"
FLAKE = "connection reset by peer"
BROKE = "TypeError: undefined is not a function"


def evidence_3runs():
    runs = []
    for i in (1, 2, 3):
        runs.append(
            run(
                i,
                [
                    test("t/a.test.js", "one in three", "failed" if i == 2 else "passed",
                         FLAKE if i == 2 else ""),
                    test("t/a.test.js", "steady", "passed"),
                ],
            )
        )
    return write(
        "evidence_3runs.json",
        runs,
        "One failure in three runs. A 33% failure rate with almost nothing behind it.",
    )


def evidence_150runs():
    runs = []
    for i in range(1, 151):
        failing = i % 3 == 0
        runs.append(
            run(
                i,
                [
                    test("t/a.test.js", "fifty in a hundred and fifty",
                         "failed" if failing else "passed", FLAKE if failing else ""),
                    test("t/a.test.js", "steady", "passed"),
                ],
            )
        )
    return write(
        "evidence_150runs.json",
        runs,
        "Fifty failures in a hundred and fifty runs. The same 33% rate, with evidence.",
    )


def infra_outlier():
    names = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"]
    runs = []
    for i in range(1, 7):
        tests = []
        for n in names:
            if i == 4:
                tests.append(test("t/x.test.js", n, "failed", OOM))
            elif n == "charlie" and i in (2, 5):
                tests.append(test("t/x.test.js", n, "failed", FLAKE))
            else:
                tests.append(test("t/x.test.js", n, "passed"))
        runs.append(run(i, tests))
    return write(
        "infra_outlier.json",
        runs,
        "Run 4 ran out of memory and took every test with it. Six tests that look flaky and are not.",
    )


def all_broken():
    runs = []
    for i in range(1, 6):
        runs.append(
            run(i, [test("t/x.test.js", f"case {n}", "failed", BROKE) for n in range(1, 6)])
        )
    return write(
        "all_broken.json",
        runs,
        "Everything fails every run. No run is an outlier, so nothing is excluded and nothing is flaky.",
    )


def single_run():
    return write(
        "single_run.json",
        [
            run(
                1,
                [
                    test("t/x.test.js", "passes", "passed"),
                    test("t/x.test.js", "also passes", "passed"),
                    test("t/x.test.js", "fails", "failed", FLAKE),
                    test("t/x.test.js", "fails too", "failed", BROKE),
                ],
            )
        ],
        "One run. Nothing can be said about flakiness from a single observation of anything.",
    )


def interrupted():
    runs = []
    for i in range(1, 5):
        if i == 3:
            runs.append(
                run(
                    i,
                    [
                        test("t/x.test.js", "first", "passed"),
                        test("t/x.test.js", "second", "failed", "test timed out in 5000ms"),
                    ],
                    status="interrupted",
                )
            )
        else:
            runs.append(
                run(
                    i,
                    [test("t/x.test.js", n, "passed")
                     for n in ("first", "second", "third", "fourth", "fifth")],
                )
            )
    return write(
        "interrupted.json",
        runs,
        "Run 3 was cancelled part way through. Its partial results are not evidence.",
    )


def unreliable():
    names = ["alpha", "bravo", "charlie", "delta", "echo"]
    runs = []
    for i in range(1, 5):
        if i in (2, 3):
            tests = [test("t/x.test.js", n, "failed", OOM) for n in names]
        else:
            tests = [test("t/x.test.js", n, "passed") for n in names]
        runs.append(run(i, tests))
    return write(
        "unreliable.json",
        runs,
        "Half the runs are infrastructure failures. Discarding them would leave too little to rank.",
    )


def duplicate_names():
    runs = []
    for i in range(1, 7):
        tests = [test("t/x.test.js", "same name", "passed"), test("t/x.test.js", "unique", "passed")]
        if i <= 4:
            tests.append(test("t/x.test.js", "same name", "failed", FLAKE))
        else:
            tests.append(test("t/x.test.js", "same name", "passed"))
        runs.append(run(i, tests))
    return write(
        "duplicate_names.json",
        runs,
        "Two tests in one file share a full name. Flaky enough to quarantine, and there is "
        "no way to know which of the two a patch would silence.",
    )


def deleted_test():
    runs = []
    for i in range(1, 6):
        tests = [
            test("t/x.test.js", "steady", "passed"),
            test("t/x.test.js", "genuinely flaky", "failed" if i in (2, 4) else "passed",
                 FLAKE if i in (2, 4) else ""),
        ]
        if i <= 2:
            tests.append(
                test("t/x.test.js", "helper cleans up", "failed" if i == 1 else "passed",
                     FLAKE if i == 1 else "")
            )
        runs.append(run(i, tests))
    return write(
        "deleted_test.json",
        runs,
        "A test failed once and was then deleted. Absence from the later runs is not three passes.",
    )


def same_name_two_files():
    runs = []
    for i in range(1, 7):
        runs.append(
            run(
                i,
                [
                    test("t/a.test.js", "renders", "failed" if i <= 4 else "passed",
                         FLAKE if i <= 4 else ""),
                    test("t/b.test.js", "renders", "passed"),
                    test("t/b.test.js", "other", "passed"),
                    test("t/a.test.js", "other", "passed"),
                ],
            )
        )
    return write(
        "same_name_two_files.json",
        runs,
        "The same test name in two files. One of them flakes; a ranker keyed on the name "
        "alone would blame both.",
    )


def module_error():
    runs = []
    for i in range(1, 5):
        tests = [test("t/a.test.js", n, "passed") for n in ("alpha", "bravo")]
        mods = ()
        if i == 3:
            mods = (("t/b.test.js", "SyntaxError: Unexpected token '}'"),)
        else:
            tests += [
                test("t/b.test.js", "charlie", "failed" if i == 2 else "passed",
                     FLAKE if i == 2 else ""),
                test("t/b.test.js", "delta", "passed"),
            ]
        runs.append(run(i, tests, module_errors=mods))
    return write(
        "module_error.json",
        runs,
        "In run 3 a test file failed to load. Its tests produced no result, which is not a pass.",
    )


def main():
    for fn in (
        evidence_3runs,
        evidence_150runs,
        infra_outlier,
        all_broken,
        single_run,
        interrupted,
        unreliable,
        duplicate_names,
        deleted_test,
        module_error,
        same_name_two_files,
    ):
        print(fn().name)


if __name__ == "__main__":
    main()
