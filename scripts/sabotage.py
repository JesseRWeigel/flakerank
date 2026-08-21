#!/usr/bin/env python3
"""Break the ranker on purpose and check that something notices.

Each sabotage is a single textual edit applied to a throwaway copy of the project. It
counts only if all three gates hold:

  APPLIES  the text it replaces is really there, so the edit is not a no-op
  MOVES    the measurement fingerprint changes (or, for a dormant sabotage, does not)
  CAUGHT   the named detector fails: the unit tests, the independent recomputation,
           the privacy scan, or the fixture regeneration check

DORMANT sabotages are edits to code that only runs when something has already gone
wrong: a validator that rejects a malformed history, a refusal that no fixture triggers.
Nothing in a clean measurement exercises them, so their fingerprint MUST NOT move, and
they are required to be caught anyway. Calling those "caught by the fingerprint" would
be a lie, so they are counted separately.

A NULL CONTROL copies the project into a differently-named directory and fingerprints it
untouched. If that moves, the fingerprint is measuring the path rather than the code.

  sabotage.py [--only <id>] [--list]
"""
import json
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
COPY_SKIP = {".git", "node_modules", "__pycache__", ".flake-runs"}

TEST_FILES = [
    "tests/history.test.mjs",
    "tests/wilson.test.mjs",
    "tests/rank.test.mjs",
    "tests/letthrough.test.mjs",
    "tests/quarantine.test.mjs",
    "tests/report.test.mjs",
    "tests/reporter.test.mjs",
    "tests/cli.test.mjs",
]

