# flakerank

A Vitest reporter that reruns a suite N times against the same commit, ranks every test by
how much evidence there is that it disagrees with itself, and writes a quarantine patch you
can open as a pull request.

Catalog task: `DEVT-004`. One of a public catalog of build ideas:
https://github.com/JesseRWeigel/722-things-to-build

Published ranking for the demo suite: https://jesserweigel.github.io/flakerank/

## The idea

A failure rate is not evidence. A test that failed 1 of 3 runs and a test that failed 50 of
150 runs have the same 33% failure rate, and a ranker that puts them side by side is ranking
noise. flakerank scores every test by the **lower bound of the 95% Wilson interval** on its
failure rate:

| observed | rate | score |
|---|---|---|
| 1 of 3 | 0.333 | 0.0615 |
| 50 of 150 | 0.333 | 0.2629 |

Same rate, four times the score, because one of those histories has something behind it. The
default quarantine threshold of 0.2 sits between them on purpose: three runs can rarely earn
a quarantine, and a hundred and fifty runs easily can.

## What it refuses to call flaky

The easy case is a test that fails half the time. The work is in everything that looks like a
flake and is not:

- **A test that failed every run it ran** is broken. Its failure rate is 1.0 and its score is
  0, because it never disagreed with itself. It is reported separately and never quarantined.
- **A test that failed once and was then deleted** has one observation. Its absence from the
  later runs is not a string of passes: only runs where a test actually appeared count in its
  denominator.
- **A test that ran once** is `insufficient`, whatever it did. One failure in one run has a
  Wilson lower bound of 0.2065, which clears the default threshold, so the bucket rule rather
  than the interval is what stops it.
- **A test whose name changed** is two identities. flakerank never merges them. It reports the
  pair as a rename candidate, with a similarity score, for a person to decide.
- **A run where CI ran out of memory** is thrown out. A run whose failure rate is at least 50%
  and at least 0.4 above the median of the other runs is marked as infrastructure and excluded
  from every denominator. When every run fails everything, no run is an outlier, nothing is
  excluded, and every test is correctly called broken.
- **A history where more than a third of the runs died** is declared unreliable, and nothing is
  quarantined from it.
- **A test that shares its full name with another test in the same file** is one identity as
  far as any tool can tell. It can be ranked and it can never be patched.
- **A test that never ran** (`test.skip`) has no evidence either way and no score.

## Using it

Install nothing. The reporter imports `node:fs` and `node:path` and no other module, from
vitest or anywhere else; vitest reporters are duck-typed, so there is no base class to extend
and no version to pin.

```js
// vitest.config.mjs
import { defineConfig } from 'vitest/config';
import FlakeRankReporter from 'flakerank/reporter';

export default defineConfig({
  test: {
    reporters: [new FlakeRankReporter({ outDir: '.flake-runs' })],
  },
});
```

Run the suite N times with a different `FLAKERANK_RUN` each time. Each run writes one
`.flake-runs/run-<id>.json`. Then rank them:

```bash
node bin/flakerank.mjs rank --in .flake-runs --out-json flaky.json --out-md flaky.md
node bin/flakerank.mjs quarantine --in .flake-runs --root . --out quarantine.patch
```

`--in` takes a directory of run files, a single merged history file, or one run file.
`--exit-code` makes the command exit 3 when anything is eligible for quarantine, which is what
a CI gate wants. `flakerank help` lists the rest.

`.github/workflows/flake-scan.yml` is a working recipe: a ten-way matrix over one commit,
artifacts merged, ranking in the job summary, and the quarantine patch opened as a pull request
rather than committed. A quarantined test is a decision about what the team stops checking, and
that belongs in review.

## The patch

Quarantine emits a unified diff and touches nothing itself. One line changes per test, with one
comment line recording the evidence, so `git blame` says why the test is off:

```diff
   // Fails five of six. Lower bound 0.4365, the top of the ranking.
-  test('handles a 500 from upstream', () => {
+  // flakerank: quarantined. Wilson lower bound 0.4365 from 5 failures in 6 runs.
+  test.skip('handles a 500 from upstream', () => {
```

