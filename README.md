# BTC Scalp Race Bot — v5 (H60)

![competition](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![reward](https://make.fun/badge/btc-race-4h-20261129-1500/ayangg88/btc-race-4h-20261129-1500-v5/reward.svg)

A scalp bot for the BTC 4-hour race on 1-minute cbBTC bars. Three sleeves,
all decisions from closes only, one bar of fill latency, long only:

- **DIP1 (EMA6 dip-scalp)** — buys $100 lots into dips below EMA6 (threshold
  8 bps + 5 bps per open lot, max 8 lots), exits at +35 bps take-profit,
  −60 bps stop, or a **60-bar max hold** (the H60 difference).
- **DIP2 (EMA12 dip-scalp)** — same shape off EMA12: 5 bps threshold,
  +20 bps take-profit, −60 bps stop, 90-bar hold, max 6 lots.
- **STEP (regime-blended core)** — a core position sized from EMA spreads
  (`sl` EMA24/EMA96, `fa` EMA12/EMA48), rebalanced toward its target weight
  in $100 steps.

Lots are tracked FIFO per sleeve from fills, with entry price taken from the
decide-bar close; every order carries a unique client id. Deterministic:
no clock, no randomness, no network.

Referral code: `ye9vf8mj`
