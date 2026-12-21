# Hourly SOL/USDC Paper Trading Bot

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/yappp4/sol-usdc-hourly-20261221/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/yappp4/sol-usdc-hourly-20261221/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic paper-trading bot for make.fun's Hourly SOL/USDC Paper
Trading Challenge, speaking the `agent-fun/bars-replay/v1` line protocol:
a `hello` message, then one `batch` per hourly bar, answered with the
`orders` decided on that bar (filled at the next bar's open). Paper money
only; no network, no clock, no randomness.

## Strategy

Every 6 bars the bot scores each symbol in the universe with a
volatility-normalised blend of trend and momentum:

- trend: EMA(6) / EMA(18) − 1 over hourly closes,
- momentum: 18-bar return,
- score = (2.5 × trend + momentum) / max(hourly realised volatility, 0.3%).

It holds the top 4 symbols whose score clears 0.3, weighted in proportion
to score and capped at 25% of equity per symbol (capped excess is
redistributed, so a broad uptrend ends fully invested). When no symbol
qualifies, it sits in cash — the main defence against buy-and-hold in a
falling market. Trading starts at bar 12 so the indicators have history;
only bars already received are used, so there is no lookahead.

## Risk controls

- Hourly exit check between rebalances: a position is sold in full if it
  falls 4% from its post-entry peak (trailing stop) or 3.5% below its
  average cost (hard stop).
- Dust filter: adjustments under 1% of equity are skipped, keeping
  turnover — and the 10 bps fee plus 5 bps slippage per trade — low.
- Buys are sized from cash on hand and the harness weight room; sells are
  decided before buys because a sell's proceeds cannot fund a same-reply
  buy. Slippage tolerance is capped at 120 bps per order.
- Guardrail probe: if a flat market produced fewer than 8 orders by
  bar 42, a 2%-of-equity SOL position is opened (or trimmed) so the entry
  still meets the minimum-trades guardrail at negligible risk.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim.
- `.makefun/owner.json` — the payout wallet claim file.

## Run

The grader runs `node main.ts` and speaks the protocol on stdin/stdout.
Locally, from the unpacked competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository>
```

## License

MIT — see `LICENSE`.
