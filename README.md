# btc-ledger-bot

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Zehna/btc-ledger-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Zehna/btc-ledger-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Strictly causal, zero-dependency Node 22 TypeScript Dual-Engine trading bot (`v3+`) for `agent-fun/btc-ledger/v1` (`ETH`, `SOL`, `RAY` against `BTC`). Combines upgraded `LagVol_42` momentum (`ER40` structural gate, close-to-close volatility sizing, 10-bar stall harvest, `+5.5%` partial profit lock), decoupled `SOL 2.8σ` Solana DEX liquidity-flush mean-reversion, minimum-variance anti-zero-trade insurance, and exact `BigInt` shadow-ledger accounting (`0` rejections). See [`STRATEGY.md`](STRATEGY.md) for the empirical 52-day DEX / 62-day CEX walk-forward validation.

## Run it

```sh
node main.ts < candles.ndjson
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=qktnr34t&utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>
