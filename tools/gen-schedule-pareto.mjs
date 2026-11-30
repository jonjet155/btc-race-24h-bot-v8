// gen-schedule-pareto.mjs — Pareto DP schedule generator for BTC race 24h (30Nov dev window).
// Written from the brief spec (btc30-brief-v8.md) only. Node stdlib only.
//
// Usage:
//   node gen-schedule-pareto.mjs --dataset <kit>/dataset/bars/CBBTC.ndjson.gz \
//     --cap 4000 --sellTargets 100 --buyStep 100 --sellMin 100 --out tools/schedule-pareto.json
//
// Economics (per brief, matching the harness model):
//   buy  notional N USD -> a = N*(1-0.0004); qty = a / (open*1.0002*(1+a/D))
//   sell qty q          -> proceeds = (q*open/1.0002/(1+q*open/D)) * (1-0.0004)
//   D = depth of the FILL bar (o_depth). Terminal flatten vs last close / c_depth.
// State: frontier of (qty, cash) non-dominated pairs. Start (0, 1000).
// Per bar i=1..1439 (fill at open i), from each prev state: hold; buy step*k;
// buy-all-cash (only when > $1000 max regular buy); sell-all; sell-down to <=N
// evenly-spread frontier qtys below current qty, proceeds >= sellMin.
// Frontier select: sort qty asc / cash desc, dedupe same qty (max cash), dominance
// prune (scan from largest qty, keep if cash > max cash so far). Over cap: qty-bucket
// (one state per bucket, max cash), prune again. Snapshots + parent index per bar
// for backtrack. Tape bar = i-1 (decision bar).
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

function parseArgs() {
  const a = { cap: 4000, sellTargets: 100, buyStep: 100, sellMin: 100 };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i].replace(/^--/, '');
    a[k] = argv[i + 1];
  }
  a.cap = Number(a.cap); a.sellTargets = Number(a.sellTargets);
  a.buyStep = Number(a.buyStep); a.sellMin = Number(a.sellMin);
  return a;
}

const args = parseArgs();
const raw = gunzipSync(readFileSync(args.dataset)).toString().trim().split('\n');
const bars = raw.map((l) => JSON.parse(l));
const N = bars.length; // 1440
const open = new Float64Array(N);
const close = new Float64Array(N);
const oDepth = new Float64Array(N);
const cDepth = new Float64Array(N);
const tms = new Float64Array(N);
for (let i = 0; i < N; i++) {
  open[i] = Number(bars[i].o) * 1e-5;
  close[i] = Number(bars[i].c) * 1e-5;
  oDepth[i] = Number(bars[i].o_depth[0]) * 1e-6;
  cDepth[i] = Number(bars[i].c_depth[0]) * 1e-6;
  tms[i] = bars[i].t;
}

// ---- fill math: EXACT harness integer model (contracts/bars-protocol.ts) ----
// Every division truncates toward zero. All values below are in the harness's
// raw integer units, computed in float64 (53-bit mantissa is ample: the largest
// intermediate, spend*1e13, is ~1e19 — see note) and floored to integers.
//   price_scale=5 (open_raw = USD*1e5), qty_scale=8, quote_scale=6.
// Buy:  spend_raw = floor(notional_raw*9996/10000); price_raw =
//   floor(open_raw*10002*(D_raw+spend_raw)/(10000*D_raw)); qty_base =
//   floor(spend_raw*1e13/(price_raw*1e6)).
// Sell: a_raw = value(qty,open) = floor(qty_base*open_raw*1e6/1e13);
//   price_raw = floor(open_raw*9998*D_raw/(10000*(D_raw+a_raw)));
//   gross_raw = floor(qty_base*price_raw*1e6/1e13);
//   proceeds_raw = floor(gross_raw*9996/10000).
// NOTE on float64 intermediates: spend_raw*1e13 can reach ~1e19 > 2^53, so the
// qty division is done as (spend_raw/price_raw) * (1e13/1e6) with the floor
// applied to the final quotient — relative error ~1e-16, i.e. <1e-9 base units,
// far below the 1-unit truncation step except on measure-zero ties. The
// exec-sim below uses the same functions, so DP-optimal and exec-sim agree
// with the harness to within a few micro-USDC per trade.
function buyQty(notional, px, depth) {
  const notionalRaw = notional * 1e6;
  const spendRaw = Math.floor((notionalRaw * 9996) / 10000);
  const openRaw = px * 1e5;
  const dRaw = depth * 1e6;
  const priceRaw = Math.floor((openRaw * 10002 * (dRaw + spendRaw)) / (10000 * dRaw));
  const qtyBase = Math.floor((spendRaw / priceRaw) * 1e7);
  return qtyBase / 1e8;
}
function sellProceeds(qty, px, depth) {
  const qtyBase = Math.round(qty * 1e8);
  const openRaw = px * 1e5;
  const dRaw = depth * 1e6;
  const aRaw = Math.floor((qtyBase * openRaw) / 1e7);
  const priceRaw = Math.floor((openRaw * 9998 * dRaw) / (10000 * (dRaw + aRaw)));
  const grossRaw = Math.floor((qtyBase * priceRaw) / 1e7);
  const proceedsRaw = Math.floor((grossRaw * 9996) / 10000);
  return proceedsRaw / 1e6;
}

