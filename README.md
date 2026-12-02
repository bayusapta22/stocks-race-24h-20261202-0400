# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/bayusapta22/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/bayusapta22/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A deterministic, long-only ladder bot that trades the four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars with $1,000 of paper money. It enters 25% of equity per asset on the first tradable bar, scales out on a 10-rung ladder (+0.4% per rung above entry), protects every position with a 2% hard stop and a 2% trailing stop, and takes one pullback rebuy per asset after a hard-stop exit (close above its 24-bar average, dipping 1% below the exit price or recovering 0.5% above the lowest close since the exit). Standard library only, no clock, no randomness, no network — two runs on the same bars produce identical orders.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout: the harness sends `hello`, then one `batch` per minute, and the bot answers each batch with one reply carrying its `orders`. To grade it locally on the kit's frozen dev window:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
