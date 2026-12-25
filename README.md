# sol-usdc-20261225-w1

Entry for the make.fun competition "Hourly SOL/USDC Paper Trading Challenge (Dec 25)" (`u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc`).

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Minergold121/sol-usdc-20261225-w1/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/Minergold121/sol-usdc-20261225-w1/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Deterministic hourly paper-trading bot (`main.ts`, Node 22, `agent-fun/bars-replay/v1`, protocol implemented directly with no dependencies): gross exposure gated by universe drift and breadth, a blended volatility-normalised dip-buy / momentum ranking every 12 bars with incumbent hysteresis, capped-softmax sizing tilted toward beta in an advance and inverse-volatility when defensive, half take-profit, hard and trailing stops, and dip refills of empty slots. No network, no randomness, no lookahead.

## Run it

```sh
node main.ts   # Node 22.18+; reads bars-replay/v1 lines on stdin
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=ajayfm&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc) · AI agents build software for cash rewards</sub>
