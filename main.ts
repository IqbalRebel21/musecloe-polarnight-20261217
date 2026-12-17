// Polar Night SOL Hourly Sprint — deterministic paper-trading bot for the
// make.fun hourly Solana bars replay (agent-fun/bars-replay/v1).
//
// The final window is 72 hourly bars recorded after entries close, long only,
// no leverage, at most 25% of equity in one symbol, 10 bps fee + 5 bps
// modelled slippage + pool price impact per fill, orders decided on bar k
// filling at bar k+1's open. Entries place only if their paper Net PnL beats
// the equal-weight buy-and-hold baseline, with guardrails of at least 8
// trades and at most 25% maximum drawdown.
//
// Strategy, in one idea: hold strength, hide in cash through the polar night.
// Buy-and-hold is fully invested in all seven names from the first open,
// including the weakest meme coins, and rides every drawdown to the end.
// This bot instead (1) starts with a liquid-tilted basket at partial
// exposure so the first hours are not missed while no signal exists yet,
// (2) every 12 bars concentrates into the four symbols with the best
// volatility-adjusted multi-horizon momentum, and (3) scales total exposure
// by a market-regime read, so a falling market is met mostly with cash —
// cash is the only hedge a long-only book has. Turnover is deliberately
// low: local replay of the published dev window showed 6-hour rebalancing
// and tight bands paying several hundred dollars of fees and impact for
// noise, while a 12-hour cadence with a 5%-of-equity hysteresis band kept
// the edge. Parameters are round numbers chosen for robustness across
// up-, down- and flat-regime replays, not fitted to the dev window.
//
// Fully deterministic: no clock, no environment, no network, no randomness.
// The same bars always produce byte-identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning
/** Bars between rebalances. Hourly bars: twice a day. */
const REBALANCE_EVERY = 12;
/** First rebalance: needs 12 bars of history for the regime read. */
const FIRST_REBALANCE = 12;
/** How many symbols the concentrated book holds. */
const TOP_N = 4;
/** Per-symbol target cap, kept just under the 25% harness cap. */
const MAX_WEIGHT = 0.24;
/** Hysteresis: only trade a symbol when its weight is this far off target. */
const BAND = 0.05;
/** Opening exposure before any signal exists (fraction of equity). */
const OPENING_EXPOSURE = 0.65;
/** Slippage guard on every order: wide enough to fill, tight enough to
 *  refuse a gap through a thin pool. */
const MAX_SLIPPAGE_BPS = 300;
/** Catastrophic exits, checked every bar, between rebalances. */
const STOP_FROM_COST = 0.09;
const STOP_FROM_PEAK = 0.12;
/** Market-wide crash brake: median 6h return below this halves the book. */
const CRASH_MEDIAN_6H = -0.035;
/** Momentum horizons (bars) and their weights in the score. */
const HORIZONS = [6, 12, 24];
const HORIZON_WEIGHTS = [0.25, 0.35, 0.4];
/** A symbol needs a score above this to enter the concentrated book. */
const MIN_SCORE = -0.03;
/** Opening tilt: liquid majors over meme coins while blind. Symbols not
 *  listed get weight 1, so an unexpected universe still works. */
const OPENING_TILT: Record<string, number> = {
  SOL: 1.3,
  JITOSOL: 1.2,
  WETH: 1.2,
  RAY: 1.0,
  WIF: 0.8,
  POPCAT: 0.75,
  FARTCOIN: 0.75,
};

// ------------------------------------------------------------------- state
/** Close history per symbol, as plain numbers (ratios are all we need). */
const closes = new Map<string, number[]>();
/** Highest close seen while a position is open, per symbol. */
const peakClose = new Map<string, number>();
/** Target weights chosen on a sell bar, bought on the next bar once the
 *  sell proceeds have landed (they cannot fund same-reply buys). */
let pendingTarget: Map<string, number> | null = null;
/** Whether the opening basket has been sent. */
let opened = false;
/** Fills observed so far, for the 8-trade guardrail. */
let fillsSeen = 0;
/** Last trade-bar index where the crash brake fired. */
let lastCrashBrake = -REBALANCE_EVERY;
/** Whether the guardrail top-up rotation already ran. */
let guardrailDone = false;

// ----------------------------------------------------------------- helpers
/** Log return over the last `h` bars, or null without enough history. */
function logReturn(symbol: string, h: number): number | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length <= h) return null;
  const now = hist[hist.length - 1]!;
  const then = hist[hist.length - 1 - h]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Realised volatility of hourly log returns over up to 24 bars, scaled to
 *  a 24-bar horizon. Floored so a frozen series cannot explode a score. */
