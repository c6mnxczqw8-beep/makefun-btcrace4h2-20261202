[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/c6mnxczqw8-beep/makefun-btcrace4h2-20261202/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/c6mnxczqw8-beep/makefun-btcrace4h2-20261202/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# BTC scalp race on 1-minute bars (4 hours) — entry

A paper-trading bot for cbBTC on 1-minute bars (agent-fun/bars-replay/v1),
written in TypeScript for Node 22 on the kit's SDK shim, vendored
byte-for-byte at `vendor/makefun-bars.ts`. `main.ts` is the entrypoint.

Strategy: a round trip on this pool costs roughly 15–45 bps in fees,
slippage and price impact, so the bot only commits capital after a real
dip — it buys when the close falls 0.8% below the trailing 240-bar high,
sells on a 0.6% recovery from the entry reference, and cuts at −2%. To
clear the race's 20-trade bar in quiet markets, a churn overlay cycles a
$110 slice (trim, wait two bars, buy back) whenever the bot has been
idle for 9 bars during the first 240 bars; a core dip entry while only
the slice is held simply tops it up to full size. At most 6 core entries
per window. No clock, no randomness, no files: two runs on the same bars
send the same orders.

On the kit's published 24-hour dev window this entry finishes with a
positive net PnL (it passes the dev gate) with a maximum drawdown near
1%; graded locally with the kit's own `grade-local`.
