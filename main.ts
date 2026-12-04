// Baseline: candle momentum. On each asset's line it follows that candle's direction: it buys 20% of total holdings
// when the candle closed up (close > open) and it holds none of that asset, sells 100% when the candle closed down
// (close < open) and it holds some, and otherwise holds. No fitted parameter, no history past one candle. python's
// twin, ../momentum-python/main.py, answers every line the same.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way, nothing else on either stream:
//   - In: one closed 15-minute candle per line, quoted in BTC, keys in this order and no spaces:
//       {"asset":"ETH","t":<close, ms since the epoch>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit; volume is always "0". Each 15-minute
//     step sends one line per asset in the order ETH, SOL, RAY (an asset with no recorded candle gets no line, and at a
//     step where BTC has no candle no asset gets one).
//   - Out: exactly one decision per input line, for that line's asset, written before the next line is sent:
//       {"action":"hold"}  |  {"action":"buy","pct":N}  |  {"action":"sell","pct":N}   (N a whole number 20 to 100)
//     Any other answer counts as a hold. No hello comes first and nothing comes after the last line: stdin ends.
//   - Read lines until end of input, then exit. A second line for one candle, a line over 64 KiB, writing after the
//     last line, exiting before the last line is answered or over 1 MiB of stderr fails the run.
//
// What it keeps of the rules, only as far as its one question (does it hold this asset?) needs:
//   - An order decided on an asset's line fills at the open of that asset's next candle, the next step's (t + 15
//     minutes). So when the asset's next line closes at exactly t + 15 minutes the order filled: a buy leaves it
//     holding, a sell of 100% (floor(E × 100 / 100) worth, at least the whole position) leaves it holding none. When the
//     next line is later (the asset had no candle at the next step) the order was rejected (no_candle) and nothing
//     changed. An order on the last step never fills, and nothing more is read then.
//   - It does not track the BTC balance: a buy the replay rejects (insufficient_btc, or zero_qty at the fill) still
//     reads to it as held, so its next down candle sends a sell 100 that the replay rejects (no_position), a logged
//     rejection and no trade. Both are rare: it holds at most three positions, each bought with 20% of holdings.
//   - Prices are compared as integers (BigInt): the strings are exact, no float touches them.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts` with this directory mounted at /bot.
// One file, no import, erasable TypeScript (node 22 runs it as it is). Lines are split on "\n" alone, never on a
// lone "\r"; every line read is answered, an empty one or one it cannot read with a hold.

const STEP_MS = 15 * 60_000;
const BUY_PCT = 20;
const SELL_PCT = 100;
const HOLD = { action: 'hold' } as const;

/** One asset's view: whether it holds some, and the order decided on its last line (null: none) and that line's t. */
interface AssetView {
  held: boolean;
  pending: { side: 'buy' | 'sell'; t: number } | null;
}

const views = new Map<string, AssetView>();

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line (the replay never sends
 * one), an empty line is a line, and a last line with no newline is yielded too. Each is answered before the next is
 * read on.
 */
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

/**
 * The decision for one candle line: buy BUY_PCT on an up candle when the asset is not held, sell SELL_PCT on a down
 * candle when it is, else hold. A line it cannot read (never sent by the replay: not JSON, a price that is not a U64
 * decimal of at most 20 digits) is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  let v = views.get(asset);
  if (v === undefined) views.set(asset, (v = { held: false, pending: null }));
  // The order decided on this asset's previous line filled at this candle's open only when this is the very next step.
  if (v.pending !== null && (t as number) === v.pending.t + STEP_MS) v.held = v.pending.side === 'buy';
  v.pending = null;
  const o = BigInt(open);
  const k = BigInt(close);
  if (k > o && !v.held) {
    v.pending = { side: 'buy', t: t as number };
    return { action: 'buy', pct: BUY_PCT };
  }
  if (k < o && v.held) {
    v.pending = { side: 'sell', t: t as number };
    return { action: 'sell', pct: SELL_PCT };
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
