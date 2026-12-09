"""Held-out evaluation of main.ts against causal alternatives, on the practice window and stress variants of it.

Sets: full practice window; H1/H2 (its halves, each replayed as its own window: parameters are picked on H1 only);
detrend (each alt's +7-9% drift vs BTC over the window removed); inverted (the alts fall at that rate instead). The
practice window trended up, so any long-alt exposure looks good on it; detrend and inverted show what is left.

  python3 -I research/heldout.py <kit dir>
"""
import itertools
import json
import math
import os
import sys
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engine import practice, replay  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MAIN = ["node", os.path.join(ROOT, "main.ts")]
TREND = ["python3", "-I", os.path.join(ROOT, "research", "trendbot.py")]
NAMES = ["full", "H1", "H2", "detrend", "inverted"]


def sets(kit):
    p = practice(kit)
    n = len(p)
    drift = {a: math.log(p[-1][1][a][1] / p[0][1][a][0]) / n for a in ("ETH", "SOL", "RAY")}

    def tilt(m):
        return [(t, {a: (int(o * math.exp(-m * drift[a] * k)), int(c * math.exp(-m * drift[a] * (k + 1)))) for a, (o, c) in row.items()})
                for k, (t, row) in enumerate(p)]

    return {"full": p, "H1": p[:144], "H2": p[144:], "detrend": tilt(1), "inverted": tilt(2)}


def main():
    s = sets(sys.argv[1])
    cands = [("main.ts (graded defaults)", MAIN)]
    for z, h in itertools.product((-2.0, -2.5), (3, 6)):  # every dip, not one: the multi-dip family
        cfg = {"dipZ": z, "hold": h, "maxLegs": 1, "maxRoundTrips": 999}
        cands.append((f"multi-dip {json.dumps(cfg)}", MAIN + [json.dumps(cfg)]))
    for L, thr in ((48, 1.5), (32, 1.5)):  # trend filter, the best family on H2
        cfg = {"L": L, "thr": thr, "exit": 0.0, "pct": 20}
        cands.append((f"trend {json.dumps(cfg)}", TREND + [json.dumps(cfg)]))
    jobs = [(c, n) for c in range(len(cands)) for n in NAMES]
    with ThreadPoolExecutor(8) as ex:
        res = list(ex.map(lambda j: replay(s[j[1]], cands[j[0]][1]), jobs))
    table = {}
    for (c, n), r in zip(jobs, res):
        table.setdefault(c, {})[n] = r
    print("score / worst drawdown / trades   (a 0-trade run fails the bar)")
    for c, (label, _) in enumerate(cands):
        print(label)
        print("   " + "  ".join(f"{n}: {table[c][n]['score'] / 1e12:.4f}/{table[c][n]['dd_ppm'] / 1e4:.2f}%/{table[c][n]['trades']}" for n in NAMES))


if __name__ == "__main__":
    main()