# id, file, find, replace, detector, dormant, why
SABOTAGES = [
    ("wilson-uses-rate", "src/rank.mjs",
     "return [clamp01(centre - half), clamp01(centre + half)];",
     "return [clamp01(failures / n), clamp01(centre + half)];",
     "tests", False, "score the observed rate, so 1 of 3 ties with 50 of 150"),

    ("wilson-no-penalty", "src/rank.mjs",
     "  const denom = n + z2;",
     "  const denom = n;",
     "tests", False, "drop the sample-size penalty from the interval"),

    ("wilson-upper-bound", "src/rank.mjs",
     "  return [clamp01(centre - half), clamp01(centre + half)];",
     "  return [clamp01(centre + half), clamp01(centre + half)];",
     "tests", False, "rank on the optimistic end of the interval"),

    ("wilson-accepts-garbage", "src/rank.mjs",
     "  if (n < 0 || failures < 0 || failures > n) {",
     "  if (false) {",
     "tests", True, "stop rejecting impossible counts"),

    ("classify-broken-is-flaky", "src/rank.mjs",
     "  return n >= o.minRunsForBroken ? 'broken' : 'insufficient';",
     "  return 'flaky';",
     "tests", False, "call a test that fails every run flaky"),

    ("classify-no-insufficient", "src/rank.mjs",
     "  if (n === 0) return 'no_evidence';",
     "  if (n === 0) return 'no_evidence';\n  if (failed === n) return 'broken';",
     "tests", False, "call one failure in one run a broken test"),

    ("classify-never-ran-is-stable", "src/rank.mjs",
     "  if (n === 0) return 'no_evidence';",
     "  if (n === 0) return 'stable';",
     "tests", False, "report a test that never ran as healthy"),

    ("skip-counts-as-pass", "src/rank.mjs",
     "      } else entry.skipped++;",
     "      } else entry.passed++;",
     "tests", False, "count a skipped test as a passing test"),

    ("suspect-runs-included", "src/rank.mjs",
     "    if (suspectRun) continue;",
     "    if (false) continue;",
     "tests", False, "let the out-of-memory run into the evidence"),

    ("suspect-no-margin", "src/rank.mjs",
     "      if (s.failRate - base >= o.suspectMargin) {",
     "      if (true) {",
     "tests", False, "call any half-failing run infrastructure, with no baseline"),

    ("suspect-no-min-tests", "src/rank.mjs",
     "      s.n >= o.suspectMinTests &&",
     "      s.n >= 0 &&",
     "tests", False, "let a two-test run count as a suite-wide wipeout"),

    ("suspect-ignores-interrupted", "src/rank.mjs",
     "    if (runs[i].status === 'interrupted') reasons.push('run reported status=interrupted');",
     "    if (false) reasons.push('run reported status=interrupted');",
     "tests", False, "trust the partial results of a cancelled run"),

    ("suspect-ignores-unhandled", "src/rank.mjs",
     "    if (runs[i].unhandledErrors > 0) {",
     "    if (false) {",
     "tests", True, "ignore errors thrown outside any test"),

    ("never-unreliable", "src/rank.mjs",
     "  const unreliable = runs.length > 0 && suspect.size > runs.length * o.maxSuspectFraction;",
     "  const unreliable = false;",
     "tests", False, "rank a history where half the runs died"),

    ("order-by-rate", "src/rank.mjs",
     "  if (b.score !== a.score) return b.score - a.score;",
     "  if (b.failureRate !== a.failureRate) return b.failureRate - a.failureRate;",
     "tests", False, "sort by failure rate, ignoring how much evidence there is"),

    ("order-ignores-bucket", "src/rank.mjs",
     "  const d = BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];",
     "  const d = 0;",
     "tests", False, "mix broken tests in among the flakes"),

    ("similarity-always-matches", "src/rank.mjs",
     "  if (a === b) return 1;",
     "  if (true) return 1;",
     "tests", False, "call every deleted test a rename of every added one"),

    ("rename-ignores-order", "src/rank.mjs",
     "      if (a.first <= g.last) continue; // must appear only after the other left",
     "      if (false) continue;",
     "tests", True, "pair a disappearing test with one that overlapped it"),

    ("key-ignores-file", "src/rank.mjs",
     "  return `${file}${KEY_SEP}${name}`;",
     "  return `${name}`;",
     "tests", False, "merge two tests in different files that share a name"),

    ("quarantine-ignores-coverage", "src/rank.mjs",
     "  if (row.coverage < o.minCoverage) {",
     "  if (false) {",
     "tests", False, "quarantine a test seen in one run out of ten"),

    ("quarantine-ignores-deletion", "src/rank.mjs",
     "  if (!row.presentInLastRun) reasons.push('not present in the most recent usable run');",
     "  if (false) reasons.push('not present in the most recent usable run');",
     "tests", False, "quarantine a test that no longer exists"),

    ("quarantine-ignores-duplicates", "src/rank.mjs",
     "  if (row.duplicated) reasons.push('the same full name appears more than once in a run');",
     "  if (false) reasons.push('the same full name appears more than once in a run');",
     "tests", False, "quarantine one of two tests that answer to the same name"),

    ("quarantine-ignores-renames", "src/rank.mjs",
     "  if (o.renamedAway.has(testKey(row.file, row.name))) {",
     "  if (false) {",
     "tests", False, "quarantine the old half of a rename"),

    ("quarantine-ignores-unreliable", "src/rank.mjs",
     "  if (o.unreliable) reasons.push('history is unreliable');",
     "  if (false) reasons.push('history is unreliable');",
     "tests", False, "act on a history the report itself calls unreliable"),

    ("quarantine-ignores-threshold", "src/rank.mjs",
     "  if (row.score < o.quarantineThreshold) {",
     "  if (false) {",
     "tests", False, "quarantine every flake however weak the evidence"),

    ("patch-no-skip", "src/quarantine.mjs",
     "  const newLine = `${original.slice(0, col)}.skip${original.slice(col)}`;",
     "  const newLine = original;",
     "tests", False, "emit a patch that changes nothing"),

    ("patch-picks-first-of-many", "src/quarantine.mjs",
     "  if (sites.length > 1) {",
     "  if (false) {",
     "tests", True, "guess which of two identically named tests to silence"),

    ("patch-allows-only", "src/quarantine.mjs",
     "const REFUSED_MODIFIERS = new Set(['each', 'for', 'todo', 'skip', 'skipIf', 'runIf', 'only']);",
     "const REFUSED_MODIFIERS = new Set([]);",
     "tests", True, "rewrite a .each table or an already-skipped test"),

    ("patch-skips-describe-check", "src/quarantine.mjs",
     "    const missing = chain.filter((c) => !present.has(c));",
     "    const missing = [];",
     "tests", True, "patch a matching name under the wrong describe block"),

    ("patch-interpolated-names", "src/quarantine.mjs",
     "    if (quote === '`' && raw.includes('${')) continue; // interpolated: not a fixed name",
     "    if (false) continue;",
     "tests", True, "treat a template literal as a fixed test name"),

    ("diff-off-by-one", "src/quarantine.mjs",
     "    out.push(`@@ -${start + 1},${oldCount} +${start + 1 + offset},${newCount} @@`);",
     "    out.push(`@@ -${start},${oldCount} +${start + offset},${newCount} @@`);",
     "tests", False, "emit hunk headers that point at the wrong line"),

    ("diff-wrong-counts", "src/quarantine.mjs",
     "    for (const e of g) newCount += e.replacement.length - 1;",
     "    for (const e of g) newCount += 0;",
     "tests", False, "emit a hunk whose line counts do not match its body"),

    ("report-hides-blocked", "src/report.mjs",
     "    out.push('## Flaky but not quarantined');",
     "    out.push('## Flaky and quarantined');",
     "tests", False, "mislabel the tests that were deliberately left alone"),

    ("report-shows-rate", "src/report.mjs",
     "          r.score.toFixed(4),",
     "          r.failureRate.toFixed(4),",
     "tests", False, "print the rate in the column headed score"),

    ("reporter-skip-is-pass", "src/reporter.mjs",
     "  return 'skipped';",
     "  return 'passed';",
     "tests", False, "record every skipped test as a pass"),

    ("reporter-loses-describe", "src/reporter.mjs",
     "      name: testCase.fullName ?? testCase.name ?? '<unnamed>',",
     "      name: testCase.name ?? '<unnamed>',",
     "tests", False, "drop the describe prefix, merging tests from different blocks"),

    ("reporter-absolute-paths", "src/reporter.mjs",
     "    const rel = isAbsolute(moduleId) ? relative(this.root, moduleId) : moduleId;",
     "    const rel = moduleId;",
     "tests", False, "write this machine's absolute paths into the run record"),

    ("reporter-unsorted", "src/reporter.mjs",
     "        (a, b) => cmp(a.file, b.file) || cmp(a.name, b.name) || cmp(a.status, b.status),",
     "        () => 0,",
     "tests", True, "let execution order into the run file"),

    ("reporter-unknown-state-passes", "src/reporter.mjs",
     "function normStatus(state) {\n  if (state === 'passed') return 'passed';",
     "function normStatus(state) {\n  if (state !== 'failed') return 'passed';",
     "tests", False, "treat any state vitest invents as a pass"),

    ("history-accepts-any-status", "src/history.mjs",
     "    if (!TEST_STATUSES.includes(t.status)) {",
     "    if (false) {",
     "tests", True, "accept a misspelled status instead of rejecting the run"),

    ("history-accepts-duplicate-runs", "src/history.mjs",
     "    if (seen.has(r.runId)) fail(`duplicate runId ${JSON.stringify(r.runId)}; runs must be distinguishable`);",
     "    if (false) fail('unreachable');",
     "tests", True, "count one run twice because it was recorded twice"),

    ("history-lexicographic-order", "src/history.mjs",
     "    if (xn && yn) {",
     "    if (false) {",
     "tests", True, "order run-10 before run-2"),

    ("cli-swallows-bad-flags", "bin/flakerank.mjs",
     "      throw new UsageError(`unknown flag ${JSON.stringify(a)}`);",
     "      continue;",
     "tests", True, "accept a misspelled flag and ignore what it asked for"),

    ("cli-exit-code-always-zero", "bin/flakerank.mjs",
     "  if (flags['--exit-code'] && eligible.length > 0) return 3;",
     "  if (false) return 3;",
     "tests", True, "make the CI gate pass whatever it found"),

    ("published-score-tampered", "results/measurements.json",
     '"score": 0.436490563',
     '"score": 0.336490563',
     "independent", True, "publish a score the ranker never produced"),

    ("published-bucket-tampered", "results/measurements.json",
     '"bucket": "broken"',
     '"bucket": "flaky"',
     "independent", True, "publish a broken test as a flaky one"),

    # The run-level status field is recorded but never used for anything except the
    # interrupted check, so editing it cannot move the fingerprint. It is still a fixture
    # that no longer matches its generator, and that is what has to be caught.
    ("fixture-run-status-tampered", "fixtures/histories/all_broken.json",
     '  "runId": "1",\n      "status": "failed"',
     '  "runId": "1",\n      "status": "passed"',
     "fixtures", True, "edit a run status in a checked-in history"),

    ("fixture-test-status-tampered", "fixtures/histories/all_broken.json",
     '"name": "case 1",\n          "status": "failed"',
     '"name": "case 1",\n          "status": "passed"',
     "fixtures", False, "edit a test result in a checked-in history"),

    ("home-path-in-readme", "README.md",
     "## Unfinished",
     "Run it from /ho" + "me/someone/projects/flakerank.\n\n## Unfinished",
     "privacy", True, "leave a local absolute path in a published file"),
]


