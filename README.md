# stocks-race-20261202

[![competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/musemosmouses/stocks-race-20261202/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/musemosmouses/stocks-race-20261202/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

A trading bot for the make.fun stocks race (`stocks-race-24h-20261202-0400`):
it trades four tokenized US stocks and ETFs (NVDAX, QQQX, SPYX, TSLAX) on
1-minute on-chain bars against USDC, starting with $1,000 of paper money,
long only, no leverage. The whole edge is in buying deep, settled dips
and banking the recovery — never chasing a trend in a choppy window.

## How it works

The bot speaks `agent-fun/bars-replay/v1`: the hello opens the session,
then each batch carries the 1-minute bar that just closed, and the bot
answers with its orders for the next bar. Orders decided on one bar fill
at the next bar's open, one minute later, so no order reacts inside a
minute — every decision is made from closed bars only.

The strategy is a laddered deep-dip ride, run on two assets:

- **NVDAX (the money setup).** Buy a dip of 200 bps under the 240-bar
  high — but only once the close has settled (not still falling) — in 4
  equal tranches of 12.5% of equity while the dip persists. Sell the
  recovery in 4 tranches once the close is back within 80 bps of the
  rolling high. Cut everything 100 bps under the average cost.
- **QQQX (the trade-count carrier).** The same shape, smaller: dip 70 bps,
  revert 20 bps, 3 tranches of 8.33% (25% total). It barely breaks even
  on its own, but it carries the trade count over the 20-trade race
  guardrail on days NVDAX only makes ~4 round trips.
- **Risk brakes.** A round trip that loses more than $2 parks its asset
  for 360 bars (6 hours). Half the equity stays reserved for an NVDAX
  entry while NVDAX is flat, so QQQX can never starve the money setup.
- **SPYX and TSLAX are not traded.** Every setup tried on them lost money
  after costs on the dev window — the quiet assets are traps at full size.

A round trip costs about 15 bps in fees and slippage plus price impact,
so the 200 bp dip / 80 bp reversion targets leave a wide margin over
costs. All money math is integer (bigint); the rolling highs are the
only floating-point values.

## Backtest (published dev window, 1,440 bars per asset)

Graded locally with the kit's own grader (`grade-local --driver
process`), three times — the action log is byte-identical across runs,
so the bot is deterministic:

| window | net PnL | trades | max drawdown |
| --- | --- | --- | --- |
| dev (24 h) | +$13.47 | 37 | 0.38% |
| reversed prices | −$8.58 | 22 | 1.23% |
| +2% drift | +$6.60 | 21 | 0.17% |
| −2% drift | +$4.40 | 21 | 0.54% |
| +4% drift | +$2.81 | 11 | 0.09% |
| −4% drift | −$12.97 | 25 | 1.55% |
| volatility ×1.5 | −$1.70 | 28 | 1.18% |
| first half / second half | +$11.78 / −$0.39 | 22 / 7 | 0.30% / 0.19% |

At double fees the dev PnL is still +$8.41. The drawdown stays far
under the 25% guardrail on every window. The honest limit: unlike a
2-trade bot that can sit out a bad day entirely, a bot built to clear
the 20-trade guardrail cannot sit out a −4% grind day — its first
dip-buy of such a day loses up to ~$7 before the 360-bar halt parks it.
The gate applied here is therefore bounded downside (worst synthetic
loss ≈ dev profit, drawdown ≤2%) rather than zero loss, plus a flat
parameter neighbourhood: NVDAX dip 190–210 × revert 60–80 all clear
+$10 on dev. The race pays the fifty highest net PnLs whatever their
sign, so a bounded down-day loss still ranks; a zero-trade day would
fail the guardrail outright, which is the worse risk.

The house baselines all bleed on this choppy window: buy-and-hold
+$1.96, momentum −$36.40, ema-cross −$64.77, rsi-bollinger −$31.87,
adx-momentum −$54.51. Trend-chasing is the losing pattern here; the
deep-dip ladder is what survives it.

## Run it

Node 22, standard library only. The bot's only dependency is the kit's
shim, vendored byte-identical at `vendor/makefun-bars.ts`:

```sh
node main.ts
```

It reads the hello, then one JSON line per batch on stdin, and writes
exactly one reply per batch on stdout. Deterministic: no clock, no
environment, no randomness — the same bars always produce the same
orders.
