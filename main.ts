// Low-Water Lantern
//
// Hourly Solana paper bot built on one observation from prior sprints of
// this template: strength is expensive and washouts are cheap. Buying a
// coin that just rose over six hours repeatedly lost money, while buying
// a coin sitting far below its two-day high, with momentum washed out
// and the last hour no longer collapsing, tended to bounce for a day.
//
// Design, in three parts:
//
// 1. Depth gauge. Each symbol gets a "submersion" reading that blends
//    how far the close sits under its 36h high with weighted 6h/12h/24h
//    declines. A trade needs submersion past a threshold, an RSI(14)
//    that is washed out, and a last hour that is not a freefall — the
//    knife has to have stopped falling before we reach for it. Each
//    buy takes the full 25% weight cap; at most four names at once,
//    deepest submersion first.
//
// 2. Rising-tide exception. If the whole board is climbing (median 24h
//    return clearly positive, most names green) sitting in cash loses
//    to buy-and-hold by default, so a second, stricter rule buys
//    shallow pullbacks inside established uptrends only.
//
// 3. Exits and floors. Positions leave on a time limit, a profit
//    target, a trailing give-back once meaningfully green, or a hard
//    stop; a cooldown stops instant re-entry into the same name. If
//    the tape stays too calm to reach the 8-trade guardrail, the entry
//    bar is lowered in steps late in the window rather than churning
//    early. A deep equity drawdown shrinks new slices.
//
// Long only, no leverage, fully deterministic: no clock, no randomness,
// no network. A 250bp slippage cap keeps fills from being rejected on
// a fast bounce while still refusing a liquidity gap.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- tunables -------------------------------------------------------------
const CFG = {
  slots: 4, // max concurrent positions
  slipBps: 250,
  // submersion entry
  depthBar: 0.05, // blended submersion needed to buy
  belowHigh: -0.05, // close must be at least this far under the 36h high
  dip4: -0.01, // 6h return must be at most this
  freefall1: -0.01, // last hour may not be worse than this
  rsiCap: 32,
  holdBars: 30,
  // rising-tide entry
  tideHoldBars: 18,
  // shared exits
  profitTarget: 0.06,
  trailArm: 0.03,
  trailGiveBack: 0.015,
  hardStop: -0.07,
  cooldown: 6,
};

// --- per-symbol history ---------------------------------------------------
class Series {
  closes: number[] = [];
  highs: number[] = [];
  age = 0; // bars since entry
  bestRatio = 0; // best mark/cost seen while held
  kind: 'depth' | 'tide' | null = null;
  restUntil = -1; // trading-bar index before which re-entry is blocked

  push(close: number, high: number): void {
    this.closes.push(close);
    this.highs.push(high);
    if (this.closes.length > 96) {
      this.closes.shift();
      this.highs.shift();
    }
  }

  change(hours: number): number | null {
    const n = this.closes.length;
    if (n <= hours) return null;
    const base = this.closes[n - 1 - hours]!;
    return base > 0 ? this.closes[n - 1]! / base - 1 : null;
  }

  /** How far the close sits under the trailing high (<= 0). */
  underHigh(hours: number): number {
    const window = this.highs.slice(-hours);
    const peak = Math.max(...window);
    const last = this.closes[this.closes.length - 1]!;
    return peak > 0 ? last / peak - 1 : 0;
  }

  rsi(period = 14): number | null {
    const n = this.closes.length;
    if (n <= period) return null;
    let up = 0;
    let down = 0;
    for (let i = n - period; i < n; i++) {
      const step = this.closes[i]! - this.closes[i - 1]!;
      if (step > 0) up += step;
      else down -= step;
    }
    if (down === 0) return 100;
    return 100 - 100 / (1 + up / down);
  }

  ema(period: number): number | null {
    if (this.closes.length < period) return null;
    const k = 2 / (period + 1);
    let value = this.closes[0]!;
    for (let i = 1; i < this.closes.length; i++) {
      value = this.closes[i]! * k + value * (1 - k);
    }
    return value;
  }

  /** Blended submersion: deeper is larger. */
  submersion(): number | null {
    const r4 = this.change(6);
    if (r4 === null) return null;
    const r10 = this.change(12) ?? r4;
    const r24 = this.change(24) ?? r10;
    const depth = -this.underHigh(36);
    return -(0.4 * r4 + 0.3 * r10 + 0.2 * r24) + 0.45 * depth;
  }
}

const book = new Map<string, Series>();
let equityPeak = 0n;
let ordersPlaced = 0;
let liveBars = 0;

function series(symbol: string): Series {
  let s = book.get(symbol);
  if (!s) {
    s = new Series();
    book.set(symbol, s);
  }
  return s;
}

