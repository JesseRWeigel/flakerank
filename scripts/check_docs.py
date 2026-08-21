#!/usr/bin/env python3
"""Check that every flakerank command in the docs is a command flakerank accepts.

A tool whose README shows an invocation the parser rejects is broken in the only place
most people will ever look. This pulls every `flakerank ...` line out of README.md and
the CI workflow, hands the tokens to the real argument parser, and fails on anything the
parser refuses. It then runs one documented invocation end to end for real.
"""
import json
import os
import pathlib
import re
import shlex
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCES = [ROOT / "README.md", ROOT / ".github" / "workflows" / "flake-scan.yml"]
CLI = "bin/flakerank.mjs"


def extract(path):
    """Yield (line number, argv after the program name) for each documented command."""
    text = path.read_text()
    # join shell continuations first
    text = re.sub(r"\\\n\s*", " ", text)
    out = []
    for i, line in enumerate(text.split("\n"), 1):
        stripped = line.strip().lstrip("$").strip()
        stripped = re.sub(r"^(run:|- run:)\s*", "", stripped)
        m = re.match(r"^(?:npx\s+|node\s+)?(?:\S*bin/flakerank\.mjs|flakerank)\s+(.*)$", stripped)
        if not m:
            continue
        rest = m.group(1)
        if "|" in rest or ">" in rest:
            rest = re.split(r"[|>]", rest)[0]
        # GitHub Actions expressions are not shell words; give them a stand-in value.
        rest = re.sub(r"\$\{\{[^}]*\}\}", "EXPR", rest)
        try:
            argv = shlex.split(rest)
        except ValueError:
            argv = rest.split()
        if argv:
            out.append((i, argv))
    return out


def parse_with_real_parser(argv):
    # The arguments go through the environment, not through argv: the CLI runs itself
    # when process.argv[1] is its own path, and passing it that way would execute the
    # documented command instead of parsing it.
    harness = (
        "const m = await import(process.env.HARNESS_MODULE);"
        "try { m.parseArgs(JSON.parse(process.env.HARNESS_ARGV)); console.log('OK'); }"
        "catch (e) { console.log('REJECTED: ' + e.message); }"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", harness],
        capture_output=True, text=True, cwd=str(ROOT),
        env={**os.environ, "HARNESS_MODULE": str(ROOT / CLI), "HARNESS_ARGV": json.dumps(argv)},
    )
    if proc.returncode != 0:
        return f"harness failed: {proc.stderr.strip()[:200]}"
    return proc.stdout.strip()


def run_for_real():
    with tempfile.TemporaryDirectory(prefix="flakerank-docs-") as tmp:
        tmp = pathlib.Path(tmp)
        cmd = ["node", CLI, "rank", "--in", "fixtures/histories/demo.json",
               "--out-json", str(tmp / "flaky.json"), "--out-md", str(tmp / "flaky.md")]
        proc = subprocess.run(cmd, capture_output=True, text=True, cwd=str(ROOT))
        if proc.returncode != 0:
            return f"the documented rank command exited {proc.returncode}: {proc.stderr.strip()[:200]}"
        doc = json.loads((tmp / "flaky.json").read_text())
        if doc.get("schema") != "flakerank/report@1":
            return "the documented rank command did not write a report"
        if "# Flake ranking" not in (tmp / "flaky.md").read_text():
            return "the documented rank command did not write a table"
    return None


def check_docs_page():
    """The published page must carry the published report, not a retyped copy of it."""
    page = ROOT / "docs" / "index.html"
    if not page.exists():
        return ["docs/index.html is missing"]
    text = page.read_text()
    problems = []
    for element_id, source in (("report", "results/demo.flaky.json"),
                               ("patch-text", "results/demo.quarantine.patch")):
        m = re.search(
            rf'<script type="application/json" id="{element_id}">(.*?)</script>', text, re.S
        )
        if not m:
            problems.append(f"docs/index.html has no embedded {element_id} block")
            continue
        try:
            embedded = json.loads(m.group(1))
        except json.JSONDecodeError as e:
            problems.append(f"docs/index.html {element_id} block is not valid JSON: {e}")
            continue
        published_path = ROOT / source
        published = (
            json.loads(published_path.read_text())
            if source.endswith(".json")
            else published_path.read_text()
        )
        if embedded != published:
            problems.append(f"docs/index.html {element_id} block differs from {source}")
    return problems


def main():
    problems = []
    total = 0
    for path in SOURCES:
        if not path.exists():
            problems.append(f"{path.name} is missing")
            continue
        found = extract(path)
        if not found:
            problems.append(f"{path.name} documents no flakerank command at all")
        for lineno, argv in found:
            total += 1
            verdict = parse_with_real_parser(argv)
            if verdict != "OK":
                problems.append(f"{path.name}:{lineno}: {' '.join(argv)} -> {verdict}")

    page_problems = check_docs_page()
    problems.extend(page_problems)
    if not page_problems:
        print("docs/index.html carries the published report and patch verbatim")
    print(f"checked {total} documented invocations against the real argument parser")
    failure = run_for_real()
    if failure:
        problems.append(failure)
    else:
        print("ran the documented rank command end to end")

    if problems:
        print(f"DOC CHECK FAILED, {len(problems)} problem(s):")
        for p in problems:
            print(f"  {p}")
        return 1
    print("DOC CHECK PASSED: the documented commands are the commands it accepts")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
