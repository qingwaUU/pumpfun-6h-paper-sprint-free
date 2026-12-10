[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/qingwaUU/pumpfun-6h-paper-sprint-free/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/qingwaUU/pumpfun-6h-paper-sprint-free/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

# Pump.fun 6h Paper Sprint — Fresh-Launch Tape Reader

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) on make.fun. It trades 10 SOL of paper money on a live 6-hour pump.fun bonding-curve replay, scored by net PnL.

## Strategy

Most new pump.fun coins go nowhere: they sit flat and bleed the round-trip fees. A few spike hard within seconds of launch. This bot only buys launches whose opening tape already shows real, broad demand, buys a small fixed stake, and gets out fast:

**Entry — all must hold at decision time:**
- Coin is at most 90 slots old
- Real SOL reserve of at least 1.5 SOL
- At least 5 distinct non-creator wallets have bought
- Buys are at least 70% of all early volume
- Price is between 1.00x and 1.20x of the create price (up a little, not overheated)
- The creator has not sold
- Stake is 0.05 SOL per coin, capped at 1% of the real reserve (never below the 0.01 SOL round-trip floor)

**Exits — checked every batch, in order:**
- Sell half at +12% over cost, let the rest ride
- Sell everything at +30% over cost
- Sell everything at −5% under cost (hard stop)
- Trailing stop: once the value has been +10% over cost, exit on a 6% pullback from the best value
- Sell everything after holding 10 slots
- Sell everything at once if the creator sells while held

**Safety:** new entries stop if equity falls under 9.2 SOL, and at least 0.3 SOL of cash is always kept in reserve. At most 5 open positions, no shorts, no leverage.

## Determinism

No clock, no randomness, no network, no environment reads. The bot is a pure function of the batches it is fed, so two runs produce byte-identical action logs.

## Files

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`
- `strategy.ts` — the strategy (this bot's own code)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte-for-byte from the competition kit

## License

MIT. See [LICENSE](LICENSE).