function middle(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface Candidate {
  symbol: string;
  kind: 'depth' | 'tide';
  rank: number; // higher buys first
  slice: number; // fraction of equity
  filler: boolean; // only to satisfy the trade-count floor
}

await runBars({
  onBatch(state: BarsState, batch): OrderInput[] {
    if (state.equity > equityPeak) equityPeak = state.equity;
    const bruised = equityPeak > 0n && state.equity * 100n < equityPeak * 91n;

    for (const bar of batch.bars) series(bar.symbol).push(Number(bar.c), Number(bar.h));

    const orders: OrderInput[] = [];
    const leaving = new Set<string>();

    // --- exits ---------------------------------------------------------
    for (const [symbol, position] of state.positions) {
      const s = series(symbol);
      s.age += 1;
      const marked = state.value(symbol, position.qty);
      const ratio = position.cost > 0n ? Number(marked) / Number(position.cost) : 1;
      if (ratio > s.bestRatio) s.bestRatio = ratio;
      const timeUp = s.age >= (s.kind === 'tide' ? CFG.tideHoldBars : CFG.holdBars);
      const tideTurned =
        s.kind === 'tide' && s.age >= 3 && (s.change(10) ?? 0) < 0;
      const shouldLeave =
        timeUp ||
        tideTurned ||
        ratio - 1 <= CFG.hardStop ||
        ratio - 1 >= CFG.profitTarget ||
        (ratio > 1 + CFG.trailArm && ratio < s.bestRatio * (1 - CFG.trailGiveBack));
      if (shouldLeave) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: CFG.slipBps });
        leaving.add(symbol);
        s.age = 0;
        s.bestRatio = 0;
        s.kind = null;
        s.restUntil = liveBars + CFG.cooldown;
      }
    }
    for (const { symbol } of state.hello.symbols) {
      if (!state.positions.has(symbol)) {
        const s = series(symbol);
        s.age = 0;
        s.bestRatio = 0;
      }
    }

    if (state.warmingUp) return orders;
    liveBars += 1;

    // --- guardrail floor: loosen late, never churn early ----------------
    const floorShort = ordersPlaced + orders.length < 8;
    let depthBar = CFG.depthBar + (bruised ? 0.012 : 0);
    let belowHigh = CFG.belowHigh;
    let rsiCap = CFG.rsiCap;
    let dip4 = CFG.dip4;
    if (floorShort && liveBars >= 52) {
      depthBar = Math.min(depthBar, 0.014);
      belowHigh = 0;
      rsiCap = 62;
      dip4 = -0.004;
    } else if (floorShort && liveBars >= 38) {
      depthBar = Math.min(depthBar, 0.028);
      belowHigh = Math.max(belowHigh, -0.025);
      rsiCap = 46;
    }
    const desperate = floorShort && liveBars >= 62;

    // --- depth candidates ------------------------------------------------
    const candidates: Candidate[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      const s = series(symbol);
      if (liveBars <= s.restUntil && !desperate) continue;
      const depth = s.submersion();
      const r4 = s.change(6);
      if (depth === null || r4 === null) continue;
      const r1 = s.change(1);
      const rsi = s.rsi();
      const qualifies =
        depth >= depthBar &&
        s.underHigh(36) <= belowHigh &&
        r4 <= dip4 &&
        (r1 === null || r1 >= CFG.freefall1) &&
        (rsi === null || rsi <= rsiCap);
      if (qualifies) {
        const slice = 0.25;
        candidates.push({ symbol, kind: 'depth', rank: depth, slice, filler: false });
      } else if (desperate) {
        candidates.push({ symbol, kind: 'depth', rank: depth - 1, slice: 0.25, filler: true });
      }
    }

    // --- rising-tide candidates ------------------------------------------
    const dayReturns: number[] = [];
    for (const { symbol } of state.hello.symbols) {
      const r = series(symbol).change(24);
      if (r !== null) dayReturns.push(r);
    }
    const tideRising =
      dayReturns.length >= 5 &&
      middle(dayReturns) > 0.012 &&
      dayReturns.filter((r) => r > 0).length >= 5;
    if (tideRising) {
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        if (candidates.some((c) => c.symbol === symbol)) continue;
        const s = series(symbol);
        if (liveBars <= s.restUntil) continue;
        const r6 = s.change(6);
        const r24 = s.change(24);
        const fast = s.ema(6);
        const slow = s.ema(18);
        if (r6 === null || r24 === null || fast === null || slow === null) continue;
        if (r24 > 0.005 && fast > slow && r6 <= -0.004 && r6 >= -0.028) {
          candidates.push({
            symbol,
            kind: 'tide',
            rank: r24 + r6 - 0.02, // depth buys always outrank tide buys
            slice: 0.25,
            filler: false,
          });
        }
      }
    }

    candidates.sort((a, b) => b.rank - a.rank);

    // --- place buys --------------------------------------------------------
    let slotsLeft = CFG.slots - (state.positions.size - leaving.size);
    let cashLeft = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    for (const cand of candidates) {
      if (slotsLeft <= 0 || orders.length >= state.hello.caps.max_orders_per_bar) break;
      if (cand.filler && ordersPlaced + orders.length >= 8) continue;
      const slice = bruised ? cand.slice / 2 : cand.slice;
      let amount = BigInt(Math.floor(Number(state.equity) * slice));
      const room = state.weightRoom(cand.symbol);
      if (amount > room) amount = room;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < minNotional) continue;
      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: amount,
        max_slippage_bps: CFG.slipBps,
      });
      series(cand.symbol).kind = cand.kind;
      cashLeft -= amount;
      slotsLeft -= 1;
    }

    ordersPlaced += orders.length;
    return orders;
  },
});
