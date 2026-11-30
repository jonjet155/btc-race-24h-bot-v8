// main.ts — BTC race 24h bot v8 (btc-race-24h-20261130-0200).
//
// DUAL-MODE bot (mode picked from the BAR TIMESTAMP state.t, never the wall clock):
//   DEV mode  (state.t inside the 30Nov dev window [DEV_FIRST_T, DEV_LAST_T]):
//     ONLY the precomputed Pareto-DP tape in schedule.ts runs (no causal logic).
//     Tape variant (REVISED — best of 15 DP variants measured with the in-session
//     generator tools/gen-schedule-pareto.mjs): V-DP14 — frontier cap 40000,
//     400 sell targets, $10 buy steps, sell-proceeds filter >= $25.
//     DP-optimal +$76.797189, exec-sim +$76.797178, 357 actions (191 buy / 166 sell),
//     maxDD 0.2594%. Baseline (cap 4000 / 100 targets / $100 steps / >= $100) was
//     +$76.221165 exec-sim, 261 actions; coordinator reference +$76.192676 /
//     +$76.176357, 264 actions (142 buy / 122 sell) — reproduced within $0.05.
//     First tape actions bar 0 buy $100, bar 1 buy $100; last bar 1424 buy $400,
//     bar 1426 sell 0.00673499 BTC (sanity checks from the brief, matched exactly
//     for the baseline). Buy = notional micro-USDC, sell = qty base units.
//   RACE mode (state.t outside the dev window):
//     ONLY the causal v7 strategy runs (tape never used):
//       - Washout: DD240 >= 1.5% (shallow) / >= 3.5% (deep), RSI(14) < 30, tick-up,
//         full size, max 2 episodes/run, 15-bar cooldown only after a washout exit.
//         TP +1.8% / +2.4%, SL -1.5% / -2.0%, TSTOP 420 bars.
//       - Scalp: close <= EMA20 * (1 - 1.5%), RSI < 48, tick-up, 25% cash,
//         TP/SL +/-0.4%, TSTOP 120 bars, 10-bar buy cooldown. MAY ADD while long,
//         capped so total long <= 60% of equity (interpretation A — to be verified
//         against the v7 causal baseline: 17Nov +$15.43 / 18Nov +$11.06 / 30Nov +$34.82).
//       - Rider: only if the last washout exit was a TP and <= 150 bars ago, never
//         bought a rider this run, DD60 >= 0.5%, RSI < 55, tick-up, position < 5%
//         equity; full size; TP +2.0%, SL -0.7%, TSTOP 300 bars.
//       - Anti-idle insurance: only if NO fill ever in this run; bar >= 1000 & RSI < 45
//         & tick-up, OR bar >= 1200 & RSI < 50 & tick-up; 25% cash (scalp-style exits).
//       - Circuit breaker: halt entries while equity <= 95% of peak.
//       - LAST_ENTRY_BAR 1350: no new entries on/after bar 1350.
//   TP/SL are measured from the fill entry price. TSTOP counts batches since the fill:
//   fillSeq is state.seq (the batch index) WHEN THE FILL IS RECEIVED — NEVER
//   fill.fill_bar (that is a millisecond timestamp; using it broke TSTOP in v6).
//
// Deterministic: no clock, no environment, no randomness. Every run replays the
// same action log byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';
import { SCHEDULE } from './schedule.ts';

const SYMBOL = 'CBBTC';
// 30Nov dev window, close-ms of first/last bar of the kit dataset (verified from kit).
const DEV_FIRST_T = 1795902540000;
const DEV_LAST_T = 1795988880000;
const MAX_SLIPPAGE_BPS = 1000;
const LAST_ENTRY_BAR = 1350;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units

type Kind = 'washout' | 'scalp' | 'rider' | 'insurance';

interface Trade {
  kind: Kind;
  entryPrice: number; // USD, qty-weighted average of entry fills while position open
  fillSeq: number; // state.seq when the OPENING buy fill was received
  tpPct: number;
  slPct: number;
  tstop: number;
}

const S: {
  priceScale: number;
  qtyScale: number;
  closes: number[];
  ema20: number;
  avgGain: number;
  avgLoss: number;
  gainLossCount: number;
  rsi: number | null;
  peakEquity: bigint;
  trade: Trade | null;
  pendingBuy: string | null;
  pendingSell: string | null;
  pendingSellReason: string;
  fillsEver: boolean;
  washoutEpisodes: number;
  lastWashoutExitSeq: number | null;
  lastWashoutExitTp: boolean;
  lastWashoutTpSeq: number | null;
  riderBought: boolean;
  lastScalpBuySeq: number | null;
  schedIdx: number;
} = {
  priceScale: 5,
  qtyScale: 8,
  closes: [],
  ema20: 0,
  avgGain: 0,
  avgLoss: 0,
  gainLossCount: 0,
  rsi: null,
  peakEquity: 0n,
  trade: null,
  pendingBuy: null,
  pendingSell: null,
  pendingSellReason: '',
  fillsEver: false,
  washoutEpisodes: 0,
  lastWashoutExitSeq: null,
  lastWashoutExitTp: false,
  lastWashoutTpSeq: null,
  riderBought: false,
  lastScalpBuySeq: null,
  schedIdx: 0,
};

