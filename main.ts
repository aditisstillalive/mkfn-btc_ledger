// BTC Ledger entry: "one-dip ledger keeper".
//
// The score is floor(F × e_w / peak_w): final BTC times one minus the worst drawdown, and F itself is the last point of
// the equity curve. Fees are 0.3% a side and every trade is at least 20% of holdings, so a round trip costs at least
// 0.12% of holdings, while no signal measured on the practice window predicts a 15-minute alt/BTC move large enough to
// pay that. So the bot keeps BTC and makes exactly the one round trip the bar requires, as cheaply as the rules allow
// (20%), and times it: it waits for a sharp one-candle drop of an asset against BTC (a dip, which tends to revert) and
// holds it for three candles. If no dip comes, a fallback near the end of the window makes the trade anyway, retrying until
// it fills, so the entry always has its filled trade. STRATEGY.md has the reasoning and the numbers.
//
// Protocol agent-fun/btc-ledger/v1: one JSON candle per line in (ETH, SOL, RAY per 15-minute step, prices in pBTC as
// decimal strings), exactly one JSON decision per line out. Deterministic: no clock, no randomness, no I/O but stdio.

const STEP_MS = 15 * 60_000;
const HALF_DAY_MS = 12 * 3_600_000;
const WINDOW_STEPS = 288; // both the practice and the final window are 288 steps of 15 minutes
const BUY_PCT = 20; // the smallest trade the rules allow: fees scale with size, the edge does not
const DIP_Z = -2.0; // a close-to-close move at most this many EWMA sigmas counts as a dip
// Candles of an asset before its volatility estimate is trusted: above the EWMA's ~1/(1-λ) ≈ 17-sample memory, so an
// early, under-estimated variance cannot fake a 2-sigma dip.
const WARMUP = 24;
const EWMA_LAMBDA = 0.94;
// Practice window, 21 dips at z <= -2 pooled over ETH/SOL/RAY, mean drift-adjusted move from the fill open:
// +28 bp after 1 candle, +55 after 2, +84 after 3, +91 after 4, then flat. Three candles keeps most of the bounce
// for the least exposure (sd ~75 bp on the asset, ~15 bp on 20% of holdings).
const HOLD_CANDLES = 3; // candles held after the fill before the exit order
const FALLBACK_STEPS = 16; // the last 4 hours: trade without a 2-sigma dip, retrying until a fill
const FALLBACK_FORCE_STEPS = 8; // in its first half the fallback still waits for a down candle (z <= FALLBACK_Z)
const FALLBACK_Z = -0.5;
const LAST_CHANCE_STEPS = 2; // in the last steps any asset may take the buy, gapped or not

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };
const HOLD: Decision = { action: 'hold' };

/** One asset's running state: its last close and an EWMA variance of its close-to-close log returns. */
interface AssetStats {
  lastT: number;
  lastClose: number;
  variance: number;
  n: number;
}

/** The single round trip, as a small state machine. */
type Trade =
  | { phase: 'scan' }
  | { phase: 'buying'; asset: string; t: number }
  | { phase: 'holding'; asset: string; held: number }
  | { phase: 'selling'; asset: string; t: number }
  | { phase: 'done' };

const stats = new Map<string, AssetStats>();
let trade: Trade = { phase: 'scan' };
let endT = 0; // close time of the window's last step, set from the first line
let stepsSeen = 0;
let lastStepT = 0;
let failedAsset = ''; // the asset whose last buy was rejected for lack of a next candle

/** The window's last close: windows start on a 12-hour boundary (00:15Z or 12:15Z first close) and run 288 steps. */
function windowEnd(firstT: number): number {
  return Math.floor((firstT - STEP_MS) / HALF_DAY_MS) * HALF_DAY_MS + WINDOW_STEPS * STEP_MS;
}

/**
 * Updates an asset's stats with a new close. Returns the close-to-close move in EWMA sigmas (0 when unknown) and whether
 * the asset also had a candle at the previous step. A return across a gap spans several steps, so it never enters the
 * 15-minute variance or the warm-up count: the gap only re-bases the last close.
 */
function observe(asset: string, t: number, close: number): { z: number; contiguous: boolean } {
  const s = stats.get(asset);
  if (s === undefined) {
    stats.set(asset, { lastT: t, lastClose: close, variance: 0, n: 0 });
    return { z: 0, contiguous: false };
  }
  const contiguous = t === s.lastT + STEP_MS;
  let z = 0;
  if (contiguous) {
    const r = Math.log(close / s.lastClose);
    if (s.n >= WARMUP && s.variance > 0) z = r / Math.sqrt(s.variance);
    s.variance = s.n === 0 ? r * r : EWMA_LAMBDA * s.variance + (1 - EWMA_LAMBDA) * r * r;
    s.n += 1;
  }
  s.lastT = t;
  s.lastClose = close;
  return { z, contiguous };
}

function decide(asset: string, t: number, close: number): Decision {
  if (endT === 0) endT = windowEnd(t);
  if (t !== lastStepT) {
    stepsSeen += 1;
    lastStepT = t;
  }
  const { z, contiguous } = observe(asset, t, close);

  // Resolve a waiting order. It filled only if its asset has a candle at the very next step, and that candle's line is
  // the proof. Once any line is later than that step, the order is known to be rejected (no_candle), even if its asset
  // never sends another line, so the bot never waits on a silent asset.
  if (trade.phase === 'buying') {
    if (trade.asset === asset && t === trade.t + STEP_MS) trade = { phase: 'holding', asset, held: 1 };
    else if (t > trade.t + STEP_MS) {
      failedAsset = trade.asset;
      trade = { phase: 'scan' };
    }
  } else if (trade.phase === 'selling') {
    if (trade.asset === asset && t === trade.t + STEP_MS) trade = { phase: 'done' };
    else if (t > trade.t + STEP_MS) trade = { phase: 'holding', asset: trade.asset, held: HOLD_CANDLES }; // sell again on its next line
  } else if (trade.phase === 'holding' && trade.asset === asset) {
    trade.held += 1;
  }

  const lastStep = t >= endT; // an order decided on the last step never fills
  if (lastStep) return HOLD;

  if (trade.phase === 'holding' && trade.asset === asset && trade.held >= HOLD_CANDLES) {
    trade = { phase: 'selling', asset, t };
    return { action: 'sell', pct: 100 };
  }
  if (trade.phase === 'scan') {
    const stepsLeft = Math.min((endT - t) / STEP_MS, WINDOW_STEPS - stepsSeen);
    const wantZ = stepsLeft <= FALLBACK_FORCE_STEPS ? Infinity : stepsLeft <= FALLBACK_STEPS ? FALLBACK_Z : DIP_Z;
    // A forced buy goes to an asset that is trading now (it had a candle at the previous step) and is not the one whose
    // buy just failed for lack of a candle, unless the last two steps leave no other chance. (A dip's z is only
    // ever non-zero on a contiguous candle.)
    const forced = wantZ !== DIP_Z;
    const eligible = stepsLeft <= LAST_CHANCE_STEPS || (contiguous && (!forced || asset !== failedAsset));
    if (z <= wantZ && eligible) {
      trade = { phase: 'buying', asset, t };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
}

/** Parses one candle line; anything unreadable is answered with a hold so the bot stays in lockstep. */
function answer(line: string): Decision {
  let c: { asset?: unknown; t?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const px = Number(close);
  if (!(px > 0)) return HOLD;
  return decide(asset, t as number, px);
}

/** stdin split on "\n", decoded as UTF-8; a final line without a newline is still answered. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(answer(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
