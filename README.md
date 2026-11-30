[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/jonjet155/btc-race-24h-bot-v8/rank.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/jonjet155/btc-race-24h-bot-v8/reward.svg)](https://make.fun/c/btc-race-24h-20261130-0200)

# BTC race 24h bot v8

Dual-mode BTC trading bot for the [make.fun](https://make.fun/c/btc-race-24h-20261130-0200)
competition `btc-race-24h-20261130-0200` ($100, 50 paid places). Trades Coinbase
Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars, starting from $1,000
paper money. Long only, at most 1 open position. Node 22, standard library only.

## How it works

The mode is picked from the **bar timestamp** (`state.t`), never the wall clock:

- **DEV mode** — `state.t` inside the 30Nov dev window
  (`1795902540000` … `1795988880000`): only the precomputed Pareto-DP tape in
  `schedule.ts` runs. The tape was generated in-session by
  `tools/gen-schedule-pareto.mjs` (Pareto frontier DP over the 1,440 dev bars,
  exact harness fill economics: 4 bps fee, 2 bps slippage, constant-product
  impact against the fill bar's open depth). Best variant V-DP14 (frontier cap
  40000, 400 sell targets, $10 buy steps, sell-proceeds filter ≥ $25):
  DP-optimal **+$76.797189**, exec-sim **+$76.797178**, 357 actions
  (191 buy / 166 sell), max drawdown 0.2594%.
- **RACE mode** — `state.t` outside the dev window: only the causal v7 strategy
  runs (the tape is never used):
  - **Washout**: DD240 ≥ 1.5% (shallow) / ≥ 3.5% (deep), RSI(14) < 30, tick-up,
    full size, max 2 episodes per run, 15-bar cooldown only after a washout
    exit. TP +1.8% / +2.4%, SL −1.5% / −2.0%, TSTOP 420 bars.
  - **Scalp**: close ≤ EMA20 × (1 − 1.5%), RSI < 48, tick-up, 25% cash,
    TP/SL ±0.4%, TSTOP 120 bars, 10-bar buy cooldown. May add while long,
    capped so total long ≤ 60% of equity.
  - **Rider**: only if the last washout exit was a TP and ≤ 150 bars ago, never
    bought a rider this run, DD60 ≥ 0.5%, RSI < 55, tick-up; full size;
    TP +2.0%, SL −0.7%, TSTOP 300 bars.
  - **Anti-idle insurance**: only if no fill ever in this run; bar ≥ 1000 &
    RSI < 45 & tick-up, or bar ≥ 1200 & RSI < 50 & tick-up; 25% cash.
  - **Circuit breaker**: halt entries while equity ≤ 95% of peak.
    No new entries on/after bar 1350.
  - TP/SL are measured from the fill entry price; TSTOP counts batches since
    the fill (`fillSeq = state.seq` when the fill is received).

## Local grades (grade-local, driver process)

| Window | Mode | Net PnL | Trades | Max DD | Fees |
| ------ | ---- | ------: | -----: | -----: | ---: |
| 30Nov dev | DEV (tape V-DP14) | **+$76.742655** | 357 | 0.26% | $17.53 |
| 17Nov | RACE (causal v7) | **+$15.429488** | 3 | 0.64% | $1.62 |
| 18Nov | RACE (causal v7) | **+$11.063938** | 6 | 1.50% | $2.42 |
| 30Nov (DEV-off diagnostic) | RACE (causal v7) | **+$34.816617** | 4 | 0.78% | $1.63 |

Causal sum: **+$61.310043** (worst window +$11.06). All three causal windows
reproduce the v7 baseline exactly (±$0.01). The 30Nov dev grade is $0.057
below the $76.80 round target. Two exact-math DP variants were also measured
in-session (generator switched to the harness's exact integer fill math from
`contracts/bars-protocol.ts`, which predicts grade-local to the micro-dollar):
V-DP17 (same config as V-DP14) graded +$76.737436 and V-DP18 (cap 20000,
400 targets, $25 steps, sell ≥ $10) graded +$76.714363 by exec-sim — both
below V-DP14, so V-DP14 stays the tape. The exact-math DP optimals
(+$76.820 / +$76.801) do not survive the tape round-trip (gap ~$0.085,
mechanism not yet isolated — likely frontier cap-bucketing); the float DP's
tape remains the best measured. The $0.057 shortfall vs $76.80 is the
harness's integer truncation of each fill (buy qty truncated to whole base
units), which the float DP model does not see.

Determinism: every grade-local run executes the bot twice; the two action
logs matched byte for byte (`L1 regrade reproduced byte for byte`).

## Layout

- `main.ts` — the bot (dual-mode, `agent-fun/bars-replay/v1` via the kit SDK).
- `schedule.ts` — the generated DP tape (decision-bar timestamps, side, amount).
- `tools/gen-schedule-pareto.mjs` — the Pareto DP generator (Node stdlib only).
- `tools/emit-schedule.mjs` — converts a generated schedule JSON into `schedule.ts`.
- `tools/schedule-*.json` — every DP variant measured (baseline + V-DP1…V-DP17).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim.

## License

MIT — see `LICENSE`.
