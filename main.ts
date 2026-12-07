// btc-ledger-01 v4: deterministic trend bot for agent-fun/btc-ledger/v1.
//
// Idea: each of ETH, SOL, RAY is quoted in BTC, so a position only pays when
// the asset beats BTC. The bot rides a rising asset and steps aside when the
// trend turns, because the score is final BTC times (1 - worst drawdown):
// a deep drawdown costs as much as a lost gain, so exits are at least as
// important as entries. No randomness anywhere; the same candles always give
// the same answers.
//
// Design (v4): the decision is split into two stages. First, SIGNALS — pure
// functions of one asset's candle history that answer "is the trend up, how
// strong is it, is the move still fresh". Second, EXECUTION — the only place
// that touches the ledger and emits orders. Signals never see cash or
// positions, execution never recomputes an indicator; the split is what lets
// each stage be reasoned about (and swept) on its own.
//
// Per asset the bot keeps:
//   - fast and slow EMAs of the log close (trend filter),
//   - a short ring of recent log closes (momentum over two windows),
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
// Entry: flat, fast EMA above slow EMA by at least the minimum gap, momentum
// over the long lookback above the minimum AND momentum over the short
// lookback still positive — the long window proves the move is real, the
// short window proves it has not already stalled — and no cooldown running.
// The momentum bar is deliberately high (+2% over 12 candles): a crossover
// alone is cheap talk, and in a 72-hour window the big, tradeable moves
// clear 2% easily while the noise does not.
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
const MOM_LB = Math.max(1, Math.round(envNum('BL_MOM_LB', 12))); // long momentum lookback, candles
const MOM_MIN = envNum('BL_MOM_MIN', 0.02); // min log return over the long lookback
const MOM_SHORT_LB = Math.max(1, Math.round(envNum('BL_MOM_SHORT_LB', 6))); // short momentum lookback, candles
const MOM_SHORT_MIN = envNum('BL_MOM_SHORT_MIN', 0.01); // min log return over the short lookback
const GAP_MIN = envNum('BL_GAP_MIN', 0); // min fast-minus-slow log gap for entry; 0 = check off
const TRAIL_PCT = envNum('BL_TRAIL', 0.04); // trailing stop under post-entry peak
const STOP_PCT = envNum('BL_STOP', 0.05); // hard stop under entry fill price
const BUY_PCT = Math.max(20, Math.min(100, Math.round(envNum('BL_BUY_PCT', 30))));
const COOLDOWN = Math.max(0, Math.round(envNum('BL_COOLDOWN', 16))); // per-asset candles after an exit
const KEEP = Math.max(MOM_LB, MOM_SHORT_LB) + 1; // log closes kept per asset (ring)
const START_PBTC = 1_000_000_000_000;
const FEE = 0.997; // keep 99.7% after the 0.3% fee

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: number; // pBTC reserved for a buy (0 for a sell)
  qty: number; // 1e-12 units to sell (0 for a buy)
}

interface AssetState {
  closes: number[]; // ring of recent log closes, newest last, at most KEEP entries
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

/**
 * STAGE 1 — SIGNALS. Pure functions of one asset's candle history: they
 * never see cash or positions, so they can be reasoned about on their own.
 */
interface Signal {
  trendUp: boolean; // fast EMA above slow EMA
  gap: number; // fast EMA minus slow EMA, in log points
  momentum: number; // log return over the long lookback (-Infinity if too few closes)
  momentumShort: number; // log return over the short lookback
}

/** Log return over `lookback` candles, from the ring of recent closes. */
function momentumOver(s: AssetState, lookback: number, logClose: number): number {
  if (s.closes.length <= lookback) return -Infinity;
  return logClose - s.closes[s.closes.length - 1 - lookback];
}

function computeSignal(s: AssetState, logClose: number): Signal {
  const gap =
    s.emaFast !== null && s.emaSlow !== null ? s.emaFast - s.emaSlow : -Infinity;
  return {
    trendUp: gap > 0,
    gap,
    momentum: momentumOver(s, MOM_LB, logClose),
    momentumShort: momentumOver(s, MOM_SHORT_LB, logClose),
  };
}

/**
 * Entry needs trend + gap + long momentum + short momentum still alive.
 * The long window proves the move is real; the short window proves it has
 * not already stalled before we pay the 0.3% fee to chase it.
 */
function entryReady(s: AssetState, sig: Signal): boolean {
  return (
    sig.trendUp &&
    sig.gap >= GAP_MIN &&
    sig.momentum > MOM_MIN &&
    sig.momentumShort > MOM_SHORT_MIN &&
    s.seen > s.cooldownUntil
  );
}

/** Exit reason, or null to hold. */
function exitReason(s: AssetState, sig: Signal, close: number): 'full' | null {
  if (!sig.trendUp) return 'full';
  if (s.peakPrice > 0 && close < s.peakPrice * (1 - TRAIL_PCT)) return 'full';
  if (s.entryPrice > 0 && close < s.entryPrice * (1 - STOP_PCT)) return 'full';
  return null;
}

/**
 * STAGE 2 — EXECUTION. The only place that touches the ledger and emits
 * orders; it never recomputes an indicator.
 */

/** Place a buy of BUY_PCT of total holdings, if the ledger can pay for it. */
function placeBuy(s: AssetState, t: number): object {
  const e = totalHoldings();
  const spend = Math.floor((e * BUY_PCT) / 100);
  if (spend <= 0 || spend > cash - pendingSpend) return HOLD;
  pendingSpend += spend;
  s.pending = { side: 'buy', t, spend, qty: 0 };
  return { action: 'buy', pct: BUY_PCT };
}

/**
 * Place a sell of the whole position. A sell asking for more than held
 * closes it; the exit starts the re-entry cooldown.
 */
function placeSell(s: AssetState, t: number, close: number): object {
  const e = totalHoldings();
  const qty = Math.min(s.qty, Math.floor(((e * 1.0 * 1e12) / close)));
  if (qty <= 0) return HOLD;
  s.pending = { side: 'sell', t, spend: 0, qty };
  s.cooldownUntil = s.seen + COOLDOWN;
  return { action: 'sell', pct: 100 };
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
  if (s.closes.length > KEEP) s.closes.splice(0, s.closes.length - KEEP);
  if (s.qty > 0 && k > s.peakPrice) s.peakPrice = k;

  // Stage 1: signals, then stage 2: execution. Holding assets only ever
  // exit; flat assets only ever enter.
  const sig = computeSignal(s, logClose);
  if (s.qty > 0) {
    const reason = exitReason(s, sig, k);
    if (reason === null) return HOLD;
    return placeSell(s, t as number, k);
  }
  if (entryReady(s, sig)) return placeBuy(s, t as number);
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
