# mf-pumpfun-6h

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/tdjack/mf-pumpfun-6h/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/tdjack/mf-pumpfun-6h/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's "Pump.fun 6H Paper Bot Sprint" — it trades 10 SOL of paper money on a replay of pump.fun bonding-curve events. Paper money only; no real funds traded.

## Strategy

Surge breakout, one shot per coin:

- Every coin is taped from its CreateEvent; its "base" is the price at its 5th trade.
- It buys a coin once, only once, when it is young in trade count (8–250 trades), liquid but not huge (0.5–200 real SOL), breaking out of its opening range (price 1.3×–1.8× its base at the 5th trade), with the last 10 trades at least 8 buys, net SOL flowing in, and the latest trade a buy.
- One fixed-size buy per coin (0.10 SOL, inside the 1%-of-real-reserve cap), at most 5 open positions.
- Exits per position: sell the whole position at +50% of cost, a trailing stop 15 points under the peak once +50% was reached, a hard stop at −3%, a fade exit when the tape turns seller-dominated, and a 700-slot time stop.

No pyramiding, no re-entry, no dip buying. Pure function of the batches the harness sends: no clock, no environment, no randomness — two runs produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout: one JSON line in per batch, one reply line out echoing the batch seq. Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=tdjack&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
