[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/ZerobyYU/btc-scalp-race/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/ZerobyYU/btc-scalp-race/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# BTC scalp race bot — scalp-and-hold

A long-only cbBTC bot for the make.fun bounty
[BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000)
($100, 50 paid places).

## The idea

One-minute BTC bars move only ~5 bps on average, while a full-size round
trip costs 26–38 bps (4 bps fee each way, 2 bps slippage each way, ~13 bps
of price impact each way on a $1,000 trade). So a bot that flips in and out
on 1-minute signals loses about its costs on every round trip — the house
EMA-cross baseline loses $74 on the dev window this way, while plain
buy-and-hold makes $25. But the guardrails still demand at least 20 trades
on the race window, each buy at least $100.

This bot splits the job in two:

1. **Core (85% of the cash): buy once, on the first tradable bar, and hold
   to the end.** One full-size round trip captures the window's drift for
   about 13 bps of costs. No stop-loss: every stop we tried (70–200 bps,
   trailing or hard) locked in noise losses and missed the recovery.
2. **Scalps ($120 lots): the guardrail trades.** A $120 round trip costs
   ~15 bps of $120, about $0.18, because price impact is ~1.6 bps at that
   size. The lot is $120 rather than the $100 minimum because a sell must
   be worth at least $100 at the latest close: a $100 lot that slipped
   slightly underwater could not be sold at all. Scalp buys are paced, not
   signalled — an unconditional momentum entry fired about twice as often
   as the pace needs, and each extra round trip loses ~$0.13 net. So the
   bot buys a $120 lot only when it has fallen behind its pace of 24 trades
   per 240 bars (the bar is 20), preferably on a non-negative 3-bar return,
   and exits it when the 3-bar return drops below −6 bps, after 5 bars,
   or at +12 bps profit.

## Files

- `main.ts` — the bot (Node 22, TypeScript with erasable syntax only).
- `vendor/makefun-bars.ts` — a byte-identical copy of the kit's Python-twin
  SDK shim (`sdk/makefun-bars.ts`); it owns the wire protocol.
- `README.md` — this file.
- `LICENSE` — MIT.

## Tuning notes

The strategy was picked by backtesting on the frozen dev window and on
overlapping 4-hour windows cut from it. What did not work, and why:

- **Fast EMA crossovers (5/13, 3/9, 8/21):** −$72 to −$221 on the dev
  window. They capture roughly +10 bps gross per round trip and pay
  ~38 bps in costs. The same fate meets 3–5 bar momentum scalpers at full
  size and Donchian breakouts.
- **Slow trend filters (SMA 60/120/240, EMA 21/50):** −$15 to −$54. They
  whipsaw the core in and out; every full-size flip costs ~$3.40, and the
  filters enter late and exit early on a choppy up-drift.
- **Stop-losses (70–200 bps):** worse than no stop on every variant. A
  4-hour range of 1.3–2.2% routinely pulls back 1% from a peak, so stops
  fire on noise, lock the loss in, and — with no re-entry — miss the
  recovery.
- **More scalp trades than the pace needs:** every $120 round trip loses
  ~$0.18 net (the momentum signal's gross edge is only ~+2 bps), so
  extra trades are pure cost. The bot does the minimum the pace demands.

## Run it locally

```sh
# from the kit directory:
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-dir> --driver process
```

## Results (dev window, 1,440 bars, kit's own grader)

| metric | value |
| ------ | ----- |
| net PnL | **+$12.22** (gate needs > $0) |
| trades | 143 over the dev window (22–25 per 4-hour block; the bar is 20) |
| max drawdown | 3.21% (bar is 25%) |
| rejected orders | 0 |
| determinism | the grader runs the bot twice; both action logs match |

The race window is a different, unseen 4 hours, so the dev number is a
gate check, not a forecast: on a 4-hour window the bot is roughly
0.88 × the window's drift, minus about $2.50 of trading costs.

## Parameters (all in `main.ts`)

| parameter | value | why |
| --------- | ----- | --- |
| core fraction | 85% | leaves $150 cash free for scalp lots |
| scalp size | $120 (or the cash on hand if less) | minimum-size round trips are the cheapest trades; sizing to cash avoids a deadlock once losing round trips have eroded the reserve under $120 |
| scalp enter | 3-bar return > +6 bps | rides the mild 1-min momentum (lag-1 autocorr ≈ +0.11) |
| scalp exit | 3-bar return < −6 bps, or 5 bars held, or +12 bps | |
| pace target | 24 trades / 240 bars | the bar is 20; the extra 4 are buffer |
| max slippage | 500 bps | 1-minute opens rarely move 5% from the prior close |
