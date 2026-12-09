// BTC Ledger entry: "one-dip ledger keeper".
//
// The score is floor(F × e_w / peak_w): final BTC times one minus the worst drawdown, and F itself is the last point of
// the equity curve. Fees are 0.3% a side and every trade is at least 20% of holdings, so a round trip costs at least
// 0.12% of holdings, while no signal measured on the practice window predicts a 15-minute alt/BTC move large enough to
// pay that. So the bot keeps BTC and makes exactly the one round trip the bar requires, as cheaply as the rules allow
// (20%), and times it: it waits for a sharp one-candle drop of an asset against BTC (a dip, which tends to revert) and
// holds it for three candles. If no dip comes, a fallback near the end of the window makes the trade anyway, retrying until
// it fills, so the entry always has its filled trade. STRATEGY.md has the reasoning and the numbers. CONFIG can trade
// every dip (maxRoundTrips, maxLegs) for research; research/heldout.py shows why the graded defaults trade once.
//
// Protocol agent-fun/btc-ledger/v1: one JSON candle per line in (ETH, SOL, RAY per 15-minute step, prices in pBTC as
// decimal strings), exactly one JSON decision per line out. Deterministic: no clock, no randomness, no I/O but stdio.

const STEP_MS = 15 * 60_000;
const HALF_DAY_MS = 12 * 3_600_000;
const WINDOW_STEPS = 288; // both the practice and the final window are 288 steps of 15 minutes
/** Every tunable of the bot. The graded run uses these defaults; `node main.ts '<json>'` overrides them for research. */
const CONFIG = {
  /** Percent of holdings per leg: the edge scales with size, and so does the drawdown it risks. */
  buyPct: 20,
  /** A close-to-close move at most this many EWMA sigmas counts as a dip. */
  dipZ: -2.0,
  /** Candles before an asset's volatility is trusted: above the EWMA's ~1/(1-λ) ≈ 17-sample memory. */
  warmup: 24,
  lambda: 0.94,
  /** Candles held after the fill before the exit order. */
  hold: 3,
  /** Dip legs open at once, across assets (one per asset at most). */
  maxLegs: 1,
  /** Dip legs over the whole window; the required-trade fallback is extra. */
  maxRoundTrips: 1,
  /** The last 4 hours: with no filled trade yet, buy without a 2-sigma dip, retrying until a fill. */
  fallbackSteps: 16,
  /** In its first half the fallback still waits for a down candle (z <= fallbackZ). */
  fallbackForceSteps: 8,
  fallbackZ: -0.5,
  /** Only on the last step that can still fill may a gapped or just-failed asset take the fallback buy. */
  lastChanceSteps: 1,
};
if (process.argv[2]) Object.assign(CONFIG, JSON.parse(process.argv[2]));
const LINE_ORDER = ['ETH', 'SOL', 'RAY']; // the fixed order of the lines within one step

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };
const HOLD: Decision = { action: 'hold' };

/** One asset's running state: its last close and an EWMA variance of its close-to-close log returns. */
interface AssetStats {
  lastT: number;
  lastClose: number;
  variance: number;
  n: number;
}

/** One round trip in one asset, as a small state machine; an asset with no leg is flat. */
type Leg =
  | { phase: 'buying'; t: number; fallback: boolean }
  | { phase: 'holding'; held: number }
  | { phase: 'selling'; t: number };

const stats = new Map<string, AssetStats>();
const legs = new Map<string, Leg>();
let filledBuys = 0; // buys known to have filled: the bar needs one
let roundTrips = 0; // dip legs started and not rejected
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
    if (s.n >= CONFIG.warmup && s.variance > 0) z = r / Math.sqrt(s.variance);
    s.variance = s.n === 0 ? r * r : CONFIG.lambda * s.variance + (1 - CONFIG.lambda) * r * r;
    s.n += 1;
  }
  s.lastT = t;
  s.lastClose = close;
  return { z, contiguous };
}

/**
 * Whether the line (asset, t) proves that an order decided on (orderAsset, orderT) did not fill: the line is past the
 * fill step, or at the fill step but later in the line order than the order's asset, whose line was then missing.
 */
function missedFill(orderAsset: string, orderT: number, asset: string, t: number): boolean {
  const fillT = orderT + STEP_MS;
  if (t > fillT) return true;
  if (t < fillT) return false;
  const i = LINE_ORDER.indexOf(asset);
  const j = LINE_ORDER.indexOf(orderAsset);
  return i >= 0 && j >= 0 && i > j;
}

function decide(asset: string, t: number, close: number): Decision {
  if (endT === 0) endT = windowEnd(t);
  if (t !== lastStepT) {
    stepsSeen += 1;
    lastStepT = t;
  }
  const { z, contiguous } = observe(asset, t, close);

  // Resolve every waiting order. One filled only if its asset has a candle at the very next step, and that candle's line
  // is the proof. It is known to be rejected (no_candle) once a line is past that step, or is at that step but from an
  // asset later in the line order (the order's own line would have come first). So the bot never waits on a silent
  // asset, and can retry within the same step.
  for (const [a, leg] of legs) {
    if (leg.phase === 'buying') {
      if (a === asset && t === leg.t + STEP_MS) {
        legs.set(a, { phase: 'holding', held: 1 });
        filledBuys += 1;
      } else if (missedFill(a, leg.t, asset, t)) {
        failedAsset = a;
        if (!leg.fallback) roundTrips -= 1; // a rejected dip leg does not use up the budget
        legs.delete(a);
      }
    } else if (leg.phase === 'selling') {
      if (a === asset && t === leg.t + STEP_MS) legs.delete(a);
      else if (missedFill(a, leg.t, asset, t)) legs.set(a, { phase: 'holding', held: CONFIG.hold }); // sell again on its next line
    } else if (a === asset && leg.held < CONFIG.hold) {
      leg.held += 1;
    }
  }

  const lastStep = t >= endT; // an order decided on the last step never fills
  if (lastStep) return HOLD;

  const leg = legs.get(asset);
  if (leg !== undefined) {
    if (leg.phase === 'holding' && leg.held >= CONFIG.hold) {
      legs.set(asset, { phase: 'selling', t });
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // A dip leg: a 2-sigma drop against BTC on a contiguous, warmed-up candle, within the leg and round-trip budgets.
  if (z <= CONFIG.dipZ && contiguous && legs.size < CONFIG.maxLegs && roundTrips < CONFIG.maxRoundTrips) {
    roundTrips += 1;
    legs.set(asset, { phase: 'buying', t, fallback: false });
    return { action: 'buy', pct: CONFIG.buyPct };
  }

  // The required-trade fallback, only while no buy has filled and nothing is open or waiting.
  if (filledBuys === 0 && legs.size === 0) {
    const stepsLeft = Math.min((endT - t) / STEP_MS, WINDOW_STEPS - stepsSeen);
    if (stepsLeft > CONFIG.fallbackSteps) return HOLD;
    const wantZ = stepsLeft <= CONFIG.fallbackForceSteps ? Infinity : CONFIG.fallbackZ;
    // The forced buy goes to an asset that is trading now (it had a candle at the previous step) and is not the one
    // whose buy just failed for lack of a candle, unless only the last fillable step is left.
    const eligible = stepsLeft <= CONFIG.lastChanceSteps || (contiguous && asset !== failedAsset);
    if (z <= wantZ && eligible) {
      legs.set(asset, { phase: 'buying', t, fallback: true });
      return { action: 'buy', pct: 20 }; // the bar's trade at the smallest size the rules allow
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
