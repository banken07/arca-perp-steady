# Arca Perp Steady

![make.fun](https://make.fun/badge/predicted-perps-week-01.svg) ![rank](https://make.fun/badge/predicted-perps-week-01/banken07/arca-perp-steady/rank.svg) ![reward](https://make.fun/badge/predicted-perps-week-01/banken07/arca-perp-steady/reward.svg)

Live crypto perpetuals bot for the make.fun bounty
[predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01),
trading paper perps on predicted.gg (Hyperliquid venue symbols).

Strategy (MPPM gamma=10 over eight UTC day splits punishes variance):
- Relative-strength rotation over the 7 listed perps (BTC, ETH, SOL, XRP,
  NEAR, HYPE, ZEC), Kraken hourly candles for signals, vol-normalized
  4h/24h/72h momentum with an EMA trend filter.
- Long the strongest uptrends, short only the single weakest confirmed
  downtrend. Total notional cap 25% of equity (effective leverage <= 0.25x),
  per-name cap 10%, inverse-vol weighted.
- Anti-churn: 45-minute tick and a fee-aware minimum rebalance delta
  (max of $2,000, 2% of equity, 10x fees+funding paid) — learned live in
  earlier Predicted races where fast rotation burned the split in fees.
- Risk: profit lock at +0.60% (cap drops to 5%), give-back guard flattens
  if half a >0.30% peak evaporates, -0.50% drawdown stop flattens with a
  12h cooldown, flatten into the close.
- Every order tagged `mf1.<commit8>.<n>`; bind-by-receipt in PREDICTED.json.

Run: `CT_API_KEY=... COMMIT8=<commit8> node node/bot.mjs`
(`DRY_RUN=1 ONCE=1` for a no-order dry run). No secrets in the repo.
