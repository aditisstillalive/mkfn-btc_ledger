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