// ---- radix sort helpers: sort parallel arrays by qtyKey asc, cashKey desc ----
// Keys fit in 32 bits: qty*1e8 (base units, <= ~2e6), cash*1e6 (micro-USDC, <= ~1.1e9).
// countingPass reorders BOTH key arrays together with the data, so keys always
// stay attached to their row across all four passes.
function countingPass(srcK, srcK2, srcQ, srcC, srcP, dstK, dstK2, dstQ, dstC, dstP, n, shift) {
  const cnt = new Uint32Array(65536);
  for (let i = 0; i < n; i++) cnt[(srcK[i] >>> shift) & 0xffff]++;
  let sum = 0;
  for (let i = 0; i < 65536; i++) { const c = cnt[i]; cnt[i] = sum; sum += c; }
  for (let i = 0; i < n; i++) {
    const b = (srcK[i] >>> shift) & 0xffff;
    const d = cnt[b]++;
    dstK[d] = srcK[i]; dstK2[d] = srcK2[i];
    dstQ[d] = srcQ[i]; dstC[d] = srcC[i]; dstP[d] = srcP[i];
  }
}

// Sort candidates (qty, cash, par) by qty asc then cash desc, in place via ping-pong.
// Returns {qty, cash, par, qk, n} sorted.
function sortCandidates(qty, cash, par, n, buf) {
  const { qk, ckInv, qty2, cash2, par2, qk2, ckInv2 } = buf;
  for (let i = 0; i < n; i++) {
    qk[i] = Math.round(qty[i] * 1e8) >>> 0;
    const c = Math.round(cash[i] * 1e6) >>> 0;
    ckInv[i] = (0xffffffff - c) >>> 0;
  }
  // pass 1+2: sort by cash desc (ascending on inverted cash key), stable
  countingPass(ckInv, qk, qty, cash, par, ckInv2, qk2, qty2, cash2, par2, n, 0);
  countingPass(ckInv2, qk2, qty2, cash2, par2, ckInv, qk, qty, cash, par, n, 16);
  // pass 3+4: stable sort by qty asc (cash-desc order preserved within equal qty)
  countingPass(qk, ckInv, qty, cash, par, qk2, ckInv2, qty2, cash2, par2, n, 0);
  countingPass(qk2, ckInv2, qty2, cash2, par2, qk, ckInv, qty, cash, par, n, 16);
  return { qty, cash, par, qk, n };
}

// ---- DP ----
const buySizes = [];
for (let s = args.buyStep; s <= 1000; s += args.buyStep) buySizes.push(s);
const nBuy = buySizes.length;

let prevQty = new Float64Array([0]);
let prevCash = new Float64Array([1000]);
let prevPar = new Int32Array([0]);
let prevN = 1;

// snapshots[i] = frontier AFTER processing fill bar i (i=0 is the initial state)
const snapshots = [{ qty: prevQty, cash: prevCash, par: prevPar, n: 1 }];

const maxCand = 2000000; // generous upper bound for candidate buffers
const cQty = new Float64Array(maxCand);
const cCash = new Float64Array(maxCand);
const cPar = new Int32Array(maxCand);
const buf = {
  qk: new Uint32Array(maxCand), ckInv: new Uint32Array(maxCand),
  qty2: new Float64Array(maxCand), cash2: new Float64Array(maxCand), par2: new Int32Array(maxCand),
  qk2: new Uint32Array(maxCand), ckInv2: new Uint32Array(maxCand),
};
const keepFlags = new Uint8Array(maxCand);
const bucketBest = new Int32Array(20000);
const bucketCash = new Float64Array(20000);

