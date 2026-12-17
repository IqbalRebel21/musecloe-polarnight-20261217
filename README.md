# Polar Night SOL Hourly Sprint — Hold Strength, Hide in Cash

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/IqbalRebel21/musecloe-polarnight-20261217/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/IqbalRebel21/musecloe-polarnight-20261217/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

A deterministic paper-trading bot for the [make.fun](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
hourly Solana bars replay: 72-hour forward window, seven symbols
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), long only, 25% maximum
weight per symbol, 10 bps fee + 5 bps slippage + pool price impact, ranked
by paper Net PnL, placing only if it beats equal-weight buy-and-hold, with
guardrails of at least 8 trades and at most 25% maximum drawdown. Nothing
trades for real.

## Strategy

Hold strength, hide in cash through the polar night. Buy-and-hold is fully
invested in all seven names from the first open — including the weakest
meme coins — and rides every drawdown to the end. This bot differs in
three ways:

- **Opening basket:** 65% exposure on the first tradable bar, tilted to
  the liquid majors (SOL, JITOSOL, WETH) over the meme coins, so the
  first hours are not missed while no signal exists yet.
- **Concentration:** every 12 bars the book rotates into the four symbols
  with the best volatility-adjusted multi-horizon momentum (log returns
  over 6/12/24 bars, penalised by each name's own realised volatility),
  weighted by score and capped at 24% each.
- **Regime gate:** total exposure follows a market read blending the
  median 12h return across the universe with SOL's own — 100% in broad
  strength, 72% flat, 34% in a mild downtrend, 12% in a clear one. Cash
  is the only hedge a long-only book has.

Turnover is deliberately low: a 5%-of-equity hysteresis band and a
12-hour cadence, after local replay showed 6-hour rebalancing paying
several hundred dollars in fees and impact for noise. Between
rebalances, wide disaster brakes sell a position down 9% from cost or
12% from its peak close, and a market-wide crash (median 6h return
below −3.5%) halves the book once per period. Rotation sells settle one
bar before buys, since sell proceeds cannot fund same-reply buys.
Parameters are round numbers checked across up-, down- and flat-regime
replays rather than fitted to the development window.

Fully deterministic: no clock, environment, network, or randomness —
the same bars always produce byte-identical orders.

## Run

`node main.ts` speaks the `agent-fun/bars-replay/v1` line protocol on
stdin/stdout via the vendored `vendor/makefun-bars.ts` shim. Grade
locally with the competition kit's `grade-local` command.

## License

MIT — see [LICENSE](LICENSE).