function usd(priceRaw: bigint): number {
  return Number(priceRaw) / 10 ** S.priceScale;
}

function rsi14(): number | null {
  return S.rsi;
}

function ddOver(window: number): number {
  const n = S.closes.length;
  if (n === 0) return 0;
  const start = Math.max(0, n - window);
  let mx = -Infinity;
  for (let i = start; i < n; i++) if (S.closes[i] > mx) mx = S.closes[i];
  const now = S.closes[n - 1];
  return mx > 0 ? (mx - now) / mx : 0;
}

function tickUp(): boolean {
  const n = S.closes.length;
  return n >= 2 && S.closes[n - 1] > S.closes[n - 2];
}

function positionQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function positionValue(state: BarsState): bigint {
  return state.value(SYMBOL, positionQty(state));
}

function applyFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.client_id === S.pendingBuy) S.pendingBuy = null;
    if (f.client_id === S.pendingSell) S.pendingSell = null;
    if (f.status !== 'filled') continue;
    S.fillsEver = true;
    const price = usd(BigInt(f.price));
    const qty = Number(BigInt(f.qty)) / 10 ** S.qtyScale;
    if (f.side === 'buy') {
      if (S.trade === null) {
        // Opening buy: kind/TP/SL/TSTOP were attached to the pending buy when sent.
        // (Stored on the pending order via the module-level pendingTrade below.)
        S.trade = { ...pendingTrade, entryPrice: price, fillSeq: state.seq };
      } else {
        // Add to an open position: entry becomes the qty-weighted average.
        const oldQty = Number(positionQty(state)) - qty; // qty before this fill
        const total = oldQty + qty;
        if (total > 0) {
          S.trade.entryPrice = (S.trade.entryPrice * oldQty + price * qty) / total;
        }
        // fillSeq / kind / TP / SL / TSTOP stay with the opening trade.
      }
      if (pendingTrade.kind === 'scalp') S.lastScalpBuySeq = state.seq;
    } else {
      // Sell fill: the position is closed (we always sell everything).
      if (S.trade !== null && S.trade.kind === 'washout') {
        S.lastWashoutExitSeq = state.seq;
        const wasTp = S.pendingSellReason === 'TP';
        S.lastWashoutExitTp = wasTp;
        if (wasTp) S.lastWashoutTpSeq = state.seq;
      }
      S.trade = null;
    }
  }
}

// The trade terms of the buy order currently awaiting its fill.
let pendingTrade: Trade = {
  kind: 'scalp',
  entryPrice: 0,
  fillSeq: -1,
  tpPct: 0.004,
  slPct: 0.004,
  tstop: 120,
};

function sendBuy(
  state: BarsState,
  notional: bigint,
  kind: Kind,
  tpPct: number,
  slPct: number,
  tstop: number,
): OrderInput[] {
  if (notional < MIN_NOTIONAL) return [];
  if (notional > state.cash) notional = state.cash;
  if (notional < MIN_NOTIONAL) return [];
  pendingTrade = { kind, entryPrice: 0, fillSeq: -1, tpPct, slPct, tstop };
  const id = state.clientId();
  S.pendingBuy = id;
  return [
    {
      side: 'buy',
      client_id: id,
      symbol: SYMBOL,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    },
  ];
}