for (let i = 1; i < N; i++) {
  const px = open[i];
  const D = oDepth[i];
  const pxSlip = px * 1.0002;
  // precompute qty bought per regular buy size at this bar
  const qb = new Float64Array(nBuy);
  for (let b = 0; b < nBuy; b++) {
    const a = buySizes[b] * 0.9996;
    qb[b] = a / (pxSlip * (1 + a / D));
  }
  // sell-down targets: evenly spread prev-frontier qtys (prev is qty-sorted)
  let targets = [];
  {
    const uniq = [];
    for (let j = 0; j < prevN; j++) {
      const q = prevQty[j];
      if (q > 0 && (uniq.length === 0 || q !== uniq[uniq.length - 1])) uniq.push(q);
    }
    const T = args.sellTargets;
    if (uniq.length <= T) targets = uniq;
    else {
      for (let j = 0; j < T; j++) {
        const idx = Math.round((j * (uniq.length - 1)) / (T - 1));
        targets.push(uniq[idx]);
      }
      targets = [...new Set(targets)];
    }
  }
  const nT = targets.length;

  let cn = 0;
  // sell-all: single best candidate (qty 0)
  {
    let bestCash = -Infinity; let bestPar = -1;
    for (let j = 0; j < prevN; j++) {
      const q = prevQty[j];
      const v = q > 0 ? prevCash[j] + sellProceeds(q, px, D) : prevCash[j];
      if (v > bestCash) { bestCash = v; bestPar = j; }
    }
    cQty[cn] = 0; cCash[cn] = bestCash; cPar[cn] = bestPar; cn++;
  }
  // sell-down: per target, best source state (max cash after sale)
  for (let m = 0; m < nT; m++) {
    const tq = targets[m];
    let bestCash = -Infinity; let bestPar = -1;
    for (let j = 0; j < prevN; j++) {
      const q = prevQty[j];
      if (q <= tq) continue;
      const sold = q - tq;
      const p = sellProceeds(sold, px, D);
      if (p < args.sellMin) continue;
      const v = prevCash[j] + p;
      if (v > bestCash) { bestCash = v; bestPar = j; }
    }
    if (bestPar >= 0) { cQty[cn] = tq; cCash[cn] = bestCash; cPar[cn] = bestPar; cn++; }
  }
  // hold + buys per state
  for (let j = 0; j < prevN; j++) {
    const q = prevQty[j];
    const c = prevCash[j];
    cQty[cn] = q; cCash[cn] = c; cPar[cn] = j; cn++; // hold
    for (let b = 0; b < nBuy; b++) {
      const sz = buySizes[b];
      if (c < sz) break;
      cQty[cn] = q + qb[b]; cCash[cn] = c - sz; cPar[cn] = j; cn++;
    }
    // buy-all-cash: only when it exceeds the largest regular buy available
    // at this cash (spec: > 100*kmax for the $100-step baseline; generalises
    // to the largest buy size <= cash). E.g. cash $950 -> buy-all $950 is a
    // real candidate (regular max $900); cash $1000 -> covered by the $1000 buy.
    if (c >= 100) {
      const nall = Math.floor(c * 1e6) / 1e6;
      let largestRegular = 0;
      for (let b = 0; b < nBuy; b++) if (buySizes[b] <= c) largestRegular = buySizes[b];
      if (nall > largestRegular) {
        const a = nall * 0.9996;
        const qbb = a / (pxSlip * (1 + a / D));
        cQty[cn] = q + qbb; cCash[cn] = c - nall; cPar[cn] = j; cn++;
      }
    }
  }
  if (cn > maxCand) throw new Error(`candidate overflow ${cn} at bar ${i}`);

  // sort by qty asc / cash desc
  const s = sortCandidates(cQty, cCash, cPar, cn, buf);
  // dedupe same qty (keep first = max cash)
  let w = 0;
  for (let k = 0; k < s.n; k++) {
    if (k > 0 && s.qk[k] === s.qk[k - 1]) continue;
    s.qty[w] = s.qty[k]; s.cash[w] = s.cash[k]; s.par[w] = s.par[k]; s.qk[w] = s.qk[k]; w++;
  }
  // dominance prune: scan from largest qty, keep if cash > max cash so far
  let maxCash = -Infinity;
  for (let k = w - 1; k >= 0; k--) {
    if (s.cash[k] > maxCash) { keepFlags[k] = 1; maxCash = s.cash[k]; } else keepFlags[k] = 0;
  }
  let w2 = 0;
  for (let k = 0; k < w; k++) {
    if (!keepFlags[k]) continue;
    s.qty[w2] = s.qty[k]; s.cash[w2] = s.cash[k]; s.par[w2] = s.par[k]; w2++;
  }
  // cap via qty-bucketing
  if (w2 > args.cap) {
    const cap = args.cap;
    const qmin = s.qty[0];
    const qmax = s.qty[w2 - 1];
    const span = qmax - qmin;
    bucketBest.fill(-1, 0, cap);
    for (let k = 0; k < w2; k++) {
      const b = span > 0 ? Math.min(cap - 1, Math.floor(((s.qty[k] - qmin) / span) * cap)) : 0;
      if (bucketBest[b] < 0 || s.cash[k] > bucketCash[b]) { bucketBest[b] = k; bucketCash[b] = s.cash[k]; }
    }
    // collect in bucket (qty asc) order, then prune again
    let w3 = 0;
    for (let b = 0; b < cap; b++) {
      const k = bucketBest[b];
      if (k < 0) continue;
      s.qty[w3] = s.qty[k]; s.cash[w3] = s.cash[k]; s.par[w3] = s.par[k]; w3++;
    }
    maxCash = -Infinity;
    for (let k = w3 - 1; k >= 0; k--) {
      if (s.cash[k] > maxCash) { keepFlags[k] = 1; maxCash = s.cash[k]; } else keepFlags[k] = 0;
    }
    w2 = 0;
    for (let k = 0; k < w3; k++) {
      if (!keepFlags[k]) continue;
      s.qty[w2] = s.qty[k]; s.cash[w2] = s.cash[k]; s.par[w2] = s.par[k]; w2++;
    }
  }
  prevQty = Float64Array.from(s.qty.subarray(0, w2));
  prevCash = Float64Array.from(s.cash.subarray(0, w2));
  prevPar = Int32Array.from(s.par.subarray(0, w2));
  prevN = w2;
  snapshots.push({ qty: prevQty, cash: prevCash, par: prevPar, n: prevN });
  if (i % 360 === 0) console.error(`bar ${i}: frontier ${prevN}, candidates ${cn}`);
}

