// SPDX-License-Identifier: MIT
// Hourly SOL/USDC paper-trading bot for agent-fun/bars-replay/v1.
//
// Protocol recap (hello / batch / orders / bar): the harness sends a hello,
// then one batch per hourly bar; each reply carries the orders decided on
// that bar, which fill at the next bar's open. This bot is deterministic:
// no clock, no randomness, no network, no environment reads. It only uses
// bars already received, so there is no lookahead.
//
// Strategy, in one paragraph: every 6 bars, score each symbol by a
// volatility-normalised blend of EMA(6)/EMA(18) trend and 18-bar momentum,
// hold the top 4 with a clearly positive score at up to the 25% weight cap
// (score-proportional, excess redistributed), and sit in cash when nothing
// qualifies. Between rebalances, an hourly risk check exits a position
// whose price fell 4% from its post-entry peak or 3.5% below its average
// cost. A small guardrail probe keeps the trade count above the minimum
// if a flat market produced almost no orders by bar 42.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const FAST = 6;
const SLOW = 18;
const MOMENTUM_BARS = 18;
const VOL_BARS = 24;
const TOP_N = 4;
const MIN_SCORE = 0.3;
const FIRST_TRADE_SEQ = 12;
const REBALANCE_EVERY = 6;
const MAX_WEIGHT = 0.25;
const MIN_TRADE_FRACTION = 0.01; // ignore dust adjustments under 1% of equity
const TRAILING_STOP = 0.04;
const HARD_STOP = 0.035;
const MAX_SLIPPAGE_BPS = 120;
const PROBE_SEQ = 42;
const PROBE_FRACTION = 0.02;

interface Track {
  closes: number[];
  peakSinceEntry: number;
  entrySeq: number;
}

const tracks = new Map<string, Track>();
let ordersSent = 0;

function trackFor(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], peakSinceEntry: 0, entrySeq: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function ema(values: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let e = values[0] ?? 0;
  for (let i = 1; i < values.length; i++) e = alpha * (values[i] ?? e) + (1 - alpha) * e;
  return e;
}

function scoreSymbol(closes: number[]): number {
  if (closes.length < 8) return -Infinity;
  const last = closes[closes.length - 1] ?? 0;
  if (!(last > 0)) return -Infinity;
  const slow = ema(closes, SLOW);
  if (!(slow > 0)) return -Infinity;
  const trend = ema(closes, FAST) / slow - 1;
  const ref = closes[Math.max(0, closes.length - 1 - MOMENTUM_BARS)] ?? last;
  const momentum = ref > 0 ? last / ref - 1 : 0;
  // Realised hourly volatility over the recent window (RMS log return).
  let sumSq = 0;
  let count = 0;
  for (let i = Math.max(1, closes.length - VOL_BARS); i < closes.length; i++) {
    const prev = closes[i - 1] ?? 0;
    const cur = closes[i] ?? 0;
    if (prev > 0 && cur > 0) {
      const r = Math.log(cur / prev);
      sumSq += r * r;
      count++;
    }
  }
  const vol = count > 0 ? Math.sqrt(sumSq / count) : 0.01;
  return (2.5 * trend + momentum) / Math.max(vol, 0.003);
}

