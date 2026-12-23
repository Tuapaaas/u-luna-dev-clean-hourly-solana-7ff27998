// Clean Hourly Solana Paper Bot Benchmark (Dec 22) — make.fun entry.
//
// Strategy: risk-adjusted momentum rotation over the 7-symbol hourly universe
// (FARTCOIN / JITOSOL / POPCAT / RAY / SOL / WETH / WIF), long-only, paper
// money, 10,000 USDC starting capital.
//
// Idea in one paragraph: every hour each symbol is scored by its recent log
// momentum (6h and 24h) divided by its own recent hourly volatility, so a
// calm steady climber outranks a violent spike of the same size. Only symbols
// trading above their 36-hour EMA with a non-negative score qualify. Every
// fourth tradable bar the book rotates toward the top four qualifiers, with
// total exposure scaled by breadth (how many symbols qualify): a broad tape
// gets nearly fully invested, a narrow one keeps most capital in cash. Hard
// emergency exits (stop-loss vs average entry, trailing stop vs peak close,
// momentum breakdown) run on every bar, not just rebalance bars, to protect
// the 25% max-drawdown guardrail. A no-trade band around targets keeps fee
// churn (10 bps fee + 5 bps modelled slippage per fill) from eating the edge.
//
// Determinism: the bot reads no clock, no environment and no randomness; all
// decisions are pure functions of the bars and account state it is shown, so
// the two graded executions produce byte-identical action logs.

import { runBars, BPS } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning

/** Slippage tolerance sent with every order (bps from the latest close). */
const MAX_SLIPPAGE_BPS = 120;
/** Rebalance cadence: rotate on tradable bar 1, then every 4th bar after. */
const REBALANCE_EVERY = 4;
/** How many qualifiers the target book holds at most. */
const TOP_N = 4;
/** Per-symbol target cap, as a fraction of equity (harness cap is 25%). */
const MAX_WEIGHT = 0.24;
/** Total target exposure by number of qualifiers held (breadth scaling). */
const EXPOSURE_BY_BREADTH: Record<number, number> = {
  0: 0.0,
  1: 0.28,
  2: 0.54,
  3: 0.78,
  4: 0.96,
};
/** No-trade band: ignore target drift smaller than this fraction of equity. */
const DRIFT_BAND = 0.035;
/** Emergency exit: position value at or below this fraction of its cost. */
const STOP_VS_ENTRY = 0.94;
/** Emergency exit: close at or below this fraction of the peak close held. */
const STOP_VS_PEAK = 0.92;
/** Emergency exit: 6h log return below this while under the 12h EMA. */
const BREAKDOWN_MOM6 = -0.035;
/** Trade-count guardrail insurance: from this tradable bar on, if fewer than
 *  FORCE_MIN_ORDERS orders have been sent, rebalance ignoring the drift band
 *  (the guardrail needs >= 8 executed trades; 10 sent leaves rejection slack). */
const FORCE_FROM_BAR = 44;
const FORCE_MIN_ORDERS = 10;
/** Defensive core basket (fraction of equity) deployed on the first tradable
 *  bar when nothing qualifies, so a rising tape is not missed entirely while
 *  momentum signals are still warming up. Rotations take over afterwards. */
const DEFENSIVE_CORE: Record<string, number> = {
  SOL: 0.2,
  JITOSOL: 0.16,
  WETH: 0.16,
  RAY: 0.1,
};

// ------------------------------------------------------------- symbol state

interface SymbolState {
  /** Close history as plain numbers. Only ratios of closes are ever used, so
   *  each symbol's price scale cancels and no scale bookkeeping is needed. */
  closes: number[];
  /** Close time of the last bar folded into history (gap/duplicate guard). */
  lastT: number;
  ema12: number;
  ema36: number;
  /** Highest close seen since the current position was opened; 0 when flat. */
  peakClose: number;
}

const symbols = new Map<string, SymbolState>();
let tradableBars = 0;
let ordersSent = 0;

function stateFor(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = { closes: [], lastT: -1, ema12: 0, ema36: 0, peakClose: 0 };
    symbols.set(symbol, s);
  }
  return s;
}

/** Fold one batch's bars into history. Warm-up bars count too: they seed the
 *  EMAs and momentum windows so the first tradable bar already has signal.
 *  A symbol missing from a batch (gap) simply keeps its old history; a bar
 *  whose timestamp was already seen is never appended twice. */
