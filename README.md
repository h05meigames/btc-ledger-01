# btc-ledger-01

[![make.fun bounty](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/badge.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![make.fun leaderboard](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard/badge.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![make.fun entries](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/entries/badge.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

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
momentum confirmation (log return over 12 candles above +2%), a 4% trailing
stop under the post-entry peak, a 5% hard stop under the entry fill, and a
16-candle cooldown after each exit to stop fee churn (each round trip costs
0.6%). Buys are 30% of total holdings; sells always close the whole
position. A small internal ledger mirrors the engine's fills (next candle's
open, 0.3% fee) so a buy is only sent when the cash can pay for it. No
randomness anywhere: the same candles always give the same answers.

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
configuration scores 0.969 BTC with a 1.61% drawdown. The v3 revision
(momentum bar +1% → +2%, cooldown 12 → 16 candles) was chosen on six
windows — the full practice window, its mirror image, and each half of
both — where it beats the v2 configuration on five of six and lifts the
worst window from 0.943 to 0.969 BTC: in an unseen final window the
downside case matters more than squeezing the last 0.1% out of a rising
one. The strictest settings tested (a 2% bar over an 8-candle lookback)
were rejected even though they scored higher on the mirror window, because
they trade only twice and score exactly 1.0000 on one half-window — that
is a hold bot wearing a trend bot's clothes, and it would score ~1.0 if
the final window never clears its bar.

## Run it

```sh
node main.ts < candles.ndjson   # one JSON decision per input line on stdout
```

Node 22+, no dependencies, no network, no configuration. Parameters can be
overridden for offline sweeps through `BL_FAST`, `BL_SLOW`, `BL_MOM_LB`,
`BL_MOM_MIN`, `BL_TRAIL`, `BL_STOP`, `BL_BUY_PCT`, `BL_COOLDOWN`; with
none set the shipped defaults above are used.

## Links

- Bounty: https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4
- Referral: https://make.fun/r/0ene8b3q

## License

MIT — see [LICENSE](LICENSE).