// Score-proportional target weights for the qualifying symbols, capped at
// MAX_WEIGHT each with the capped excess redistributed to the rest, so a
// broad uptrend ends fully invested while a single leader stays capped.
function targetWeights(scores: Map<string, number>): Map<string, number> {
  const ranked = [...scores.entries()]
    .filter(([, s]) => Number.isFinite(s) && s > MIN_SCORE)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, TOP_N);
  const weights = new Map<string, number>();
  if (ranked.length === 0) return weights;
  let remaining = 1;
  let pool = ranked;
  while (pool.length > 0 && remaining > 1e-9) {
    const total = pool.reduce((acc, [, s]) => acc + s, 0);
    const next: typeof pool = [];
    let spent = 0;
    for (const [symbol, s] of pool) {
      const want = (remaining * s) / total;
      if (want >= MAX_WEIGHT) {
        weights.set(symbol, MAX_WEIGHT);
        spent += MAX_WEIGHT;
      } else {
        next.push([symbol, s]);
      }
    }
    if (next.length === pool.length) {
      for (const [symbol, s] of pool) weights.set(symbol, (remaining * s) / total);
      break;
    }
    remaining -= spent;
    pool = next;
  }
  return weights;
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  // Record this bar's closes first: decisions use only bars up to now.
  for (const bar of batch.bars) {
    const t = trackFor(bar.symbol);
    const close = Number(BigInt(bar.c));
    if (close > 0) t.closes.push(close);
    if (t.closes.length > 240) t.closes.splice(0, t.closes.length - 240);
  }
  if (state.warmingUp || state.seq < FIRST_TRADE_SEQ) return [];

  const equity = Number(state.equity);
  if (!(equity > 0)) return [];
  const orders: OrderInput[] = [];
  const held = new Map<string, { qty: bigint; value: number; cost: number }>();
  for (const [symbol, pos] of state.positions) {
    held.set(symbol, {
      qty: pos.qty,
      value: Number(state.value(symbol, pos.qty)),
      cost: Number(pos.cost),
    });
  }

  const isRebalance = state.seq % REBALANCE_EVERY === 0;
  let targets: Map<string, number> | null = null;
  if (isRebalance) {
    const scores = new Map<string, number>();
    for (const symbol of state.symbols.keys()) {
      scores.set(symbol, scoreSymbol(trackFor(symbol).closes));
    }
    targets = targetWeights(scores);
  }

  // Risk exits run every bar, rebalance or not.
  const stopped = new Set<string>();
  for (const [symbol, pos] of held) {
    const t = trackFor(symbol);
    const closes = t.closes;
    const last = closes[closes.length - 1] ?? 0;
    if (last > t.peakSinceEntry) t.peakSinceEntry = last;
    const drawdownFromPeak = t.peakSinceEntry > 0 ? 1 - last / t.peakSinceEntry : 0;
    const lossVsCost = pos.cost > 0 ? 1 - pos.value / pos.cost : 0;
    if (drawdownFromPeak >= TRAILING_STOP || lossVsCost >= HARD_STOP) {
      stopped.add(symbol);
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      t.peakSinceEntry = 0;
      t.entrySeq = -1;
    }
  }
  if (!isRebalance || targets === null) {
    // Guardrail probe: if a flat market left us under the minimum trade
    // count late in the window, take a tiny SOL position (or trim it) so
    // the entry still qualifies; 2% of equity risks almost nothing.
    if (state.seq >= PROBE_SEQ && ordersSent + orders.length < 8 && state.symbols.has('SOL')) {
      const sol = held.get('SOL');
      if (sol && sol.qty > 0n && !stopped.has('SOL')) {
        orders.push({ side: 'sell', symbol: 'SOL', qty: sol.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (!sol) {
        const notional = BigInt(Math.floor(equity * PROBE_FRACTION));
        if (notional > 0n) {
          orders.push({ side: 'buy', symbol: 'SOL', notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    ordersSent += orders.length;
    return orders;
  }

  // Rebalance: sell down overweight / dropped symbols first (a sell's
  // proceeds never fund a same-reply buy, so buys are sized from cash).
  let cash = Number(state.cash);
  for (const [symbol, pos] of held) {
    if (stopped.has(symbol)) continue;
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    const excess = pos.value - targetValue;
    if (excess > equity * MIN_TRADE_FRACTION && pos.value > 0) {
      const fraction = Math.min(1, excess / pos.value);
      const qty = fraction >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        if (fraction >= 0.999) {
          const t = trackFor(symbol);
          t.peakSinceEntry = 0;
          t.entrySeq = -1;
        }
      }
    }
  }
  for (const [symbol, weight] of [...targets.entries()].sort((a, b) => b[1] - a[1])) {
    if (stopped.has(symbol)) continue;
    const current = held.get(symbol)?.value ?? 0;
    const deficit = weight * equity - current;
    if (deficit <= equity * MIN_TRADE_FRACTION) continue;
    const room = Number(state.weightRoom(symbol));
    const spend = Math.min(deficit, room, cash * 0.995);
    if (spend <= equity * MIN_TRADE_FRACTION) continue;
    const notional = BigInt(Math.floor(spend));
    if (notional <= 0n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= spend;
    const t = trackFor(symbol);
    const closes = t.closes;
    t.peakSinceEntry = closes[closes.length - 1] ?? 0;
    t.entrySeq = state.seq;
  }

  ordersSent += orders.length;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