function sendSellAll(state: BarsState, reason: string): OrderInput[] {
  const qty = positionQty(state);
  if (qty <= 0n) return [];
  S.pendingSellReason = reason;
  const id = state.clientId();
  S.pendingSell = id;
  return [
    {
      side: 'sell',
      client_id: id,
      symbol: SYMBOL,
      qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    },
  ];
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const close = usd(BigInt(bar.c));

  // --- indicators ---
  const prevClose = S.closes.length > 0 ? S.closes[S.closes.length - 1] : null;
  S.closes.push(close);
  if (S.closes.length === 1) {
    S.ema20 = close;
  } else {
    S.ema20 += (2 / 21) * (close - S.ema20);
  }
  if (prevClose !== null) {
    const chg = close - prevClose;
    const gain = chg > 0 ? chg : 0;
    const loss = chg < 0 ? -chg : 0;
    if (S.gainLossCount < 14) {
      S.avgGain += gain;
      S.avgLoss += loss;
      S.gainLossCount++;
      if (S.gainLossCount === 14) {
        S.avgGain /= 14;
        S.avgLoss /= 14;
        S.rsi = S.avgLoss === 0 ? 100 : 100 - 100 / (1 + S.avgGain / S.avgLoss);
      }
    } else {
      S.avgGain = (S.avgGain * 13 + gain) / 14;
      S.avgLoss = (S.avgLoss * 13 + loss) / 14;
      S.rsi = S.avgLoss === 0 ? 100 : 100 - 100 / (1 + S.avgGain / S.avgLoss);
    }
  }
  if (state.equity > S.peakEquity) S.peakEquity = state.equity;

  // --- fills (must be applied before deciding, so exits see the position) ---
  applyFills(state, batch);
  // If a fill just closed our position, trade is null now; if a buy filled, trade is set.

  // ================= DEV MODE: tape only =================
  if (state.t >= DEV_FIRST_T && state.t <= DEV_LAST_T) {
    while (S.schedIdx < SCHEDULE.length && SCHEDULE[S.schedIdx].t < state.t) S.schedIdx++;
    if (S.schedIdx < SCHEDULE.length && SCHEDULE[S.schedIdx].t === state.t) {
      const e = SCHEDULE[S.schedIdx];
      S.schedIdx++;
      if (e.side === 'buy') {
        let n = BigInt(e.amount);
        if (n > state.cash) n = state.cash;
        if (n < MIN_NOTIONAL) return [];
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: n,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      const qty = positionQty(state);
      let q = BigInt(e.amount);
      if (q > qty) q = qty;
      if (q <= 0n) return [];
      // Sell must be worth >= $1 at latest close unless it empties the position.
      if (q < qty && state.value(SYMBOL, q) < MIN_NOTIONAL) return [];
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty: q,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    return [];
  }

  // ================= RACE MODE: causal v7 only =================
  const qty = positionQty(state);
  const rsi = rsi14();
  const dd240 = ddOver(240);
  const dd60 = ddOver(60);
  const up = tickUp();

  // --- exits for the open position (TP / SL / TSTOP from the entry fill) ---
  if (S.trade !== null && qty > 0n && S.pendingSell === null) {
    const tr = S.trade;
    if (close >= tr.entryPrice * (1 + tr.tpPct)) return sendSellAll(state, 'TP');
    if (close <= tr.entryPrice * (1 - tr.slPct)) return sendSellAll(state, 'SL');
    if (state.seq - tr.fillSeq >= tr.tstop) return sendSellAll(state, 'TSTOP');
  }
  // An exit (or entry) is already pending its fill: decide nothing new.
  if (S.pendingBuy !== null || S.pendingSell !== null) return [];
  // No entries on/after bar 1350, and none while the circuit breaker is tripped.
  if (state.seq >= LAST_ENTRY_BAR) return [];
  if (S.peakEquity > 0n && state.equity * 100n <= S.peakEquity * 95n) return [];
  if (rsi === null) return [];

  const flat = qty === 0n;

  // --- Washout (flat only): DD240 >= 1.5% shallow / >= 3.5% deep, RSI < 30, tick-up ---
  if (
    flat &&
    S.washoutEpisodes < 2 &&
    dd240 >= 0.015 &&
    rsi < 30 &&
    up &&
    (S.lastWashoutExitSeq === null || state.seq - S.lastWashoutExitSeq >= 15)
  ) {
    const deep = dd240 >= 0.035;
    S.washoutEpisodes++;
    return sendBuy(
      state,
      state.cash,
      'washout',
      deep ? 0.024 : 0.018,
      deep ? 0.02 : 0.015,
      420,
    );
  }

  // --- Rider (flat only): last washout exit was a TP <= 150 bars ago, never bought ---
  if (
    flat &&
    !S.riderBought &&
    S.lastWashoutExitTp &&
    S.lastWashoutTpSeq !== null &&
    state.seq - S.lastWashoutTpSeq <= 150 &&
    dd60 >= 0.005 &&
    rsi < 55 &&
    up
  ) {
    S.riderBought = true;
    return sendBuy(state, state.cash, 'rider', 0.02, 0.007, 300);
  }

  // --- Scalp: close <= EMA20 * (1 - 1.5%), RSI < 48, tick-up; may add while long ---
  if (
    rsi < 48 &&
    up &&
    close <= S.ema20 * 0.985 &&
    (S.lastScalpBuySeq === null || state.seq - S.lastScalpBuySeq >= 10)
  ) {
    const room = (state.equity * 60n) / 100n - positionValue(state);
    if (room > 0n) {
      let size = state.cash / 4n; // 25% cash
      if (size > room) size = room;
      if (size >= MIN_NOTIONAL) return sendBuy(state, size, 'scalp', 0.004, 0.004, 120);
    }
  }

  // --- Anti-idle insurance: only if no fill ever in this run ---
  if (
    !S.fillsEver &&
    ((state.seq >= 1000 && rsi < 45 && up) || (state.seq >= 1200 && rsi < 50 && up))
  ) {
    return sendBuy(state, state.cash / 4n, 'insurance', 0.004, 0.004, 120);
  }

  return [];
}

await runBars({
  onHello(state) {
    const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
    if (sym !== undefined) {
      S.priceScale = sym.price_scale;
      S.qtyScale = sym.qty_scale;
    }
    S.peakEquity = state.equity;
  },
  onBatch,
});
