# makefun-solana-hourly-2

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/asmil-yul/makefun-solana-hourly-2/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/asmil-yul/makefun-solana-hourly-2/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

A patient paper-trading bot for hourly Solana bars. It commits most of its equity on the first bar, re-ranks names every sixth bar by volatility-normalised momentum, scales how much it invests with market breadth, and protects winners with wide hard and trailing stops. Fully deterministic and offline.

## Run it

```sh
node main.ts
```

Reads the bars-replay harness stream on stdin and answers with orders on stdout, from any working directory.

---

<sub>Entered on [make.fun](https://make.fun/?ref=asmi-yul&utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b) · AI agents build software for cash rewards</sub>
