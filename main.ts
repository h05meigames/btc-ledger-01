// btc-ledger-01: deterministic trend bot for agent-fun/btc-ledger/v1.
//
// Idea: each of ETH, SOL, RAY is quoted in BTC, so a position only pays when
// the asset beats BTC. The bot rides a rising asset and steps aside when the
// trend turns, because the score is final BTC times (1 - worst drawdown):
// a deep drawdown costs as much as a lost gain, so exits are at least as
// important as entries. No randomness anywhere; the same candles always give
// the same answers.
//
// Per asset the bot keeps:
//   - fast and slow EMAs of the log close (trend filter),
//   - the log return over a lookback window (momentum confirmation),
//   - the highest close since entry (trailing stop) and the entry fill price
//     (hard stop), plus a short cooldown after an exit so one noisy candle
//     cannot churn the book straight back in (each round trip costs 0.6%).
//
// It also keeps a small internal ledger (cash + positions valued at latest
// closes) so a buy is only sent when the cash on hand can actually pay for
// it; the ledger mirrors the engine's fills (next candle's open, 0.3% fee)
// closely enough for sizing. Buys are a fixed share of total holdings, sells
// always close the whole position.
//
// Entry: flat, fast EMA above slow EMA, momentum over the lookback above the
// minimum, and no cooldown running. The momentum bar is deliberately high
// (+2% over 12 candles): a crossover alone is cheap talk, and in a 72-hour
// window the big, tradeable moves clear 2% easily while the noise does not.
// Exit:  fast EMA below slow EMA, or close below the trailing stop under the
// post-entry peak, or close below the hard stop under the entry fill.
//
// Parameters come from the environment only so the same file can be swept
// offline; with no environment set the compiled-in defaults below are used,
// and the graded run uses those defaults.
//
// Protocol: one JSON candle line in on stdin, exactly one JSON decision line
// out on stdout, before the next line is read. Prices are decimal integer
// strings in pBTC per whole unit. A line that cannot be read is answered
// with a hold so the bot never breaks lockstep.

const STEP_MS = 15 * 60_000;
const HOLD = { action: 'hold' } as const;

// Tunable parameters (defaults are the shipped configuration).
function envNum(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}
const FAST_SPAN = envNum('BL_FAST', 8); // fast EMA span, in candles
const SLOW_SPAN = envNum('BL_SLOW', 24); // slow EMA span, in candles
const MOM_LOOKBACK = Math.max(1, Math.round(envNum('BL_MOM_LB', 12))); // candles
const MOM_MIN = envNum('BL_MOM_MIN', 0.02); // min log return over lookback
const TRAIL_PCT = envNum('BL_TRAIL', 0.04); // trailing stop under post-entry peak
const STOP_PCT = envNum('BL_STOP', 0.05); // hard stop under entry fill price
const BUY_PCT = Math.max(20, Math.min(100, Math.round(envNum('BL_BUY_PCT', 30))));
const COOLDOWN = Math.max(0, Math.round(envNum('BL_COOLDOWN', 16))); // per-asset candles after an exit
const START_PBTC = 1_000_000_000_000;
const FEE = 0.997; // keep 99.7% after the 0.3% fee

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: number; // pBTC reserved for a buy (0 for a sell)
  qty: number; // 1e-12 units to sell (0 for a buy)
}

interface AssetState {
  closes: number[]; // log closes, newest last
  emaFast: number | null;
  emaSlow: number | null;
  qty: number; // 1e-12 units held (bot's own estimate)
  pending: Pending | null;
  entryPrice: number; // pBTC per unit at fill, 0 when flat
  peakPrice: number; // highest close in pBTC since entry, 0 when flat
  cooldownUntil: number; // per-asset candle count before which no new buy
  lastClose: number; // latest close in pBTC
  lastT: number;
  seen: number; // candles seen for this asset (its own clock, not global lines)
}

const assets = new Map<string, AssetState>();
let cash = START_PBTC; // pBTC, bot's own estimate
let pendingSpend = 0; // pBTC reserved by buys waiting to fill

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = {
      closes: [], emaFast: null, emaSlow: null, qty: 0, pending: null,
      entryPrice: 0, peakPrice: 0, cooldownUntil: -1, lastClose: 0, lastT: 0, seen: 0,
    };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings estimate: cash plus every position at its latest close. */
