// BTC Ledger entry: drawdown-controlled trend following on ETH, SOL and RAY quoted in BTC.
//
// Score is final BTC times (1 - worst drawdown), so this bot trades rarely and small:
//   - Entry (buy 20% of total holdings): the fast EMA (8 candles) sits more than 0.3% above the
//     slow EMA (32 candles) and the 16-candle (4h) momentum is above +0.6%, after a 32-candle
//     warmup. At most one 20% position per asset, at most three positions.
//   - Exit (sell 100%): the fast EMA falls below the slow EMA, or the close drops 2.5% under
//     the fill price (hard stop).
//   - Equity guard: if the bot's own marked equity falls 2.5% under its peak, every position
//     is sold and entries pause for 32 candles.
//   - Eligibility fallback: if no trade has filled by step 200, one 20% buy is taken on the
//     first asset with positive EMA gap and momentum, so the entry always trades.
//
// The bot mirrors the ledger closely enough for its guard: orders decided on a candle fill at
// the asset's next candle open with the 0.3% fee; a missing next candle rejects the order.
// Prices arrive as integer pBTC strings and are read as BTC floats (values stay far below
// 2^53, so the conversion is exact). Deterministic: no randomness, no clock, no network.

const STEP_MS = 15 * 60_000;
const FEE_KEEP = 0.997;
const BUY_PCT = 20;
const FAST_N = 8;
const SLOW_N = 32;
const MOM_N = 16;
const GAP_MIN = 0.003;
const MOM_MIN = 0.006;
const HARD_STOP = 0.025;
const DD_GUARD = 0.025;
const DD_PAUSE_STEPS = 32;
const FALLBACK_STEP = 200;
const REENTRY_COOLDOWN_STEPS = 4;
const HOLD = { action: 'hold' } as const;

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: number; // buy: BTC to spend at the fill
  qty: number; // sell: units to sell at the fill
}

interface AssetState {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  qty: number; // units held (filled)
  entryPrice: number; // open price of the fill that opened the position
  pending: Pending | null;
  latestClose: number;
  cooldownUntilStep: number; // no new entry for this asset until this step (set when a sell is decided)
}

const assets = new Map<string, AssetState>();
let btcBalance = 1;
let equityPeak = 1;
let pauseUntilStep = -1;
let stepIndex = -1;
let lastT = -1;
let filledTrades = 0;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], emaFast: null, emaSlow: null, qty: 0, entryPrice: 0, pending: null, latestClose: 0, cooldownUntilStep: -1 };
    assets.set(asset, s);
  }
  return s;
}

function ema(prev: number | null, x: number, n: number): number {
  if (prev === null) return x;
  return prev + (2 / (n + 1)) * (x - prev);
}

function equity(): number {
  let e = btcBalance;
  for (const s of assets.values()) e += s.qty * s.latestClose;
  return e;
}

function reservedBuys(): number {
  let r = 0;
  for (const s of assets.values()) if (s.pending !== null && s.pending.side === 'buy') r += s.pending.spend;
  return r;
}

function openPositions(): number {
  let n = 0;
  for (const s of assets.values()) if (s.qty > 0) n += 1;
  return n;
}

/** Apply this asset's pending order at this candle's open when it is the very next step. */
function settlePending(s: AssetState, t: number, open: number): void {
  if (s.pending === null) return;
  const p = s.pending;
  s.pending = null;
  if (t !== p.t + STEP_MS) return; // no candle at the next step: the order was rejected
  if (p.side === 'buy') {
    if (p.spend > btcBalance) return;
    const qty = (p.spend * FEE_KEEP) / open;
    if (qty <= 0) return;
    btcBalance -= p.spend;
    s.qty += qty;
    s.entryPrice = open;
    filledTrades += 1;
  } else {
    const qty = Math.min(p.qty, s.qty);
    if (qty <= 0) return;
    btcBalance += qty * open * FEE_KEEP;
    s.qty -= qty;
    if (s.qty < 1e-15) s.qty = 0;
    filledTrades += 1;
  }
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (tNum !== lastT) {
    lastT = tNum;
    stepIndex += 1;
  }
  const s = stateFor(asset);
  const openPx = Number(open) / 1e12;
  const closePx = Number(close) / 1e12;
  settlePending(s, tNum, openPx);
  s.latestClose = closePx;
  s.closes.push(closePx);
  if (s.closes.length > 64) s.closes.shift();
  s.emaFast = ema(s.emaFast, closePx, FAST_N);
  s.emaSlow = ema(s.emaSlow, closePx, SLOW_N);

  const e = equity();
  if (e > equityPeak) equityPeak = e;
  const held = s.qty > 0;

  // Equity drawdown guard: cut everything and pause entries.
  if (e < equityPeak * (1 - DD_GUARD)) {
    equityPeak = e;
    pauseUntilStep = stepIndex + DD_PAUSE_STEPS;
    if (held) {
      s.pending = { side: 'sell', t: tNum, spend: 0, qty: s.qty };
      s.cooldownUntilStep = stepIndex + REENTRY_COOLDOWN_STEPS;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  if (held) {
    if (closePx < s.entryPrice * (1 - HARD_STOP) || (s.emaFast as number) < (s.emaSlow as number)) {
      s.pending = { side: 'sell', t: tNum, spend: 0, qty: s.qty };
      s.cooldownUntilStep = stepIndex + REENTRY_COOLDOWN_STEPS;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  if (s.pending !== null) return HOLD;
  if (stepIndex <= s.cooldownUntilStep) return HOLD;
  if (s.closes.length < SLOW_N) return HOLD;
  if (stepIndex <= pauseUntilStep) return HOLD;
  if (openPositions() >= 3) return HOLD;

  const mom = closePx / s.closes[s.closes.length - 1 - MOM_N] - 1;
  const gap = (s.emaFast as number) / (s.emaSlow as number) - 1;
  const strong = gap > GAP_MIN && mom > MOM_MIN;
  const fallback = stepIndex >= FALLBACK_STEP && filledTrades === 0 && reservedBuys() === 0 && gap > 0 && mom > 0;
  if (!strong && !fallback) return HOLD;

  const spend = (e * BUY_PCT) / 100;
  if (spend > btcBalance - reservedBuys()) return HOLD;
  s.pending = { side: 'buy', t: tNum, spend, qty: 0 };
  return { action: 'buy', pct: BUY_PCT };
}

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
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