The call-site finder refuses far more often than it guesses. If two call sites in a file share
the leaf name, or none do, or the site is a `test.each` table, or the describe block named in
the full name is not in that file, the test is reported as unpatchable with the reason. A patch
that skips the wrong test is worse than no patch, because the test it silences is one somebody
trusted.

## The demo suite

`fixtures/demo-suite` is a real vitest project with real flakes, seeded from `FLAKERANK_RUN` so
the same seven runs reproduce anywhere. Run 4 has `FLAKERANK_INFRA=1` set, which makes a
`beforeEach` throw "JavaScript heap out of memory" and takes every test down with it. This is
what seven real runs produce:

```text
| # | score  | fails | runs | rate  | bucket | quarantine | test                                                        |
|---|--------|-------|------|-------|--------|------------|-------------------------------------------------------------|
| 1 | 0.4365 | 5/6   | 6/6  | 0.833 | flaky  | yes        | t/api.test.js > api > handles a 500 from upstream           |
| 2 | 0.3000 | 4/6   | 6/6  | 0.667 | flaky  | yes        | t/checkout.test.js > checkout > retries the payment webhook |
| 3 | 0.0615 | 1/3   | 3/6  | 0.333 | flaky  | no         | t/api.test.js > applies the coupon                          |
| 4 | 0.0301 | 1/6   | 6/6  | 0.167 | flaky  | no         | t/checkout.test.js > checkout > formats currency            |
```

with `api > parses the v2 receipt` reported as broken, `parses the v1 receipt` as insufficient,
`api > sorts results by relevance` as no evidence, run 4 excluded, and
`"applies the coupon"` flagged as a possible rename of `"applies the coupon code"`.

The verification applies the resulting patch to a copy of that suite and runs it again: the two
quarantined tests report `skipped`, the always-failing test is still red, and the flaky test
that was deliberately left alone still fails. Quarantine does not hide real breakage.

## How this is verified

`bash scripts/verify.sh` runs 17 steps. The parts worth naming:

- **The fixture is the live output.** `fixtures/histories/demo.json` is what vitest actually
  printed through the reporter. Verify runs the suite seven times and fails if the two differ,
  so the fixture cannot drift away from reality.
- **`scripts/measure.py`** prints the exact ranking for twelve fixed histories, the exact
  quarantine patch, and the exact run records the reporter rebuilds, then a sha256 fingerprint
  over all of it.
- **`scripts/sabotage.py`** makes 49 deliberate edits and requires each one to apply, to move
  the fingerprint (or, for the 17 marked dormant, to leave it still), and to be caught by the
  tests, the independent recomputation, the privacy scan, or the fixture check. A null control
  copies the project into a differently-named directory and requires an identical fingerprint.
- **`scripts/check_independent.py`** recomputes all twelve rankings in Python from the
  documented rules, compares 52 rows against the published measurements, and checks 32
  hand-written expectations against both implementations. It walks its own import graph with
  `ast` and refuses to run if it can reach the implementation, proved against six probes that
  must be refused and one that must be accepted, plus a runtime guard on `open()`.
- **`scripts/check_docs.py`** feeds every `flakerank` command in this README and in the CI
  workflow to the real argument parser, and checks that the published page carries the
  published report verbatim.

### What the verification found in this code

- **The ordering tests did not test the ordering.** Sorting by raw failure rate instead of by
  score passed the whole suite, because every fixture happened to agree on both orders. The
  headline claim of the project was unenforced until a sabotage pointed at it.
- **The unreliable-history check was doing nothing observable.** Removing it changed no
  eligibility anywhere, because in that fixture every test was already blocked for another
  reason. There is now a case where a test clears the threshold at 0.2077 and is held back by
  that check alone.
- **`test.each([1, 2])('adds %i')` is invisible to the call-site finder**, because the name
  belongs to a second call and the generated names never appear in the source at all. Nothing
  can skip one row of a table, so it is refused as missing rather than silently skipping all
  of them.
- **The privacy scanner's own negative control caught a bug in the scanner.** Its private-IP
  pattern asked for three octets after `10.`, so the version number `10.0.0` was a private
  address.
