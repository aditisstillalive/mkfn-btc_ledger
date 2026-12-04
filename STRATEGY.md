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
3. It times that trade. It tracks each asset's close-to-close log return against an EWMA volatility (λ = 0.94, 12-candle
   warm-up) and buys the first asset whose candle drops at least 2 sigmas against BTC. Such drops tend to revert over
   the next candles, so the trade's own move leans positive.
4. It holds the position for two candles, then sells 100% (fills at the next open).
5. Fallback: if no dip has come by the last 16 steps (4 hours), it buys anyway, retrying each line until a buy fills, so
   the entry always has its filled trade. Any position still open at the end is closed by the replay's final sale.

## Robustness

- Fills are checked from timestamps: an order filled only if that asset's next line is exactly 15 minutes later.
  A rejected order (no candle at the next step) goes back to scanning, or the sell is repeated.
- The window end is derived from the first line (windows start on a 12-hour boundary and run 288 steps). A step
  counter backs it up. No order is sent on the last step, because it could never fill.
- Deterministic: no clock, no randomness, no I/O but stdin/stdout. Unreadable lines are answered `{"action":"hold"}`.