def copy_project(dest):
    def ignore(dirpath, names):
        return [n for n in names if n in COPY_SKIP]

    shutil.copytree(ROOT, dest, ignore=ignore, symlinks=True)
    return dest


def fingerprint(root):
    proc = subprocess.run(
        [sys.executable, "scripts/measure.py"],
        cwd=str(root), capture_output=True, text=True,
    )
    if proc.returncode != 0:
        return f"MEASURE-FAILED:{proc.returncode}"
    m = re.search(r"FINGERPRINT ([0-9a-f]{64})", proc.stderr)
    return m.group(1) if m else "NO-FINGERPRINT"


def run_tests(root):
    proc = subprocess.run(
        ["node", "--test", *TEST_FILES], cwd=str(root), capture_output=True, text=True
    )
    return proc.returncode == 0, proc


def run_script(root, script):
    proc = subprocess.run(
        [sys.executable, script], cwd=str(root), capture_output=True, text=True
    )
    return proc.returncode == 0, proc


def fixtures_intact(root):
    hist = root / "fixtures" / "histories"
    before = {p.name: p.read_bytes() for p in sorted(hist.glob("*.json"))}
    proc = subprocess.run(
        [sys.executable, "fixtures/histories/make_histories.py"],
        cwd=str(root), capture_output=True, text=True,
    )
    if proc.returncode != 0:
        return False
    after = {p.name: p.read_bytes() for p in sorted(hist.glob("*.json"))}
    return before == after


