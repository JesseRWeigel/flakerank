#!/usr/bin/env bash
# Verify flakerank. Every step prints PASS or FAIL; the script exits 0 only if all pass.
#
# No step prints a duration. This transcript is pasted into the README and compared
# against a fresh run, and a millisecond count would never converge.

set -uo pipefail

SLUG=flakerank
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
ROOT="$(pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/flakerank-verify-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

STEPS=0
PASSED=0

step() {
  STEPS=$((STEPS + 1))
  printf '%2d. %s\n' "$STEPS" "$1"
}
ok() {
  PASSED=$((PASSED + 1))
  printf '    PASS  %s\n' "$1"
}
bad() {
  printf '    FAIL  %s\n' "$1"
}

TEST_FILES=(
  tests/history.test.mjs
  tests/wilson.test.mjs
  tests/rank.test.mjs
  tests/letthrough.test.mjs
  tests/quarantine.test.mjs
  tests/report.test.mjs
  tests/reporter.test.mjs
  tests/cli.test.mjs
)

tree_hash() {
  find . \
    -path ./fixtures/demo-suite/node_modules -prune -o \
    -path ./node_modules -prune -o \
    -path ./.git -prune -o \
    -name '__pycache__' -prune -o \
    -name '.flake-runs' -prune -o \
    -type f -print0 |
    LC_ALL=C sort -z |
    xargs -0 sha256sum |
    sha256sum |
    cut -c1-64
}

BEFORE_HASH="$(tree_hash)"

echo "verifying $SLUG"
echo

# ---------------------------------------------------------------------------
step "node and python are available"
if node --version >/dev/null 2>&1 && python3 --version >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$NODE_MAJOR" -ge 18 ]; then
    ok "node $NODE_MAJOR is new enough for the built-in test runner"
  else
    bad "node $NODE_MAJOR is too old"
  fi
else
  bad "node or python3 is missing"
fi

# ---------------------------------------------------------------------------
step "the package pulls in nothing at runtime"
DEP_COUNT="$(python3 -c '
import json, pathlib
p = json.loads(pathlib.Path("package.json").read_text())
print(len(p.get("dependencies", {})) + len(p.get("devDependencies", {})))
')"
if [ "$DEP_COUNT" = "0" ]; then
  ok "package.json declares 0 dependencies and 0 devDependencies"
else
  bad "package.json declares $DEP_COUNT dependencies"
fi

# ---------------------------------------------------------------------------
step "the unit tests pass"
if node --test "${TEST_FILES[@]}" >"$WORK/tests.txt" 2>&1; then
  T_PASS="$(grep -E '(^#|pass) ' "$WORK/tests.txt" | grep -E 'pass [0-9]+$' | tail -1 | grep -oE '[0-9]+$')"
  T_FAIL="$(grep -E 'fail [0-9]+$' "$WORK/tests.txt" | tail -1 | grep -oE '[0-9]+$')"
  ok "${T_PASS} tests pass, ${T_FAIL} fail, across ${#TEST_FILES[@]} files"
else
  bad "the suite failed"
  tail -30 "$WORK/tests.txt"
fi

# ---------------------------------------------------------------------------
step "the checked-in run histories match their generator"
cp -r fixtures/histories "$WORK/histories-before"
if python3 fixtures/histories/make_histories.py >/dev/null 2>&1 &&
  diff -r -q "$WORK/histories-before" fixtures/histories >/dev/null 2>&1; then
  N_HIST="$(find fixtures/histories -name '*.json' | wc -l | tr -d ' ')"
  ok "$N_HIST histories regenerate byte for byte"
else
  bad "regenerating the histories changed them"
fi

# ---------------------------------------------------------------------------
step "vitest is installed in the demo suite"
if (cd fixtures/demo-suite && npm ci --prefer-offline --no-audit --no-fund >"$WORK/npm.txt" 2>&1); then
  VITEST_VERSION="$(node -p 'require("./fixtures/demo-suite/node_modules/vitest/package.json").version')"
  ok "vitest $VITEST_VERSION is present"
else
  bad "npm ci failed in fixtures/demo-suite (this step needs the registry or a warm npm cache)"
  tail -15 "$WORK/npm.txt"
