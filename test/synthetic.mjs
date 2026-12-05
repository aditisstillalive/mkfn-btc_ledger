// Synthetic checks of main.ts on paths the practice window never exercises: no dip at all (fallback), a missing
// candle right after a buy (retry), an asset that goes silent for good right after a buy (stuck-asset case), steps where
// BTC has no candle (no line for any asset), and an asset that only trades every other step.
// Run: node test/synthetic.mjs   (exits 1 on any failure)
//
// The fill model follows RULES.txt: an order decided on an asset's line at step t fills at the open of that asset's
// candle at t + 15 min, if that candle exists and t is not the last step; otherwise it is rejected (no_candle/after_end).

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const STEP = 15 * 60_000;
const T0 = Date.UTC(2026, 11, 11, 12, 15); // the final window's first close
const STEPS = 288;
const ASSETS = [['ETH', 33_000_000_000], ['SOL', 1_500_000_000], ['RAY', 18_000_000]];
const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'main.ts');

/** Lines for a window; has(asset, k) says whether that asset has a candle at step k. */
function feed(has) {
  const lines = [];
  for (let k = 0; k < STEPS; k++) {
    for (const [a, p] of ASSETS) {
      if (!has(a, k)) continue;
      const px = String(p + (k % 2)); // a tiny wiggle: never a 2-sigma dip
      lines.push({ asset: a, t: T0 + k * STEP, open: px, high: px, low: px, close: px, volume: '0' });
    }
  }
  return lines;
}

/** opts.sells: filled sells wanted; opts.rejected: rejected orders wanted (counted only when given). */
function run(name, has, opts = {}) {
  const lines = feed(has);
  const input = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  const r = spawnSync(process.execPath, [MAIN], { input, encoding: 'utf8' });
  const out = r.stdout.split('\n').filter((s) => s !== '');
  const fails = [];
  if (r.status !== 0) fails.push(`exit ${r.status}: ${r.stderr}`);
  if (r.stderr) fails.push(`stderr: ${r.stderr.slice(0, 200)}`);
  if (out.length !== lines.length) fails.push(`${out.length} answers for ${lines.length} lines`);
  const present = new Set(lines.map((l) => `${l.asset}@${l.t}`));
  const lastT = T0 + (STEPS - 1) * STEP;
  let filledBuys = 0, filledSells = 0, held = false;
  const log = [];
  out.forEach((s, i) => {
    const d = JSON.parse(s), l = lines[i];
    if (d.action === 'hold') return;
    const fills = l.t < lastT && present.has(`${l.asset}@${l.t + STEP}`);
    log.push(`${d.action} ${l.asset} k=${(l.t - T0) / STEP}${fills ? '' : ' (rejected)'}`);
    if (!fills) return;
    if (d.action === 'buy') { filledBuys++; held = true; }
    if (d.action === 'sell' && held) { filledSells++; held = false; }
  });
  if (filledBuys !== 1) fails.push(`${filledBuys} filled buys, want exactly 1`);
  if (opts.sells !== undefined && filledSells !== opts.sells) fails.push(`${filledSells} filled sells, want ${opts.sells}`);
  const rejected = log.filter((s) => s.endsWith('(rejected)')).length;
  if (opts.rejected !== undefined && rejected !== opts.rejected) fails.push(`${rejected} rejected orders, want ${opts.rejected}`);
  const ok = fails.length === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${log.join(', ') || 'no orders'}${filledSells ? '' : ' (closed by the final sale)'}`);
  for (const f of fails) console.log(`     ${f}`);
  return ok;
}

const results = [
  run('flat market, fallback', () => true),
  run('ETH missing right after the fallback buy', (a, k) => !(a === 'ETH' && (k === 273 || k === 280))),
  run('stuck asset: ETH silent for good after the fallback buy', (a, k) => !(a === 'ETH' && k >= 273)),
  run('stuck asset in the forced stage', (a, k) => !(a === 'ETH' && k >= 281)),
  run('BTC gaps: steps with no line at all', (_a, k) => ![100, 200, 274, 283].includes(k)),
  run('ETH only every other step late: prefer a contiguous asset', (a, k) => !(a === 'ETH' && k >= 260 && k % 2 === 1)),
  // Review regression: ETH only at k=285 (missing 284 and 286), SOL/RAY contiguous 284..287, nothing in 250..283.
  // A gapped ETH must not take the buy at k=285 (2 steps left): SOL does, and fills at 286.
  run('late gapped ETH must not take the buy with 2 steps left', (a, k) =>
    k < 250 || (k >= 284 && (a === 'ETH' ? k === 285 : true))),
  // ETH contiguous 284..285 takes the forced buy at 285 and has no candle at 286. SOL's line at 286 proves it (ETH's
  // line would have come first), so SOL retries at once with 1 step left and fills at 287.
  run('same-step retry: ETH buy rejected, SOL buys on the next step', (a, k) =>
    k < 250 || (k >= 284 && (a === 'ETH' ? k <= 285 : true)), { rejected: 1 }),
  // The sell decided on ETH at k=275 finds no ETH candle at 276: rejected, and sold again on ETH's next line (277).
  run('rejected sell is retried', (a, k) => !(a === 'ETH' && k === 276), { sells: 1, rejected: 1 }),
  // ETH/SOL absent at even steps late, so the fallback buys RAY at 272. At 273 ETH and SOL lines come before RAY's at
  // the fill step: they must not be read as a rejection (no second buy, nothing rejected).
  run('order asset last in its step: no false rejection', (a, k) => !(a !== 'RAY' && k >= 260 && k % 2 === 0), { sells: 1, rejected: 0 }),
];
process.exit(results.every(Boolean) ? 0 : 1);
