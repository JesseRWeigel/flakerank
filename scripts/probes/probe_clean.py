# MUST BE ACCEPTED: standard library only, and it works the arithmetic out itself.
import json
import math
import pathlib


def wilson_low(f, n, z=1.96):
    if n == 0:
        return 0.0
    z2 = z * z
    denom = n + z2
    centre = (f + z2 / 2) / denom
    half = (z / denom) * math.sqrt((f * (n - f)) / n + z2 / 4)
    return max(0.0, centre - half)


def main():
    doc = json.loads(pathlib.Path("fixtures/histories/evidence_3runs.json").read_text())
    print(len(doc["runs"]), wilson_low(1, 3))


if __name__ == "__main__":
    main()