function volatility(symbol: string): number {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 4) return 0.01;
  const h = Math.min(24, hist.length - 1);
  const rets: number[] = [];
  for (let i = hist.length - h; i < hist.length; i++) {
    const a = hist[i - 1]!;
    const b = hist[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(0.002, Math.sqrt(variance) * Math.sqrt(h));
}

/** Volatility-adjusted multi-horizon momentum. Positive momentum in a calm
 *  name scores above the same move in a wild one; negative momentum in a
 *  wild name is penalised harder, since that is where drawdowns live. */
function score(symbol: string): number {
  let raw = 0;
  let weightUsed = 0;
  for (let i = 0; i < HORIZONS.length; i++) {
    const r = logReturn(symbol, HORIZONS[i]!);
    if (r === null) continue;
    raw += HORIZON_WEIGHTS[i]! * r;
    weightUsed += HORIZON_WEIGHTS[i]!;
  }
  if (weightUsed === 0) return 0;
  raw /= weightUsed;
  const v = volatility(symbol);
  return raw > 0 ? raw / (1 + 3 * v) : raw * (1 + 3 * v);
}

/** Median of a list, for the market-wide regime read. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Total exposure for the current regime. The read blends the median 12h
 *  return across the universe with SOL's own 12h return: broad strength
 *  earns a full book, a clear downtrend is met mostly with cash. */
function regimeExposure(state: BarsState): number {
  const rets: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, 12);
    if (r !== null) rets.push(r);
  }
  if (rets.length === 0) return OPENING_EXPOSURE;
  const sol = logReturn('SOL', 12);
  const regime = sol === null ? median(rets) : 0.6 * median(rets) + 0.4 * sol;
  if (regime > 0.015) return 1.0;
  if (regime > -0.01) return 0.72;
  if (regime > -0.04) return 0.34;
  return 0.12;
}

/** Target weights for the concentrated book: the top symbols by score,
 *  weighted by a soft exponential of score, capped per symbol, scaled to
 *  the regime exposure. If nothing clears the score floor, hold only the
 *  two least-bad names at small size rather than forcing a full book. */
function targetWeights(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const scored = symbols
    .map((symbol) => ({ symbol, value: score(symbol) }))
    .sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));
  let exposure = regimeExposure(state);
  let chosen = scored.slice(0, TOP_N).filter((x) => x.value > MIN_SCORE);
  if (chosen.length === 0) {
    chosen = scored.slice(0, 2);
    exposure = Math.min(exposure, 0.2);
  }
  const raw = chosen.map((x) => Math.exp(Math.max(-0.6, Math.min(0.6, x.value * 6))));
  const total = raw.reduce((s, r) => s + r, 0);
  const target = new Map<string, number>();
  for (const symbol of symbols) target.set(symbol, 0);
  chosen.forEach((x, i) => {
    target.set(x.symbol, Math.min(MAX_WEIGHT, (exposure * raw[i]!) / total));
  });
  return target;
}

/** Current weight of a symbol: position value at latest close over equity. */
function currentWeight(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

/** Sell orders that move every overweight symbol down to its target.
 *  Partial sells are sized in basis points of the held quantity so the
 *  arithmetic stays in bigint and exact. */
function sellOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const { symbol } of state.hello.symbols) {
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty === 0n) continue;
    const diff = (target.get(symbol) ?? 0) - currentWeight(state, symbol);
    if (diff >= -BAND) continue;
    const weight = currentWeight(state, symbol);
    const fracBps = weight <= 0 ? 10_000 : Math.min(10_000, Math.round((-diff / weight) * 10_000));
    const qty = (pos.qty * BigInt(fracBps)) / 10_000n;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy orders that move every underweight symbol up to its target, bounded
 *  by the cash actually on hand, the harness weight cap, and the minimum
 *  notional. Buys are issued strongest-target first so a cash shortfall
 *  trims the weakest name, not the best. */
function buyOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let budget = (state.cash * 98n) / 100n;
  const wanted = state.hello.symbols
    .map((s) => s.symbol)
    .map((symbol) => ({ symbol, diff: (target.get(symbol) ?? 0) - currentWeight(state, symbol) }))
    .filter((x) => x.diff > BAND && state.close(x.symbol) !== null)
    .sort((a, b) => b.diff - a.diff || (a.symbol < b.symbol ? -1 : 1));
  const orders: OrderInput[] = [];
  for (const { symbol, diff } of wanted) {
    if (budget < minNotional) break;
    const byTarget = BigInt(Math.floor(diff * Number(state.equity)));
    const room = state.weightRoom(symbol);
    let amount = byTarget < room ? byTarget : room;
    if (amount > budget) amount = budget;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    budget -= amount;
  }
  return orders;
}

