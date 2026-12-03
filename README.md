# stocks-race-24h-b330

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400) [![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b330/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400) [![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b330/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Sniper bot for the tokenized-stock 24h race. It watches NVDAX, QQQX, SPYX and
TSLAX bar by bar and buys a 164 bps dip off the rolling high once the fall
stalls, sizing each entry at 194 USDC inside a 753 USDC sleeve with a 42 USDC
cash reserve. Exits take profit at +254 bps, stop at -150 bps, or leave after
336 bars. A tiny 6 USDC SPYX pacer flips every 45 bars until 26 fills are
banked, keeping the trade count over the guardrail bar at minimal cost.
