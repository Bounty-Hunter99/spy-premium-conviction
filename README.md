# SPY Premium Conviction

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/Bounty-Hunter99/spy-premium-conviction/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/Bounty-Hunter99/spy-premium-conviction/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Bounty: https://make.fun/bounty/predicted-options-all-week-01

Live options bot for the make.fun race `predicted-options-all-week-01`
(fee $0, pot $100, 25 paid, deadline 2027-01-04 21:30 UTC), trading a
fresh predicted.gg agent bound through `PREDICTED.json`.

## Strategy

One position at a time, always the same trade:

- Buy an at-the-money SPY call expiring 5-12 days out (target ~8 days).
- Size by premium: build toward 95% of equity in premium, in slices of
  at most 24.5% of equity per order. Volume-capped first fills are
  topped up on later cycles until premium held reaches 90% of equity.
- Exit everything at +14% premium (take profit) or -7% premium (stop).
- No ratchet, no day lock, no day stop, no halt: after any exit the bot
  opens a fresh ATM call on the next cycle (auto reopen).
- Flatten 30 minutes before the deadline so the final split is cash.
- Long premium only; the worst case per position is the premium paid.

## Layout

- `main.ts` — sandbox entrypoint; publishes `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind receipt tying the predicted.gg agent to the entry.
- `node/bot.mjs` — the live bot (Node 22+, standard library only).
- `node/bind.mjs` — bind-by-receipt helper from the race kit.

## Run

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<commit8> BOT_STATE=state.json BOT_LOG=bot.log node bot.mjs
```

Every order is tagged `mf1.<commit8>.<n>` with the counter persisted
before sending, so restarts never reuse an order id. Keys come from the
environment only and are never committed.

## License

MIT, see `LICENSE`.