- **A single failure in a single run scores 0.2065**, above the default quarantine threshold.
  The interval alone would quarantine a test that has run once. The bucket rule is what
  prevents it, and that is now a test.

## Status

Verified on 2026-08-20. `bash scripts/verify.sh`, exit code 0:

```text
verifying flakerank

 1. node and python are available
    PASS  node 24 is new enough for the built-in test runner
 2. the package pulls in nothing at runtime
    PASS  package.json declares 0 dependencies and 0 devDependencies
 3. the unit tests pass
    PASS  227 tests pass, 0 fail, across 8 files
 4. the checked-in run histories match their generator
    PASS  12 histories regenerate byte for byte
 5. vitest is installed in the demo suite
    PASS  vitest 4.1.11 is present
 6. the demo suite runs seven times for real, through the reporter
    PASS  7 run files written, 57 test results recorded
 7. those seven real runs reproduce the checked-in demo history
    PASS  fixtures/histories/demo.json is what vitest actually printed
 8. ranking the live runs reproduces the published ranking
    PASS  4 flaky, 1 broken, 2 eligible for quarantine, 6/7 runs used
 9. the quarantine patch reproduces the published patch
    PASS  2 tests skipped by the patch, 0 refused
10. git apply accepts the patch
    PASS  the patch applies cleanly to an untouched copy of the suite
11. the patched suite skips the quarantined tests and still fails on the broken one
    PASS  2 quarantined tests skipped, the always-failing test still red, the rest untouched
12. the measurements and their fingerprint reproduce
    PASS  results/measurements.json is byte-identical, FINGERPRINT 5bff52d8124fb10a5354c6e76d8de510e482db9182fd007edf289ed0ef2e5f0e
13. the ranking recomputes independently
    PASS  INDEPENDENT CHECK PASSED: 52 ranked rows agree, computed twice
14. the published files carry nothing private
    PASS  PRIVACY SCAN PASSED: no home paths, keys, tokens, emails, or private addresses
15. the documented commands are commands it accepts
    PASS  DOC CHECK PASSED: the documented commands are the commands it accepts, 4 of them
16. breaking the ranker on purpose is noticed every time
    PASS  SABOTAGE SUITE PASSED: 49 of 49, null control identical
17. verifying did not modify the tree
    PASS  tree hash unchanged

VERIFY PASSED: flakerank, 17 of 17 steps
```

## Unfinished

- **The demo flakes are deterministic.** Which tests fail is a function of `FLAKERANK_RUN`, so
  seven runs reproduce byte for byte anywhere. Real flakes are not reproducible, and that is the
  one property this fixture cannot imitate. Nothing in the ranker depends on it.
- **Step 5 needs the npm registry or a warm npm cache.** vitest is a devDependency of the demo
  suite. If `npm ci` cannot reach a package source the step fails rather than being skipped, so
  the result is honest, and it is still a failure.
- **Rename candidates are reported, never applied.** Two histories are not one history because
  the names look alike. There is no `--merge-renames` and there should not be one until somebody
  can say what evidence would justify it.
- **A test's identity is `(file, full name)`.** Moving a test to another file starts its history
  over, and the rename detector only looks within one file.
- **The quarantine finder is regex-based, not a parser.** It handles literal names with any
  modifier chain and refuses everything else: interpolated names, `.each` tables, duplicated
  names, and a source file with no trailing newline. A real parser would patch more of them.
- **A quarantined test has no expiry.** The patch records the evidence in a comment, and nothing
  yet reminds anyone to take the skip off. The obvious next piece is a check that fails when a
  quarantined test has been green for a month.
- **The infrastructure-outlier rule is a heuristic with three constants** (50% of a run, 0.4
  above the median of the others, at least four tests). They are tested at their boundaries and
  they are still constants. A suite that genuinely breaks half its tests in one run and not in
  the next would be misread as a bad machine.
- **`--exit-code` counts eligible tests, not patched ones.** A test that is eligible and turns
  out to be unpatchable still trips the gate.

## License

MIT.
