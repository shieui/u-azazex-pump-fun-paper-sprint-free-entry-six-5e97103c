# Pump.fun Paper Sprint bot

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/shieui/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/shieui/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for the pump.fun replay competition
"Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid". No real funds move.

## Strategy

The bot buys young curves during accumulation, not confirmed momentum (chasing a pump after
fees mostly buys the top). A quality entry needs, over the last few hundred slots:

- a young curve with a real SOL reserve large enough to trade against,
- price still roughly flat to mildly up (not a vertical candle, not extended multiples),
- buy volume dominating sell volume, spread across many distinct buyers,
- no single dominant buyer and no meaningful creator selling.

Position size scales with the signal score, stays under the harness size cap, and shrinks
after losses. Exits are mechanical: a hard stop-loss, a trailing stop once in profit, a
take-profit cap, a maximum hold time, and stale/inactive/flow-reversal exits so the five
position slots keep cycling. A second, minimum-stake filler tier runs only while the pace
toward the 20-coin round-trip guardrail is behind, so guardrail compliance never forces
large trades. Parameters were tuned on the kit's dev window with `grade-local`.

## Layout

- `main.ts` — the bot (Node 22, standard library only, deterministic: no clock, no
  randomness, no network).
- `vendor/makefun-bot.ts` — the competition SDK shim, vendored as the kit instructs.

Run by the grader as `node main.ts`, speaking the `agent-fun/replay/v2` protocol on
stdin/stdout.
