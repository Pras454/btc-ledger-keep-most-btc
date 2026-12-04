# Strategy

The score is the final BTC times one minus the worst drawdown, so this bot trades rarely,
small, and only with the trend in BTC terms.

- **Universe and prices.** ETH, SOL and RAY, each candle quoted in BTC. The bot reads the
  close of every 15-minute candle and keeps the last 64 closes per asset.
- **Indicators.** A fast exponential moving average over 8 candles, a slow one over 32
  candles, and 16-candle (4-hour) momentum, all on BTC-quoted closes.
- **Entry.** After a 32-candle warmup, buy 20% of total holdings when the fast EMA is more
  than 0.3% above the slow EMA and 16-candle momentum is above +0.6%. At most one position
  per asset and at most three positions, so at most about 60% of holdings is ever at risk.
- **Exit.** Sell the whole position when the fast EMA falls below the slow EMA, or when the
  close drops 2.5% below the fill price. After a sell, the asset waits 4 candles before it
  can be bought again, which keeps fee churn down around a flat EMA cross.
- **Drawdown guard.** The bot mirrors its own ledger (fills at the next candle's open, 0.3%
  fee, positions marked at the latest close). If marked equity falls 2.5% below its peak,
  every position is sold and entries pause for 32 candles.
- **Eligibility fallback.** An entry with no filled trade takes no prize, so if nothing has
  filled by step 200 the bot takes one 20% buy on the first asset with a positive EMA gap
  and positive momentum, then manages it with the same exit rules.
- **Determinism.** No randomness, no clock and no network: the same candles always produce
  the same decisions. A line that cannot be read is answered with a hold, keeping the bot in
  lockstep with the replay.

On the practice window the bot finished with 1.029 BTC at a 1.32% worst drawdown (score
1.015), against 0.621 for the kit's one-candle momentum baseline.
