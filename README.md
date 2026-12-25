# Ignition Ladder Trail Guard — Clean Pump.fun 6H

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/hioraeriska/cleanpump0221-v7r/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/hioraeriska/cleanpump0221-v7r/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Deterministic paper-trading bot for the Clean Pump.fun 6H benchmark
(`u-luna-dev-clean-pump-fun-6h-paper-trading-02211280`) on
[make.fun](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280).

Strategy: tiny probes on newborn curves with heavy one-sided inflow and on
second-wave momentum curves, ladder adds just under the 1%-of-real-reserve
order cap while value/cost and trailing flow stay healthy, and exits by
harvest, hard stop, latched trailing stop, time stop, or flow reversal. A
small pacer keeps the distinct-coin round-trip guardrail on schedule.

`main.ts` speaks the `agent-fun/replay/v2` protocol via the vendored SDK in
`vendor/makefun-bot.ts`. No network, no clock, no randomness.