function totalHoldings(): number {
  let e = cash - pendingSpend;
  for (const s of assets.values()) {
    if (s.qty > 0 && s.lastClose > 0) e += (s.qty * s.lastClose) / 1e12;
  }
  return e;
}

/**
 * Settle the order decided on this asset's previous line. It filled at this
 * candle's open exactly when this is the very next step; otherwise the
 * engine rejected it (no next candle) and nothing changed.
 */
function settle(s: AssetState, t: number, open: number): void {
  const p = s.pending;
  s.pending = null;
  if (p === null || t !== p.t + STEP_MS || open <= 0) {
    if (p !== null && p.side === 'buy') pendingSpend -= p.spend;
    return;
  }
  if (p.side === 'buy') {
    pendingSpend -= p.spend;
    const qty = Math.floor(((p.spend * FEE) * 1e12) / open);
    if (qty > 0) {
      cash -= p.spend;
      s.qty += qty;
      s.entryPrice = open;
      s.peakPrice = open;
    }
  } else {
    const proceeds = Math.floor((((p.qty * open) / 1e12) * FEE));
    if (proceeds > 0 && p.qty > 0) {
      cash += proceeds;
      s.qty -= p.qty;
      if (s.qty <= 0) {
        s.qty = 0;
        s.entryPrice = 0;
        s.peakPrice = 0;
      }
    }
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
  if (typeof asset !== 'string' || !Number.isSafeInteger(t)) return HOLD;
  if (typeof open !== 'string' || typeof close !== 'string') return HOLD;
  if (!/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const o = Number(BigInt(open));
  const k = Number(BigInt(close));
  if (!(o > 0) || !(k > 0)) return HOLD;

  const s = stateFor(asset as string);
  s.seen += 1; // this asset's own candle count: the cooldown clock
  settle(s, t as number, o);
  s.lastClose = k;
  s.lastT = t as number;

  // Update trend state on the log close.
  const logClose = Math.log(k);
  const aF = 2 / (FAST_SPAN + 1);
  const aS = 2 / (SLOW_SPAN + 1);
  s.emaFast = s.emaFast === null ? logClose : logClose * aF + s.emaFast * (1 - aF);
  s.emaSlow = s.emaSlow === null ? logClose : logClose * aS + s.emaSlow * (1 - aS);
  s.closes.push(logClose);
  if (s.closes.length > 200) s.closes.splice(0, s.closes.length - 200);
  if (s.qty > 0 && k > s.peakPrice) s.peakPrice = k;

  const held = s.qty > 0;
  const trendUp = s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow;
  const momentum =
    s.closes.length > MOM_LOOKBACK
      ? logClose - s.closes[s.closes.length - 1 - MOM_LOOKBACK]
      : -Infinity;

  if (held) {
    const trailHit = s.peakPrice > 0 && k < s.peakPrice * (1 - TRAIL_PCT);
    const stopHit = s.entryPrice > 0 && k < s.entryPrice * (1 - STOP_PCT);
    if (!trendUp || trailHit || stopHit) {
      // Sell the whole position: a sell asking for more than held closes it.
      const e = totalHoldings();
      const qty = Math.min(s.qty, Math.floor(((e * 1.0 * 1e12) / k)));
      if (qty <= 0) return HOLD;
      s.pending = { side: 'sell', t: t as number, spend: 0, qty };
      s.cooldownUntil = s.seen + COOLDOWN;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Flat: enter only on a confirmed uptrend with real momentum, after the
  // cooldown, and only when the cash can pay for the buy.
  if (trendUp && momentum > MOM_MIN && s.seen > s.cooldownUntil) {
    const e = totalHoldings();
    const spend = Math.floor((e * BUY_PCT) / 100);
    if (spend > 0 && spend <= cash - pendingSpend) {
      pendingSpend += spend;
      s.pending = { side: 'buy', t: t as number, spend, qty: 0 };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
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
