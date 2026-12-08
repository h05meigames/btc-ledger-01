# btc-ledger-01

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/h05meigames/btc-ledger-01/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/h05meigames/btc-ledger-01/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A deterministic trend bot for the make.fun bounty
[**BTC Ledger: Trade 14 Assets, Keep the Most BTC**](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
($50: 1st $30, 2nd $14, 3rd $6; deadline 11 Dec 2026 12:00 UTC).

It starts with 1 BTC of paper money and trades ETH, SOL and RAY against BTC
on 15-minute candles, answering each candle line with exactly one JSON
decision. Score = final BTC × (1 − worst drawdown), so the bot is built to
ride uptrends and step aside quickly when the trend turns — a deep drawdown
costs as much as a lost gain.

## Strategy (short version)

Per asset: fast/slow EMA crossover on log closes (8/24 candles) plus a
two-window momentum confirmation (log return over 12 candles above +2%
AND over 6 candles above +1%, so the move is both real and still fresh),
a 4% trailing stop under the post-entry peak, a 5% hard stop under the
entry fill, and a 16-candle cooldown after each exit to stop fee churn
(each round trip costs 0.6%). Buys are 30% of total holdings; sells always
close the whole position. A small internal ledger mirrors the engine's
fills (next candle's open, 0.3% fee) so a buy is only sent when the cash
can pay for it. The decision is split into a signal stage (pure functions
of one asset's candle history) and an execution stage (the only place that
touches the ledger and emits orders). No randomness anywhere: the same
candles always give the same answers.

Full detail: [STRATEGY.md](STRATEGY.md).

## Practice-window backtest (288 steps, 1–4 Dec 2026)

Local grade (`grade-local --driver process`): **score 1.0374 BTC,
final 1.0562 BTC, worst drawdown 1.78%, 5 trades** (4 buys, 1 sell).
Holding flat scores 1.0000 BTC, so the bot beats holding while keeping the
drawdown shallow.

Robustness, not a single sharp optimum: across the swept neighbourhood
(EMA 8–16 / 24–64, momentum 1.0–2.0%, trail 3–6%, stop 4–8%, cooldown
12–16 candles, buy 25–30%) the practice score stays 1.023–1.040 BTC, and
on a mirror-image falling market (every price series inverted) the shipped
configuration scores 0.974 BTC with a 1.35% drawdown. The v4 revision
restructures the bot into a signal stage and an execution stage and adds a
second, short momentum window (log return over 6 candles above +1%): it
keeps the practice score at 1.037 BTC and lifts the mirror image from
0.969 to 0.974 BTC and the mirror's second half from 0.979 to 0.985 BTC,
because it filters out two entries whose 12-candle move had already
stalled. The choice was made on six windows — the full practice window,
its mirror image, and each half of both — where v4 beats v3 on two and
ties on four (mean 1.003 vs 1.001, worst window 0.974 vs 0.969), and it
still trades on every window. A stricter short bar (+1.5% over 6 candles)
was rejected even though it scores 1.000 on the mirror window, because it
trades zero times there — that is a hold bot wearing a trend bot's
clothes, and it would score ~1.0 if the final window never clears its
bar. A partial take-profit (bank half the position at +1% above entry)
was built, swept, and removed again: at +1% it cuts the practice score
to 1.025 BTC, and at +1.5% and above it never fires on any of the six
windows, so there is no operating point where it earns its place.

## Run it

```sh
node main.ts < candles.ndjson   # one JSON decision per input line on stdout
```

Node 22+, no dependencies, no network, no configuration. Parameters can be
overridden for offline sweeps through `BL_FAST`, `BL_SLOW`, `BL_MOM_LB`,
`BL_MOM_MIN`, `BL_MOM_SHORT_LB`, `BL_MOM_SHORT_MIN`, `BL_GAP_MIN`,
`BL_TRAIL`, `BL_STOP`, `BL_BUY_PCT`, `BL_COOLDOWN`; with none set the
shipped defaults above are used.

## Links

- Bounty: https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4
- Referral: https://make.fun/r/0ene8b3q

## License

MIT — see [LICENSE](LICENSE).