fi

# ---------------------------------------------------------------------------
step "the demo suite runs seven times for real, through the reporter"
RUN_OK=1
for i in 1 2 3 4 5 6 7; do
  INFRA=0
  [ "$i" = "4" ] && INFRA=1
  (cd fixtures/demo-suite &&
    FLAKERANK_RUN="$i" FLAKERANK_INFRA="$INFRA" FLAKERANK_OUT="$WORK/runs" \
      npx vitest run >>"$WORK/vitest.txt" 2>&1)
  [ -f "$WORK/runs/run-$i.json" ] || RUN_OK=0
done
N_RUNS="$(find "$WORK/runs" -name 'run-*.json' 2>/dev/null | wc -l | tr -d ' ')"
if [ "$RUN_OK" = "1" ] && [ "$N_RUNS" = "7" ]; then
  N_CASES="$(python3 -c '
import json, pathlib, sys
d = pathlib.Path(sys.argv[1])
print(sum(len(json.loads(p.read_text())["tests"]) for p in d.glob("run-*.json")))
' "$WORK/runs")"
  ok "7 run files written, $N_CASES test results recorded"
else
  bad "only $N_RUNS of 7 runs produced a file"
  tail -20 "$WORK/vitest.txt"
fi

# ---------------------------------------------------------------------------
step "those seven real runs reproduce the checked-in demo history"
python3 scripts/demo_history.py "$WORK/runs" >"$WORK/demo.json" 2>/dev/null
if diff -q "$WORK/demo.json" fixtures/histories/demo.json >/dev/null 2>&1; then
  ok "fixtures/histories/demo.json is what vitest actually printed"
else
  bad "the fixture and the live run disagree"
  diff "$WORK/demo.json" fixtures/histories/demo.json | head -20
fi

# ---------------------------------------------------------------------------
step "ranking the live runs reproduces the published ranking"
node bin/flakerank.mjs rank --in "$WORK/runs" --out-json "$WORK/flaky.json" \
  --out-md "$WORK/flaky.md" >/dev/null 2>"$WORK/rank.err"
if diff -q "$WORK/flaky.json" results/demo.flaky.json >/dev/null 2>&1 &&
  diff -q "$WORK/flaky.md" results/demo.flaky.md >/dev/null 2>&1; then
  ok "$(tr -d '\n' <"$WORK/rank.err" | sed 's/flakerank: //')"
else
  bad "the live ranking differs from results/demo.flaky.json"
  diff "$WORK/flaky.json" results/demo.flaky.json | head -20
fi

# ---------------------------------------------------------------------------
step "the quarantine patch reproduces the published patch"
node bin/flakerank.mjs quarantine --in "$WORK/runs" --root fixtures/demo-suite \
  --out "$WORK/quarantine.patch" >/dev/null 2>"$WORK/quarantine.err"
if diff -q "$WORK/quarantine.patch" results/demo.quarantine.patch >/dev/null 2>&1; then
  ok "$(grep -c '^+.*test\.skip' "$WORK/quarantine.patch") tests skipped by the patch, $(grep -c 'refusing' "$WORK/quarantine.err" || true) refused"
else
  bad "the patch differs from results/demo.quarantine.patch"
  diff "$WORK/quarantine.patch" results/demo.quarantine.patch | head -20
fi

# ---------------------------------------------------------------------------
step "git apply accepts the patch"
mkdir -p "$WORK/patched/fixtures"
cp -r src "$WORK/patched/src"
cp -r fixtures/demo-suite "$WORK/patched/fixtures/demo-suite"
rm -rf "$WORK/patched/fixtures/demo-suite/node_modules"
ln -s "$ROOT/fixtures/demo-suite/node_modules" "$WORK/patched/fixtures/demo-suite/node_modules"
if (cd "$WORK/patched/fixtures/demo-suite" && git apply --check -p1 "$WORK/quarantine.patch" 2>"$WORK/apply.err") &&
  (cd "$WORK/patched/fixtures/demo-suite" && git apply -p1 "$WORK/quarantine.patch"); then
  ok "the patch applies cleanly to an untouched copy of the suite"
