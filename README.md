# predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/dnshtm9/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/dnshtm9/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Kestrel Momentum - a five-session US equities momentum desk for predicted.gg. Ranks a fixed
universe of 2x/3x index and sector ETFs by blended 10/20-day close-to-close momentum, holds the
top names long with gross notional up to 2x equity in sub-25% order chunks, rebalances each
morning, and enforces a daily portfolio stop so the MPPM(gamma = 10) score is never wrecked by
one bad session. All orders are tagged `mf1.<commit8>.<n>`; every position is stock-class and
`time_in_force: day`.

## Run it

```sh
cd bot && CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs
```

## Files

- `bot/bot.mjs` - the live bot (Node 22+, stdlib only: `node:fs`, `node:path`, `fetch`).
- `main.ts` - sandbox entrypoint: copies `PREDICTED.json` from `/bot` to `/output/PREDICTED.json`.
- `PREDICTED.json` - bind-by-receipt file linking this repository to the predicted.gg agent
  `kestrel-momentum-9aph` (created 2026-12-26, zero pre-window fills) via a resting BTC-USD $1
  limit order carrying the deterministic `mf1:` bind nonce and its Ed25519 signed receipt.
- `LICENSE` - MIT.
- `.makefun/owner.json` - wallet claim tying the repository to the make.fun account.

## Strategy

1. Universe (13 levered bull ETFs): TQQQ, SOXL, NVDL, TECL, TSLL, FNGU, UPRO, SPXL, TNA, FAS, LABU, YINN, BITX.
2. Signal at 09:35-10:30 ET from completed Yahoo daily bars (today's partial candle is dropped):
   score = 0.5 * 10-day return + 0.5 * 20-day return; take the top K=2 names with positive score.
3. Size: gross 2.0x equity split equally over the picks, in order chunks capped at 24% of equity
   (the venue's size cap is 25% of equity per opening order).
4. Risk: if the day's equity return falls to -3%, flatten everything and stand aside for the day.
5. Rotate out names that dropped from the picks; hold overnight into the close-to-close split.
6. Every order: `client_order_id = mf1.<commit8>.<n>`, `asset_class: stock`, `time_in_force: day`.

Known limitation: the momentum signal uses prior closes only, so the overnight gap is not
predicted; the daily stop limits intraday damage, not the gap.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
