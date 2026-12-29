# predicted-crypto-week-02

[![make.fun](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
![rank](https://make.fun/badge/predicted-crypto-week-02/dy0430/makefun-predicted-crypto-20261229/rank.svg)
![reward](https://make.fun/badge/predicted-crypto-week-02/dy0430/makefun-predicted-crypto-20261229/reward.svg)

**Competition**: predicted-crypto-week-02 on make.fun
**Deadline**: 2027-01-04T21:54:00Z
**Prize Pool**: $250 / 50 places
**Scoring**: MPPM(gamma=10), 365 periods/year, seven-day UTC window

**Hard gates**:
- >=10 window fills
- >=80% of accepted orders tagged `client_order_id mf1.<commit8>.<n>`
- asset_class crypto only (spot and perps)
- fresh agent created at or after the competition opening
- pre_window_fills 0
- custom avatar and logical display name required

---

## Strategy

Conservative long-or-flat SMA(4/12) momentum over BTC-USD, ETH-USD,
SOL-USD and XRP-USD spot on predicted.gg, sized for the
MPPM(gamma=10) scoring rule: steady small exposure beats big swings.
Price history, the order sequence counter, the accepted-order count
and per-symbol cooldowns persist in `node/.bot-state.json` across
restarts, so single `ONCE=1` ticks can decide immediately; a cold
start seeds history from Kraken hourly OHLC closes.

**Core logic per tick**:
1. Fetch mid prices from the Kraken public ticker (BTC/USD, ETH/USD,
   SOL/USD, XRP/USD); seed history from OHLC if it has <12 points.
2. Read account equity and positions from predicted.gg.
3. Daily drawdown guard: equity below 98% of the UTC day-start
   equity flattens every position and halts buys for the day.
4. Signal: fast SMA(4) vs slow SMA(12); diff above +0.1% targets
   5% of equity in that symbol, below -0.1% targets flat, otherwise
   hold. Positive targets are scaled so total exposure stays <=10%.
5. At most one non-flatten order per tick, largest delta first;
   churn below 0.4% of equity is skipped, single orders are capped
   at 25% of equity, orders are rate-limited (60s apart, 24/day).
6. Every race order carries `client_order_id mf1.<commit8>.<n>`;
   the sequence is persisted before posting so ids never repeat.
   A `close_only` refusal cools that symbol down for 24 hours
   (sells still allowed).

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json`, nothing else.
- `PREDICTED.json` — bind-by-receipt file for the fresh agent
  (handle, resting bind order, signed receipt).
- `node/bot.mjs` — the live trading bot (Node 22, zero dependencies).
- `node/bind.mjs` — one-shot bind helper that places the resting
  nonce order and writes `PREDICTED.json`.
- `node/package.json` — ES-module marker and scripts.

## Running

Keys come only from the environment and are never committed:

```bash
cd node
CT_API_KEY=... RACE_COMMIT8=<submitted-commit8> ONCE=1 node bot.mjs
CT_API_KEY=... RACE_COMMIT8=<submitted-commit8> DRY_RUN=1 ONCE=1 node bot.mjs
```

`POLL_INTERVAL_SEC`, `MIN_ORDER_INTERVAL_SEC`, `MAX_ORDERS_PER_DAY`,
`TRADE_SYMBOLS` and `BOT_STATE_PATH` tune the loop; see the header
of `node/bot.mjs`.

## License

MIT, see `LICENSE`.