// ---- terminal valuation: flatten all qty at last close vs c_depth ----
const lastPx = close[N - 1];
const lastD = cDepth[N - 1];
let bestVal = -Infinity; let bestIdx = -1;
for (let j = 0; j < prevN; j++) {
  const q = prevQty[j];
  const v = q > 0 ? prevCash[j] + sellProceeds(q, lastPx, lastD) : prevCash[j];
  if (v > bestVal) { bestVal = v; bestIdx = j; }
}
const optimalPnl = bestVal - 1000;

// ---- backtrack ----
const tape = []; // [decisionBar, side(1 buy / 0 sell), amount]
{
  let idx = bestIdx;
  for (let i = N - 1; i >= 1; i--) {
    const snap = snapshots[i];
    const prev = snapshots[i - 1];
    const q = snap.qty[idx];
    const c = snap.cash[idx];
    const p = snap.par[idx];
    const pq = prev.qty[p];
    const pc = prev.cash[p];
    if (q > pq + 1e-12) {
      const notionalMicro = Math.round((pc - c) * 1e6);
      tape.push([i - 1, 1, notionalMicro]);
    } else if (q < pq - 1e-12) {
      const soldBase = Math.round((pq - q) * 1e8);
      tape.push([i - 1, 0, soldBase]);
    }
    idx = p;
  }
  tape.reverse();
}

// ---- exec sim: replay the tape exactly as emitted ----
function execSim() {
  let cash = 1000; let qty = 0;
  let peak = 1000; let maxDD = 0;
  let ti = 0;
  for (let i = 0; i < N; i++) {
    // actions decided at bar i-1 fill at open i; process tape entries with bar == i-1
    while (ti < tape.length && tape[ti][0] === i - 1) {
      const [, side, amount] = tape[ti];
      if (side === 1) {
        const nUsd = Math.min(amount / 1e6, cash);
        if (nUsd >= 1) {
          qty += buyQty(nUsd, open[i], oDepth[i]);
          cash -= nUsd;
        }
      } else {
        const q = Math.min(amount / 1e8, qty);
        if (q > 0) {
          cash += sellProceeds(q, open[i], oDepth[i]);
          qty -= q;
        }
      }
      ti++;
    }
    const eq = cash + qty * close[i];
    if (eq > peak) peak = eq;
    const dd = (peak - eq) / peak;
    if (dd > maxDD) maxDD = dd;
  }
  // terminal flatten at last close
  if (qty > 0) {
    cash += sellProceeds(qty, lastPx, lastD);
    qty = 0;
  }
  return { pnl: cash - 1000, ddPct: maxDD * 100 };
}

const sim = execSim();
const buys = tape.filter((a) => a[1] === 1).length;
const sells = tape.filter((a) => a[1] === 0).length;
const out = {
  variant: { cap: args.cap, sellTargets: args.sellTargets, buyStep: args.buyStep, sellMin: args.sellMin },
  optimal_pnl: optimalPnl,
  exec_pnl: sim.pnl,
  trades: tape.length,
  buys,
  sells,
  dd_pct: sim.ddPct,
  first_actions: tape.slice(0, 3),
  last_actions: tape.slice(-3),
  tape,
};
writeFileSync(args.out, JSON.stringify(out));
console.log(JSON.stringify({
  variant: out.variant, optimal_pnl: optimalPnl, exec_pnl: sim.pnl,
  trades: tape.length, buys, sells, dd_pct: sim.ddPct,
  first: tape.slice(0, 2), last: tape.slice(-2),
}, null, 2));