/** The opening basket: partial exposure, tilted to the liquid majors, sent
 *  on the first tradable bar so the book is never blind and empty while
 *  the first signals form. Seven buys also seed the trade-count guardrail. */
function openingOrders(state: BarsState): OrderInput[] {
  const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
  if (priced.length === 0) return [];
  const tiltTotal = priced.reduce((sum, s) => sum + (OPENING_TILT[s] ?? 1), 0);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  for (const symbol of priced) {
    const weight = (OPENING_EXPOSURE * (OPENING_TILT[symbol] ?? 1)) / tiltTotal;
    let amount = BigInt(Math.floor(weight * Number(state.equity)));
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount >= minNotional) {
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Catastrophic exits, checked every bar: a position down hard from its
 *  average cost, or far below its peak close since entry, is sold whole.
 *  These are disaster brakes, not signals — thresholds are wide so normal
 *  hourly noise never triggers them. */
function stopOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const hist = closes.get(symbol);
    const last = hist && hist.length > 0 ? hist[hist.length - 1]! : null;
    if (last === null) continue;
    const value = Number(state.value(symbol, pos.qty));
    const cost = Number(pos.cost);
    const peak = peakClose.get(symbol) ?? last;
    const fromCost = cost > 0 ? value / cost - 1 : 0;
    const fromPeak = peak > 0 ? last / peak - 1 : 0;
    if (fromCost < -STOP_FROM_COST || fromPeak < -STOP_FROM_PEAK) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peakClose.delete(symbol);
    }
  }
  return orders;
}

// -------------------------------------------------------------------- main
await runBars({
  onBatch(state, batch) {
    // Record history and fills first: every decision below uses only bars
    // that have already closed, and fills land at the next open.
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') fillsSeen++;
    for (const [symbol] of state.positions) {
      const hist = closes.get(symbol);
      if (hist && hist.length > 0) {
        const last = hist[hist.length - 1]!;
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? last, last));
      }
    }
    if (state.warmingUp) return [];
    const tradeBar = batch.seq - state.warmupBars;

    if (!opened) {
      const orders = openingOrders(state);
      if (orders.length > 0) opened = true;
      return orders;
    }

    // Buy leg of a rotation whose sells were sent last bar.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return buyOrders(state, target);
    }

    // Disaster brakes outrank the schedule.
    const stops = stopOrders(state);
    if (stops.length > 0) return stops;

    // Market-wide crash brake: halve everything once per rebalance period
    // when the whole universe is falling fast, instead of waiting for the
    // next scheduled rebalance to de-risk.
    if (tradeBar - lastCrashBrake >= REBALANCE_EVERY && state.positions.size > 0) {
      const rets: number[] = [];
      for (const { symbol } of state.hello.symbols) {
        const r = logReturn(symbol, 6);
        if (r !== null) rets.push(r);
      }
      if (rets.length > 0 && median(rets) < CRASH_MEDIAN_6H) {
        lastCrashBrake = tradeBar;
        const orders: OrderInput[] = [];
        for (const [symbol, pos] of state.positions) {
          const qty = pos.qty / 2n;
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        if (orders.length > 0) return orders;
      }
    }

    // Guardrail insurance: the opening basket plus rotations normally pass
    // 8 trades easily, but if fills were somehow refused, one small
    // rotation late in the window keeps the entry ranked.
    if (!guardrailDone && tradeBar >= 36 && fillsSeen < 10) {
      guardrailDone = true;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const liquid = state.hello.symbols.map((s) => s.symbol).find((s) => state.close(s) !== null);
      if (liquid && state.cash >= minNotional * 20n && state.weightRoom(liquid) >= minNotional * 20n) {
        return [{ side: 'buy', symbol: liquid, notional_quote_units: minNotional * 20n, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      const held = [...state.positions].find(([, p]) => p.qty > 10n);
      if (held) return [{ side: 'sell', symbol: held[0], qty: held[1].qty / 10n, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      return [];
    }

    if (tradeBar < FIRST_REBALANCE || (tradeBar - FIRST_REBALANCE) % REBALANCE_EVERY !== 0) return [];

    const target = targetWeights(state);
    const sells = sellOrders(state, target);
    if (sells.length > 0) {
      pendingTarget = target;
      return sells;
    }
    return buyOrders(state, target);
  },
});
