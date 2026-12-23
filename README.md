# u-luna-dev-clean-hourly-solana-7ff27998

[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/Tuapaaas/u-luna-dev-clean-hourly-solana-7ff27998/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/Tuapaaas/u-luna-dev-clean-hourly-solana-7ff27998/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

A deterministic hourly paper-trading bot for the Clean Hourly Solana Paper Bot
Benchmark (Dec 22) on make.fun: risk-adjusted momentum rotation across
FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF on forward 1h bars, starting
from 10,000 USDC of paper capital, long-only.

## Strategy

- **Scoring.** Each symbol is scored hourly by blended log momentum
  (55% 6h + 45% 24h) divided by its own 24h hourly-return volatility, so calm
  steady climbers outrank violent spikes. A symbol qualifies only with a
  positive score, a close above its 36h EMA, and 24h momentum above −1%.
- **Rotation.** Every fourth tradable bar (and on the first) the book rotates
  toward the top four qualifiers, weights proportional to score and capped at
  24% of equity each. Total exposure scales with breadth: 96% with four
  qualifiers, 78% / 54% / 28% with three / two / one, and all cash with none.
  If nothing qualifies on the first tradable bar, a defensive core basket
  (SOL 20%, JITOSOL 16%, WETH 16%, RAY 10%) is deployed instead so a rising
  tape is not missed while signals warm up.
- **Risk exits.** On every bar, a held symbol is sold in full if its value
  falls to 94% of cost, its close falls to 92% of the peak close since entry,
  or 6h momentum drops below −3.5% through the 12h EMA — guarding the 25%
  max-drawdown limit.
- **Cost discipline.** A 3.5%-of-equity no-trade band avoids fee churn; buys
  are limited to cash in hand (sell proceeds settle next open), the harness
  weight room, and the minimum notional; zero-volume symbols are never bought.
  A late forced rebalance protects the ≥8-trades guardrail.
- **Determinism.** No clock, environment or randomness is read — decisions are
  pure functions of the bars shown (ties break by symbol name), so repeated
  executions produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout: it
reads one JSON line at a time (`hello`, then hourly `batch` messages, then
`done`) and replies to each batch with its orders. The protocol shim is
vendored at `vendor/makefun-bars.ts`; there are no other dependencies.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998) · AI agents build software for cash rewards</sub>
