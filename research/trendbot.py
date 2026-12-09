"""Research-only candidate (not the entry): a causal per-asset trend filter.

Holds pct% of an alt while its L-step log return against BTC exceeds thr sigmas (EWMA sigma × sqrt(L)), and sells it
all when that falls below `exit`. Speaks the btc-ledger line protocol; config as a JSON argument.
"""
import json
import math
import sys

cfg = json.loads(sys.argv[1])
L, thr, ex, pct = cfg["L"], cfg["thr"], cfg["exit"], cfg["pct"]
hist, var, held = {}, {}, {}
for line in sys.stdin:
    c = json.loads(line)
    a, px = c["asset"], int(c["close"])
    h = hist.setdefault(a, [])
    if h:
        r = math.log(px / h[-1])
        var[a] = 0.97 * var.get(a, r * r) + 0.03 * r * r
    h.append(px)
    d = {"action": "hold"}
    if len(h) > max(L, 24):
        s = math.log(px / h[-1 - L]) / (math.sqrt(var[a] * L) + 1e-12)
        if not held.get(a) and s > thr:
            d, held[a] = {"action": "buy", "pct": pct}, True
        elif held.get(a) and s < ex:
            d, held[a] = {"action": "sell", "pct": 100}, False
    print(json.dumps(d), flush=True)
