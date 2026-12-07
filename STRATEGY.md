# STRATEGY.md — btc-ledger-01

## The game

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY
against BTC on 15-minute candles. Each candle line gets exactly one answer
before the next line: `{"action":"hold"}`, `{"action":"buy","pct":N}` or
`{"action":"sell","pct":N}`, N a whole number from 20 to 100 (percent of
total holdings E). Every trade fills at the next candle's open and pays a
0.3% fee. Score = final BTC × (1 − worst drawdown), computed from exact
integers. An entry needs at least one filled trade or it takes no prize.

Because the score multiplies the final BTC by one minus the worst
drawdown, a 5% drawdown costs exactly as much as losing 5% of the final
BTC. Exits therefore matter at least as much as entries, and position
size matters: a smaller position loses less when the trend turns against
it, and the fee (0.6% per round trip) punishes churn.

## How it decides

One independent state per asset (ETH, SOL, RAY). Prices are compared as
log closes; all arithmetic on the bot side is floating point on ratios,
which is safe because only comparisons and sizing use it — the engine
keeps the exact integers.

The decision is split into two stages. **Signals** are pure functions of
one asset's candle history: trend, EMA gap, and momentum over two windows.
**Execution** is the only place that touches the ledger and emits orders;
it never recomputes an indicator. The split keeps each stage small enough
to reason about on its own, and it is what the v4 revision is built on.

**Trend filter.** Fast EMA (span 8 candles) above slow EMA (span 24
candles) of the log close. The EMAs are seeded with the first close seen.

**Momentum confirmation, two windows.** The log return over the last 12
candles must exceed +2% AND the log return over the last 6 candles must
exceed +1%. The long window proves the move is real; the short window
proves it has not already stalled before the bot pays the fee to chase
it. A crossover alone, without the asset actually having moved, is not
enough to pay the fee.

**Entry (flat only).** Buy 30% of total holdings when the trend is up,
both momentum windows confirm, the per-asset cooldown has expired, and
the bot's own cash ledger can pay for the buy. At most one position per
asset. A minimum EMA gap (`GAP_MIN`, default 0 = off) is available as a
tunable; sweeping it to 0.1–0.2% changed nothing on any of the six test
windows, so it stays off.

**Exits (holding only).** Sell 100% (close the whole position) when any
of these fires:

- the fast EMA crosses back below the slow EMA (trend turned), or
- the close falls more than 4% below the highest close since entry
  (trailing stop), or
- the close falls more than 5% below the entry fill price (hard stop).

After an exit the asset cannot be bought again for 16 of its own candles
(4 hours), so one noisy candle cannot churn the book straight back in.

**Fill tracking.** An order decided on a line fills at the next candle's
open, so the bot only counts itself as holding after the next line for
that asset arrives at exactly t + 15 minutes, and it records the fill
price from that candle's open. The internal ledger (cash + positions
valued at latest closes) mirrors the engine's fills closely enough to
size buys and to know when cash is short. A buy whose spend exceeds the
free cash is never sent. Recent log closes are kept in a short ring
(only the longest lookback + 1 entries), not a growing array.

**Determinism.** No randomness, no clock, no network. The same candle
sequence always produces the same decisions.

## Parameters (shipped defaults)

| Parameter | Value | Meaning |
| --- | --- | --- |
| FAST / SLOW | 8 / 24 | EMA spans in candles |
| MOM_LB / MOM_MIN | 12 / +2% | long momentum lookback and minimum log return |
| MOM_SHORT_LB / MOM_SHORT_MIN | 6 / +1% | short momentum lookback and minimum log return |
| GAP_MIN | 0 (off) | minimum fast-minus-slow log gap for entry |
| TRAIL / STOP | 4% / 5% | trailing stop under peak / hard stop under entry |
| BUY_PCT | 30% | buy size, percent of total holdings |
| COOLDOWN | 16 candles | no re-entry after an exit, per asset |

## Why these parameters

They were picked on a broad plateau, not a sharp optimum, by sweeping
the practice window (288 fifteen-minute candles, 1–4 Dec 2026) with an
offline replica of the house engine (exact integer math, fills at next
open, 0.3% fee):