else
  bad "git apply rejected the patch"
  cat "$WORK/apply.err"
fi

# ---------------------------------------------------------------------------
step "the patched suite skips the quarantined tests and still fails on the broken one"
(cd "$WORK/patched/fixtures/demo-suite" &&
  FLAKERANK_RUN=2 FLAKERANK_OUT="$WORK/patched-run" npx vitest run >>"$WORK/vitest.txt" 2>&1)
VERDICT="$(python3 -c '
import json, pathlib, sys
rec = json.loads(pathlib.Path(sys.argv[1]).read_text())
by = {t["name"]: t["status"] for t in rec["tests"]}
want = {
    "api > handles a 500 from upstream": "skipped",
    "checkout > retries the payment webhook": "skipped",
    "api > parses the v2 receipt": "failed",
    "applies the coupon": "failed",
    "checkout > formats currency": "passed",
    "api > sums line items": "passed",
}
bad = {k: (v, by.get(k)) for k, v in want.items() if by.get(k) != v}
print("OK" if not bad else f"MISMATCH {bad}")
' "$WORK/patched-run/run-2.json" 2>/dev/null || echo "NO RUN FILE")"
if [ "$VERDICT" = "OK" ]; then
  ok "2 quarantined tests skipped, the always-failing test still red, the rest untouched"
else
  bad "$VERDICT"
fi

# ---------------------------------------------------------------------------
step "the measurements and their fingerprint reproduce"
python3 scripts/measure.py >"$WORK/measurements.json" 2>"$WORK/fingerprint.txt"
FP="$(awk '/^FINGERPRINT/ {print $2}' "$WORK/fingerprint.txt")"
if diff -q "$WORK/measurements.json" results/measurements.json >/dev/null 2>&1; then
  ok "results/measurements.json is byte-identical, FINGERPRINT $FP"
else
  bad "the measurements moved"
  diff "$WORK/measurements.json" results/measurements.json | head -20
fi

# ---------------------------------------------------------------------------
step "the ranking recomputes independently"
if python3 scripts/check_independent.py >"$WORK/independent.txt" 2>&1; then
  ok "$(tail -1 "$WORK/independent.txt")"
else
  bad "the independent recomputation disagrees"
  tail -20 "$WORK/independent.txt"
fi

# ---------------------------------------------------------------------------
step "the published files carry nothing private"
if python3 scripts/privacy_scan.py >"$WORK/privacy.txt" 2>&1; then
  ok "$(tail -1 "$WORK/privacy.txt")"
else
  bad "the privacy scan found something"
  tail -20 "$WORK/privacy.txt"
fi

# ---------------------------------------------------------------------------
step "the documented commands are commands it accepts"
if python3 scripts/check_docs.py >"$WORK/docs.txt" 2>&1; then
  ok "$(tail -1 "$WORK/docs.txt"), $(grep -oE 'checked [0-9]+ documented' "$WORK/docs.txt" | grep -oE '[0-9]+') of them"
else
  bad "a documented command does not work"
  tail -20 "$WORK/docs.txt"
fi

# ---------------------------------------------------------------------------
step "breaking the ranker on purpose is noticed every time"
if python3 scripts/sabotage.py >"$WORK/sabotage.txt" 2>&1; then
  ok "$(tail -1 "$WORK/sabotage.txt")"
else
  bad "a sabotage went unnoticed"
  grep -E '^\s+\[FAIL\]|^  [a-z-]+: applies' "$WORK/sabotage.txt" | head -20
fi

# ---------------------------------------------------------------------------
step "verifying did not modify the tree"
AFTER_HASH="$(tree_hash)"
if [ "$BEFORE_HASH" = "$AFTER_HASH" ]; then
  ok "tree hash unchanged"
else
  bad "the tree changed during verification"
  echo "    before $BEFORE_HASH"
  echo "    after  $AFTER_HASH"
fi

echo
if [ "$PASSED" = "$STEPS" ]; then
  echo "VERIFY PASSED: $SLUG, $PASSED of $STEPS steps"
  exit 0
fi
echo "VERIFY FAILED: $SLUG, $PASSED of $STEPS steps"
exit 1