function ingest(batch: Batch): void {
  for (const bar of batch.bars) {
    const s = stateFor(bar.symbol);
    if (bar.t === s.lastT) continue;
    s.lastT = bar.t;
    const close = Number(bar.c);
    if (!(close > 0)) continue;
    s.closes.push(close);
    // Keep a little over a day of hourly closes: enough for mom24 + vol24.
    if (s.closes.length > 64) s.closes.splice(0, s.closes.length - 64);
    if (s.ema12 === 0) {
      s.ema12 = close;
      s.ema36 = close;
    } else {
      s.ema12 += (close - s.ema12) * (2 / 13);
      s.ema36 += (close - s.ema36) * (2 / 37);
    }
  }
}

// ----------------------------------------------------------------- scoring

/** Log return over the last `hours` bars, or null without enough history. */
function logReturn(s: SymbolState, hours: number): number | null {
  const n = s.closes.length;
  if (n <= hours) return null;
  const then = s.closes[n - 1 - hours]!;
  const now = s.closes[n - 1]!;
  if (!(then > 0) || !(now > 0)) return null;
  return Math.log(now / then);
}

/** Stdev of hourly log returns over the last 24 bars, floored so a dead-flat
 *  symbol cannot win the ranking on a near-zero denominator alone. */
function vol24(s: SymbolState): number {
  const n = s.closes.length;
  const rets: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) {
    const prev = s.closes[i - 1]!;
    const cur = s.closes[i]!;
    if (prev > 0 && cur > 0) rets.push(Math.log(cur / prev));
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

interface Scored {
  symbol: string;
  score: number;
}

/** Risk-adjusted momentum score, or null when the symbol does not qualify:
 *  positive score, close above the 36h EMA (trend filter), and 24h momentum
 *  not deeply negative (no catching falling knives on a 6h bounce). */
function qualify(symbol: string): Scored | null {
  const s = stateFor(symbol);
  const n = s.closes.length;
  if (n === 0) return null;
  const close = s.closes[n - 1]!;
  const mom6 = logReturn(s, 6) ?? 0;
  const mom24 = logReturn(s, 24) ?? mom6;
  const score = (0.55 * mom6 + 0.45 * mom24) / (vol24(s) * Math.sqrt(24) + 0.002);
  if (!(score > 0)) return null;
  if (!(close > s.ema36)) return null;
  if (!(mom24 > -0.01)) return null;
  return { symbol, score };
}

/** Target weights (fraction of equity) for the top qualifiers: proportional
 *  to score, each capped at MAX_WEIGHT, with capped excess redistributed to
 *  the uncapped names (water-filling) so total exposure still reaches the
 *  breadth target whenever the caps allow it. */
function targetWeights(qualifiers: Scored[]): Map<string, number> {
  const held = qualifiers.slice(0, TOP_N);
  const exposure = EXPOSURE_BY_BREADTH[held.length] ?? 0;
  const weights = new Map<string, number>();
  if (held.length === 0 || exposure === 0) return weights;
  let remaining = exposure;
  let pool = held.slice();
  while (pool.length > 0 && remaining > 0) {
    const totalScore = pool.reduce((a, q) => a + q.score, 0);
    const capped = pool.filter((q) => (remaining * q.score) / totalScore >= MAX_WEIGHT);
    if (capped.length === 0) {
      for (const q of pool) weights.set(q.symbol, (remaining * q.score) / totalScore);
      break;
    }
    for (const q of capped) {
      weights.set(q.symbol, MAX_WEIGHT);
      remaining -= MAX_WEIGHT;
    }
    pool = pool.filter((q) => !capped.includes(q));
  }
  return weights;
}

// ------------------------------------------------------------------- orders

/** Current position value in quote units (0 when flat or never priced). */
function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return 0n;
  return state.value(symbol, pos.qty);
}

/** Emergency-exit test for a held symbol, evaluated on every tradable bar.
 *  Returns true when any of the three hard stops fires. */