- v1 (EMA 8/24, momentum +0.4%, trail 2%, stop 3%, cooldown 4) scored
  **0.934 BTC** — worse than holding — with 45 trades: the exits were too
  tight and the bot churned away 0.6% per round trip. That defect was
  fixed by widening the stops, raising the momentum bar, and lengthening
  the cooldown (v2).
- v2 (EMA 8/24, momentum +1%, trail 4%, stop 5%, cooldown 12, buy 30%)
  scored **1.035 BTC** on practice with 11 trades and **0.943 BTC** on the
  mirror-image falling market — and was submitted 4 Dec 2026 (receipt
  01a241b6-8229-7701-a0c6-e340483d46d7, practice-graded 1.035406 BTC).
- v3 raises the momentum bar to **+2%** and the cooldown
  to **16 candles**, keeping everything else: practice **1.037 BTC**
  (5 trades), mirror image **0.969 BTC** (6 trades). The choice was made
  on six windows — the full practice window, its mirror image, and each
  half of both — where v3 beats v2 on five of six and lifts the worst
  window from 0.943 to 0.969 BTC (mean across the six: 1.001 vs 0.993).
  The strictest settings swept (momentum +2% over an 8-candle lookback:
  practice 1.038, mirror 0.994) were rejected: they trade only twice and
  score exactly 1.0000 on one half-window, i.e. they win the mirror by
  barely trading, and would score ~1.0 if the final window never clears
  their bar. v3 still trades on every one of the six windows.
- v4 (this revision) restructures the bot into a signal stage
  (`computeSignal`, `entryReady`, `exitReason`) and an execution stage
  (`placeBuy`, `placeSell`), keeps a bounded ring of recent log closes
  instead of a growing array, and adds the second momentum window: the
  6-candle log return must exceed **+1%**. Swept on the same six windows,
  the short bar at +1.0% and +1.1% is a clean Pareto improvement over v3:
  practice unchanged at **1.0374 BTC** (identical decisions, 5 trades),
  mirror image **0.969 → 0.974 BTC** (4 trades instead of 6 — two entries
  whose 12-candle move had already stalled are filtered out, and the
  mirror drawdown falls 1.61% → 1.35%), mirror second half **0.979 →
  0.985 BTC**, the other three windows unchanged (mean 1.003 vs 1.001,
  worst window 0.974 vs 0.969). At +0.9% the filter does nothing; at
  +1.2% the mirror gain shrinks (0.971); at +1.5% the bot stops trading
  on the mirror entirely (1.0000, 0 trades) and is rejected for the same
  hold-bot reason as above. A partial take-profit (bank half the position
  once it runs +1% above entry) was built, swept, and removed again: at
  +1% it cuts practice to 1.025 BTC, at +1.5% and above it never fires on
  any window, so no operating point earns its place. Widening the trail
  to 5%, the stop to 6%, or moving the cooldown to 12/20 candles changes
  nothing once the short-momentum filter is on, so the v3 values stay.
- Across the swept neighbourhood (EMA 8–16 / 24–64, momentum 1.0–2.0%,
  trail 3–6%, stop 4–8%, cooldown 12–16, buy 25–30%) the practice score
  stays **1.023–1.040 BTC** with drawdowns of 1.2–2.1%.

## Practice-window result (local grade)

Score **1.0374 BTC**, final **1.0562 BTC**, worst drawdown **1.78%**,
5 trades (4 buys, 1 sell), 0 rejected. Holding flat scores 1.0000 BTC.
On the mirror-image falling market the same configuration scores
**0.9744 BTC** with a 1.35% drawdown (4 trades: 2 buys, 2 sells).

## Limits and failure modes

- The bot only trades trend; in a flat, range-bound final window it will
  trade little and score near 1.0 BTC.
- In a fast crash the exits fire one candle late (fills are at the next
  open), so a gap down larger than the stops is taken in full on the
  position's 30% share.
- The internal ledger is an estimate: if it drifts from the engine's
  exact holdings, a buy can be rejected for insufficient cash or a sell
  can ask for more than held (the engine then sells the whole position,
  which is the intended outcome anyway).