DETECTORS = {
    "tests": lambda root: run_tests(root)[0],
    "independent": lambda root: run_script(root, "scripts/check_independent.py")[0],
    "privacy": lambda root: run_script(root, "scripts/privacy_scan.py")[0],
    "fixtures": fixtures_intact,
}


def main(argv):
    only = None
    if "--list" in argv:
        for s in SABOTAGES:
            print(f"{s[0]:32s} {'dormant' if s[5] else 'live':8s} {s[4]:12s} {s[6]}")
        return 0
    if len(argv) == 2 and argv[0] == "--only":
        only = argv[1]

    with tempfile.TemporaryDirectory(prefix="flakerank-sabotage-") as tmp:
        tmp = pathlib.Path(tmp)

        print("baseline:")
        base = copy_project(tmp / "baseline-copy")
        baseline_fp = fingerprint(base)
        print(f"  fingerprint {baseline_fp}")
        ok, proc = run_tests(base)
        if not ok:
            print("  the suite fails before any sabotage; nothing below would mean anything")
            sys.stdout.write(proc.stdout[-2000:])
            return 1
        print("  unit tests pass on the untouched copy")
        for name, script in (("independent check", "scripts/check_independent.py"),
                             ("privacy scan", "scripts/privacy_scan.py")):
            ok, _ = run_script(base, script)
            print(f"  {name} passes on the untouched copy: {ok}")
            if not ok:
                return 1
        if not fixtures_intact(base):
            print("  the checked-in histories do not match their generator")
            return 1
        print("  checked-in histories match their generator")

        # NULL CONTROL
        null = copy_project(tmp / "a-completely-different-name")
        null_fp = fingerprint(null)
        same = null_fp == baseline_fp
        print(f"\nnull control (untouched copy in a differently-named directory): "
              f"{'IDENTICAL' if same else 'MOVED'} {null_fp}")
        if not same:
            print("  the fingerprint depends on where the project lives, so it measures nothing")
            return 1

        results = []
        cases = [s for s in SABOTAGES if only is None or s[0] == only]
        print(f"\n{len(cases)} sabotages:")
        for i, (sid, rel, find, replace, detector, dormant, why) in enumerate(cases, 1):
            work = copy_project(tmp / f"sabotage-{i:03d}")
            target = work / rel
            text = target.read_text()
            applies = find in text
            if applies:
                target.write_text(text.replace(find, replace, 1))
            fp = fingerprint(work)
            moved = fp != baseline_fp
            caught = not DETECTORS[detector](work)
            expected_move = not dormant
            passed = applies and (moved == expected_move) and caught
            results.append((sid, passed, applies, moved, caught, dormant, detector, why))
            flag = "PASS" if passed else "FAIL"
            move_word = "moved" if moved else "still"
            print(f"  [{flag}] {sid:32s} applies={str(applies):5s} fingerprint={move_word:5s} "
                  f"caught-by={detector if caught else 'NOTHING':11s} "
                  f"{'(dormant) ' if dormant else ''}{why}")
            shutil.rmtree(work)

        good = [r for r in results if r[1]]
        live = [r for r in results if r[1] and not r[5]]
        dorm = [r for r in results if r[1] and r[5]]
        print(f"\n{len(good)} of {len(results)} sabotages caught "
              f"({len(live)} live, {len(dorm)} dormant)")
        if len(good) != len(results):
            print("SABOTAGE SUITE FAILED")
            for sid, passed, applies, moved, caught, dormant, detector, why in results:
                if not passed:
                    print(f"  {sid}: applies={applies} moved={moved} caught={caught} dormant={dormant}")
            return 1
        print(f"SABOTAGE SUITE PASSED: {len(good)} of {len(results)}, null control identical")
        return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
