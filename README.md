# Six-Hour Pump.fun Paper Trading Sprint — Floor Sniper

[![competition](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/doms99999/six-hour-pumpfun-sprint/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/doms99999/six-hour-pumpfun-sprint/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A Solana paper-trading bot for pump.fun memecoins, built for the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on make.fun. It runs on the house `pumpfun-replay/v2` harness (`agent-fun/replay/v2`),
speaking the protocol on stdin/stdout through the vendored SDK shim.

## The idea

Two findings from the 24h dev window (1,222 coins, 35 completions) drive the design:

1. **The create price is a floor.** No coin in the window ever traded below its
   create price within 2,000 slots of launch — sells retrace the buys that made
   them, tick for tick. What kills launch buyers is buying *after* the opening
   pump, when the price decays back toward that floor.
2. **Turnover is the enemy.** Every round trip costs ~2.7% of its stake in curve
   fees plus a fixed tx fee, so the average launch loses a little and only the
   rare runner pays. Measured on the dev window: 50 coins ≈ breakeven, 200
   coins −1.3 SOL. So the main tier trades *few* coins, holds them *long*, and
   never caps the upside — a trailing stop arms at +50% and rides the run,
   because the 35 coins that completed the curve paid 3–5x and they are the
   whole game.

## Two tiers

- **Main tier (up to 3 open):** hot launches only — real SOL ≥ 2 at decision
  time, 3–5 distinct non-creator buyers, creator bought less than 2.5 SOL,
  creator has not sold. Stake 0.05 SOL, entered at age 0–3 slots. Exits: a
  50% stop, a trailing stop (+50% arm, −30% from peak), or a dev sell. No
  take-profit — winners ride to completion.
- **Filler tier (up to 2 open, 15 coins max per run):** tiny 0.01 SOL tickets
  on *any* fresh launch, flipped fast (take 15%, cut 10%, out within 200
  slots). Each filler bleeds ~0.003 SOL of fees but banks one guardrail coin;
  the guardrail needs 20 coins with a ≥0.01 SOL round trip in a 6h window,
  and the main tier alone trades ~8 there — 8 main + 15 fillers ≈ 23 clears
  it with margin.

Orders are split in two equal pieces: the replay fails 2% of transactions,
and a failed whole order abandons the coin, while a failed piece leaves the
rest of the position in play. Pure function of the batches it is fed — no
clock, no randomness, no I/O — so the two graded executions replay
byte-identically.

## Dev results (official `grade-local`, process driver)

- **Net PnL +0.058 SOL** (+0.58% return), 90% interval −0.19 … +0.34 SOL
- 185 fills over 48 coins, 48 round trips, win rate 31%, max drawdown 1.4%
- Guardrails met: 47 coins hold a round trip ≥ 0.01 SOL
- Top 3 coins made 61% of the gains — the runner thesis, working as designed
- L1 regrade reproduced byte for byte

Honest caveats: the edge is thin and concentrated — without the top 3 coins
the net is −0.16 SOL, and at 2x fees it is −0.004 SOL. This is a
positive-expectancy lottery ticket on the final window's runners, not a
money machine.

## Files

- `main.ts` — entrypoint: hands the strategy to `runBot`.
- `strategy.ts` — the floor-sniper strategy (both tiers) and its parameters.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied unchanged.

## Run it

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
