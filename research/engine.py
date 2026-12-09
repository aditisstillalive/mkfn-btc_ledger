"""Exact btc-ledger replay per RULES.txt, in integer pBTC, driving any bot subprocess over a list of steps.

Checked against the kit's grade-local on the practice window: main.ts 997151137881 (2 trades) and the kit's momentum
baseline 620892344722 (440 trades), both to the pBTC. Each asset's latest close updates line by line (as in the
harness's LedgerEngine), so the equity seen at ETH's line marks SOL and RAY at their previous closes.
"""
import gzip
import json
import subprocess

P = 10**12
ORDER = ("ETH", "SOL", "RAY")


def lines_of(steps):
    """steps: list of (t, {asset: (open, close)}) in pBTC; returns (t, asset, line) in the replay's order."""
    out = []
    for t, row in steps:
        for a in ORDER:
            if a in row:
                o, c = row[a]
                d = {"asset": a, "t": t, "open": str(o), "high": str(max(o, c)), "low": str(min(o, c)), "close": str(c), "volume": "0"}
                out.append((t, a, json.dumps(d, separators=(",", ":"))))
    return out


def replay(steps, cmd):
    """Runs the bot command over the steps; returns score, final BTC, worst drawdown (ppm) and filled trades."""
    lines = lines_of(steps)
    r = subprocess.run(cmd, input="".join(x[2] + "\n" for x in lines), capture_output=True, text=True, check=True)
    answers = r.stdout.splitlines()
    assert len(answers) == len(lines), (len(answers), len(lines))
    dec = {}
    for (t, a, _), s in zip(lines, answers):
        dec.setdefault(t, []).append((a, json.loads(s)))
    bal, pos, last = P, {}, {}
    curve, trades, pending = [P], 0, []

    def equity():
        return bal + sum(q * last[x] // P for x, q in pos.items())

    for i, (t, row) in enumerate(steps):
        for a, side, amount in pending:  # last step's orders fill at this step's opens, in decision order
            if a not in row:
                continue  # no_candle
            o = row[a][0]
            if side == "buy":
                q = (amount * 9970 // 10000) * P // o
                if q == 0:
                    continue
                bal -= amount
                pos[a] = pos.get(a, 0) + q
            else:
                q = min(amount, pos.get(a, 0))
                if q == 0:
                    continue
                bal += (q * o // P) * 9970 // 10000
                pos[a] -= q
            trades += 1
        pending, selling, buy_wait = [], {}, 0
        for a, d in dec.get(t, []):
            last[a] = row[a][1]
            if d.get("action") not in ("buy", "sell") or i == len(steps) - 1:
                continue  # hold, or after_end
            want = equity() * d["pct"] // 100
            if d["action"] == "buy":
                if want > bal - buy_wait:
                    continue  # insufficient_btc
                buy_wait += want
                pending.append((a, "buy", want))
            else:
                have = pos.get(a, 0) - selling.get(a, 0)
                q = min(want * P // last[a], have)
                if have <= 0 or q == 0:
                    continue  # no_position / zero_qty
                selling[a] = selling.get(a, 0) + q
                pending.append((a, "sell", q))
        curve.append(equity())
    final = bal + sum((q * last[x] // P) * 9970 // 10000 for x, q in pos.items())
    curve.append(final)
    peak, worst = curve[0], (1, 1)
    for e in curve:
        peak = max(peak, e)
        if e * worst[1] < worst[0] * peak:
            worst = (e, peak)
    return {"score": final * worst[0] // worst[1], "F": final, "dd_ppm": (worst[1] - worst[0]) * 10**6 // worst[1], "trades": trades}


def practice(kit):
    """The kit's practice window, each asset quoted in BTC exactly as the harness's btcQuotedCandle does."""
    raw = {}
    for a in ("BTC",) + ORDER:
        raw[a] = {}
        for ln in gzip.open(f"{kit}/dataset/candles/{a}.ndjson.gz", "rt"):
            d = json.loads(ln)
            raw[a][d["t"]] = (int(d["o"]), int(d["c"]))
    steps = []
    for t in sorted(raw["BTC"]):
        bo, bc = raw["BTC"][t]
        steps.append((t, {a: (raw[a][t][0] * P // bo, raw[a][t][1] * P // bc) for a in ORDER if t in raw[a]}))
    return steps
