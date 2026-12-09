# Strategy: one-dip ledger keeper

## The arithmetic that decides everything

- Score = floor(F × e_w / peak_w). The equity curve ends with F itself, so a bot that ends flat with no drawdown
  except its own costs scores about F².
- Every trade is at least 20% of holdings and pays 0.3%, so the cheapest legal round trip costs
  0.2 × 0.6% = 0.12% of holdings. The required trade alone puts the score near 0.9976 BTC.
- On the practice window, a 15-minute alt/BTC candle moves 30–45 bp (one sigma). The best signal found
  (short-term reversal after a sharp drop, correlation −0.12 to −0.15 for ETH and SOL) is worth about 20–70 bp on the
  asset after a 2-sigma dip. A 60 bp round trip in fees eats all of that, so extra trading does not pay.
- Directional exposure (holding alts for hours or days) adds drawdown that the score charges twice, once in F and once in
  (1 − D). The direction of the unseen final window is not predictable from the practice window.

## What the bot does

1. It holds BTC.
2. It makes **one** round trip, the bar's required filled trade, at the minimum size (buy 20%, later sell 100%).
3. It times that trade. It tracks each asset's close-to-close log return against an EWMA volatility (λ = 0.94, 24-candle
   warm-up, longer than the EWMA's ~17-sample memory so an early under-estimate cannot fake a signal) and buys the first
   asset whose candle drops at least 2 sigmas against BTC. Such drops revert. On the practice window, 21 such dips
   pooled over ETH/SOL/RAY moved, drift-adjusted, from the fill open: +28 bp after 1 candle, +55 after 2, +84 after 3,
   +91 after 4, then flat. Most of the bounce is the common component (a BTC move that all three alts mirror),
   which suggests pool-price overshoot rather than anything specific to one window.
4. It holds the position for three candles, then sells 100% (fills at the next open). That keeps most of the bounce for
   the least exposure.
5. Fallback: if no dip has come by the last 16 steps (4 hours), it lowers the bar to any down candle (z ≤ −0.5). In the
   last 8 steps it buys on the first eligible line, whatever its move: an asset that had a candle at the previous step
   and is not the one whose buy just failed (see Robustness). It retries until a buy fills, so the entry always has
   its filled trade. Any position still open at the end is closed by the replay's final sale.

Why only one trade, when the dip edge (~+84 bp) exceeds the 60 bp round-trip fee: the net ~+24 bp per trade is about
1.5 standard errors on a single 3-day window. That is not enough to clearly pay costs and the extra drawdown risk, so
it times the trade the bar forces anyway and adds none.

## Held-out evidence (research/heldout.py)

`research/engine.py` replays the rules exactly: it matches the kit's grade-local to the pBTC on main.ts and the
momentum baseline. `research/heldout.py` scores main.ts and causal alternatives on the practice window (full), its
halves (H1, H2; parameters picked on H1 only), and two stress variants. Detrend removes each alt's +7–9% practice
drift against BTC; inverted makes the alts fall at that rate instead. Score / worst drawdown / trades:

| bot | full | H2 | detrend | inverted |
|---|---|---|---|---|
| main.ts (one timed trade) | 0.9972 / 0.14% / 2 | 0.9982 / 0.09% / 2 | 0.9972 / 0.14% / 2 | 0.9969 / 0.16% / 2 |
| every 2σ dip, hold 3 | 0.9958 / 0.52% / 28 | 0.9961 / 0.31% / 14 | 0.9850 / 0.79% / 32 | 0.9698 / 1.54% / 38 |
| every 2.5σ dip, hold 6 | 1.0010 / 0.34% / 12 | 1.0011 / 0.31% / 8 | 1.0000 / 0.33% / 14 | 0.9947 / 0.54% / 14 |
| trend filter L=32, 1.5σ | 1.0125 / 1.21% / 6 | 1.0120 / 1.20% / 4 | 0.9948 / 1.21% / 6 | 0.9887 / 1.30% / 5 |

Every alternative that beats main.ts on the practice window gets its gain from the alts' uptrend in that window, and
gives it back when the trend is removed or reversed. The final window (Dec 11–14) is recorded after entries close,
so its trend is unknown. main.ts is the only row that is flat across all of them.

The practice leaderboard's top entries all show the same score, 1.4295 (final BTC ×1.437, 49–50 trades). A
perfect-foresight rotation between BTC and the three alts on the practice candles reaches ×1.440 with about
50 switches. Those entries replay the practice window's hindsight optimum, which cannot carry over to the final.

## Robustness

- Fills are checked from timestamps: an order filled only if that asset's next line is exactly 15 minutes later.
  A waiting order is known to be rejected (no candle at the next step) once a line is past that step, or is at that
  step but from an asset later in the fixed line order (ETH, SOL, RAY), since the order's own line would have come
  first. So the bot never waits on a silent asset and can retry within the same step. A rejected buy goes back to
  scanning; a rejected sell is repeated.
- The forced fallback only buys an asset that had a candle at the previous step and is not the one whose buy just
  failed. Only on the last step that can still fill (one step left) may any asset take the buy.
- A return across a gap (missing candles) spans several steps, so it never enters the 15-minute volatility estimate.
- `node test/synthetic.mjs` checks these paths: no dip at all, a missing candle after a buy, an asset that goes silent
  for good, steps with no BTC candle, an asset trading only every other step, a gapped asset in the last steps, a
  same-step retry, a rejected sell, and an order whose asset comes last in its step.
- The window end is derived from the first line (windows start on a 12-hour boundary and run 288 steps). A step
  counter backs it up. No order is sent on the last step, because it could never fill.
- Deterministic: no clock, no randomness, no I/O but stdin/stdout. Unreadable lines are answered `{"action":"hold"}`.
