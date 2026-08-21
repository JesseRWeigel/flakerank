#!/usr/bin/env python3
"""Scan the published files for anything that should not leave this machine.

Home directories, API keys, tokens, email addresses, private IP addresses, and the
absolute paths that a local run leaves behind in a JSON artifact.

Both the patterns and the planted control values are assembled from fragments at
runtime. A scanner whose own source contains a matchable key finds itself, reports one
hit in one file, and teaches you to ignore it. Every planted value below is invented;
nothing here reads the real environment, and there is no value in this file that would
be a secret if it were real.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

SKIP_DIRS = {".git", "node_modules", "__pycache__", ".flake-runs", ".vitest-cache"}
SKIP_SUFFIXES = {".png", ".jpg", ".gif", ".ico", ".woff", ".woff2", ".zip", ".gz"}

# Pattern fragments. Joined at import time; never written out whole.
A = "A" + "K" + "IA"
SK = "sk" + "-"
GH = "gh" + "p_"
XOX = "xox" + "b-"
PEM = "-----" + "BEGIN"

PATTERNS = [
    ("home directory", re.compile(r"/(home|Users)/[a-z][a-z0-9._-]{1,30}", re.I)),
    ("aws access key", re.compile(A + r"[0-9A-Z]{16}")),
    ("openai style key", re.compile(SK + r"[A-Za-z0-9]{20,}")),
    ("github token", re.compile(GH + r"[A-Za-z0-9]{20,}")),
    ("slack token", re.compile(XOX + r"[A-Za-z0-9-]{10,}")),
    ("private key block", re.compile(PEM + r" [A-Z ]*PRIVATE KEY")),
    ("email address", re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")),
    # Four octets, all of them. An earlier version of this pattern asked for three
    # after the 10, which made the version number 10.0.0 a private address.
    ("private ip address",
     re.compile(r"\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}"
                r"|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b")),
    ("bearer token", re.compile(r"[Bb]earer\s+[A-Za-z0-9._-]{20,}")),
]

# Invented control values, also assembled from fragments so this file cannot match them.
POSITIVE_CONTROLS = [
    ("home directory", "/ho" + "me/marisol/projects/flakerank"),
    ("aws access key", A + "7QMPLZW3XKVD2NRT"),
    ("openai style key", SK + "9fJqR2wTbXn4LmVz8KpD3sHa"),
    ("github token", GH + "kR7wQ2mZ9xVb4Tn8LcJd5Ha3Pe1Sy6"),
    ("slack token", XOX + "994210776318-KpQ2mVx7Tn4Lb"),
    ("private key block", PEM + " RSA PRIVATE KEY-----"),
    ("email address", "rowan.delacroix" + "@" + "example-mail.test"),
    ("private ip address", "192.168" + ".14.203"),
    ("bearer token", "Bearer " + "qT4mVx7Kp2Ln9Rb3Wz8Jc5Hd6Ye1Sa"),
]

# Text that must NOT match anything, so a pattern that fires on everything is caught.
NEGATIVE_CONTROLS = [
    "the ranking is a function of the history and nothing else",
    "test.skip('retries the payment webhook', () => {",
    "wilson lower bound 0.4365 from 5 failures in 6 runs",
    "https://github.com/JesseRWeigel/flakerank",
    "run-10.json",
    "score 0.2629 is above the threshold 0.2",
    "10.0.0",  # a version number, not an address: no fourth octet
    "node 24.13.0 and vitest 4.1.11",
    "t/checkout.test.js",
]


def published_files():
    for p in sorted(ROOT.rglob("*")):
        if not p.is_file():
            continue
        if any(part in SKIP_DIRS for part in p.relative_to(ROOT).parts):
            continue
        if p.suffix.lower() in SKIP_SUFFIXES:
            continue
        yield p


def scan_text(text, skip=()):
    hits = []
    for label, pattern in PATTERNS:
        if label in skip:
            continue
        for m in pattern.finditer(text):
            hits.append((label, m.group(0)))
    return hits


def run_controls():
    problems = []
    for label, value in POSITIVE_CONTROLS:
        found = {l for l, _ in scan_text(value)}
        if label not in found:
            problems.append(f"positive control for {label} was not detected: {value!r}")
    for text in NEGATIVE_CONTROLS:
        hits = scan_text(text)
        if hits:
            problems.append(f"negative control matched {hits}: {text!r}")
    # The scanner must not match its own source, or every run reports a false hit.
    self_hits = scan_text(pathlib.Path(__file__).read_text())
    if self_hits:
        problems.append(f"the scanner matches its own source: {self_hits}")
    return problems


def main():
    problems = run_controls()
    print(f"controls: {len(POSITIVE_CONTROLS)} positive, {len(NEGATIVE_CONTROLS)} negative")
    if problems:
        print("CONTROL FAILURE:")
        for p in problems:
            print(f"  {p}")
        return 1

    findings = []
    scanned = 0
    for path in published_files():
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        scanned += 1
        skip = ()
        if path.resolve() == pathlib.Path(__file__).resolve():
            continue
        for label, value in scan_text(text, skip=skip):
            findings.append((path.relative_to(ROOT), label, value))

    print(f"scanned {scanned} published files")
    if findings:
        print(f"PRIVACY SCAN FAILED, {len(findings)} finding(s):")
        for rel, label, value in findings[:40]:
            print(f"  {rel}: {label}: {value}")
        return 1
    print("PRIVACY SCAN PASSED: no home paths, keys, tokens, emails, or private addresses")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