function emergencyExit(state: BarsState, symbol: string): boolean {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return false;
  const s = stateFor(symbol);
  const n = s.closes.length;
  if (n === 0) return false;
  const close = s.closes[n - 1]!;
  // Stop vs average entry: value (at latest close) vs cost incl. fees.
  const value = state.value(symbol, pos.qty);
  if (pos.cost > 0n && value * 100n <= BigInt(Math.round(STOP_VS_ENTRY * 100)) * pos.cost) {
    return true;
  }
  // Trailing stop vs the highest close since entry.
  if (s.peakClose > 0 && close <= STOP_VS_PEAK * s.peakClose) return true;
  // Momentum breakdown: sharp 6h drop through the fast EMA.
  const mom6 = logReturn(s, 6);
  if (mom6 !== null && mom6 < BREAKDOWN_MOM6 && close < s.ema12) return true;
  return false;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  ingest(batch);
  if (state.warmingUp) return [];
  tradableBars += 1;

  const equity = state.equity;
  if (equity <= 0n) return [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const maxOrders = state.hello.caps.max_orders_per_bar;
  const universe = [...state.symbols.keys()];

  // Maintain peak-close tracking: reset when flat, seed/update while held.
  for (const symbol of universe) {
    const s = stateFor(symbol);
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) {
      s.peakClose = 0;
    } else if (s.closes.length > 0) {
      const close = s.closes[s.closes.length - 1]!;
      s.peakClose = s.peakClose === 0 ? close : Math.max(s.peakClose, close);
    }
  }

  const sells: OrderInput[] = [];
  const buys: OrderInput[] = [];
  const exited = new Set<string>();

  // 1) Emergency exits first, on any bar. A symbol stopped out here is not
  //    bought back in the same reply.
  for (const symbol of universe) {
    if (!emergencyExit(state, symbol)) continue;
    const pos = state.positions.get(symbol)!;
    sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    exited.add(symbol);
  }

  // 2) Rotation on schedule, or forced late if the trade-count guardrail is
  //    at risk. The forced pass ignores the drift band only; caps, cash and
  //    min-notional still apply.
  const scheduled = (tradableBars - 1) % REBALANCE_EVERY === 0;
  const forced = tradableBars >= FORCE_FROM_BAR && ordersSent < FORCE_MIN_ORDERS;
  if (scheduled || forced) {
    const qualifiers = universe
      .map((symbol) => qualify(symbol))
      .filter((q): q is Scored => q !== null)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    let targets = targetWeights(qualifiers);
    if (targets.size === 0 && tradableBars === 1) {
      // Nothing qualifies yet: deploy the defensive core rather than sit in
      // cash through a rising tape. Later rotations replace it as signals form.
      targets = new Map(
        Object.entries(DEFENSIVE_CORE).filter(([symbol]) => state.latest.has(symbol)),
      );
    }
    for (const symbol of exited) targets.delete(symbol);

    const band = forced ? 0n : (equity * BigInt(Math.round(DRIFT_BAND * 10_000))) / BPS;

    // Sells: full exit when the target is zero, partial trim when overweight
    // beyond the band. Partial quantity scales with the value to shed.
    for (const symbol of universe) {
      if (exited.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n) continue;
      const current = positionValue(state, symbol);
      if (current <= 0n) continue;
      const weight = targets.get(symbol) ?? 0;
      const target = (equity * BigInt(Math.round(weight * 10_000))) / BPS;
      if (weight === 0) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (current - target > band) {
        const shed = current - target;
        if (shed < minNotional) continue;
        let qty = (pos.qty * shed) / current;
        if (qty <= 0n) qty = 1n;
        if (qty > pos.qty) qty = pos.qty;
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // Buys: only with cash already in hand — sell proceeds settle at the
    // next open and cannot fund this reply. Respect the per-symbol weight
    // room, the min notional, and skip symbols whose latest bar had no
    // volume (stale/illiquid prints make poor fills).
    let cashLeft = state.cash;
    // Largest target first so scarce cash funds the strongest names; symbol
    // name breaks weight ties so the order is fully deterministic.
    const ranked = [...targets.entries()].sort(
      (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
    );
    for (const [symbol, weight] of ranked) {
      if (exited.has(symbol)) continue;
      const bar = state.latest.get(symbol);
      if (bar === undefined || bar.v === '0') continue;
      const current = positionValue(state, symbol);
      const target = (equity * BigInt(Math.round(weight * 10_000))) / BPS;
      const want = target - current;
      if (want <= band) continue;
      let spend = want;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < minNotional) continue;
      buys.push({
        side: 'buy',
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= spend;
    }
  }

  // Sells before buys, never over the per-bar order cap.
  const orders = [...sells, ...buys].slice(0, maxOrders);
  ordersSent += orders.length;
  return orders;
}

await runBars({ onBatch });
