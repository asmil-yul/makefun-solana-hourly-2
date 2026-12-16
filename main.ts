// Free Solana Hourly Bars Sprint II bot (bars-replay/v1, solana-bars-1h).
//
// Paper-only, deterministic, long-only. Qualification is beating the
// best buy-and-hold baseline over 72 hourly bars, so this variant is
// the patient sibling: heavily invested from the first bar, slower
// reviews, wider stops, and exposure that only really backs off when
// market breadth collapses.
//   1. Probe: first tradable bar, 75% of equity split equally across
//      the universe (capped per name) — in a 72h window, sitting in
//      cash early is how you lose to buy-and-hold.
//   2. Review every 6 bars: rank by volatility-normalised momentum
//      (6h/12h returns), keep uptrends only (EMA8 > EMA21, 12h return
//      positive, hourly vol under cap), top the best five toward
//      score-weighted targets. Exposure = 60% + 45% x breadth (share
//      of names with positive 12h return), capped at 98%.
//   3. Exits any bar: hard stop 5% under average cost; trailing stop
//      7% off the peak once in profit. On reviews, trend-broken names
//      (EMA8 < EMA21 and 12h return < -1%) are sold. Sold names cool
//      down 14 bars before re-entry, limiting fee churn.
//   4. No buys after bar 68; if fewer than 8 trades filled by bar 60,
//      one small buy of the strongest name meets the guardrail.
//
// No clock, randomness, network or environment reads: same bars in,
// same orders out. Orders respect hello caps and carry slippage bounds
// that refuse disorderly gaps.

import { runBars, type Bar, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_FRACTION = 0.75;
const REVIEW_EVERY = 6;
const FIRST_REVIEW_BAR = 6;
const TOP_K = 5;
const MAX_WEIGHT = 0.22;
const BASE_EXPOSURE = 0.6;
const BREADTH_WEIGHT = 0.45;
const MAX_EXPOSURE = 0.98;
const REBALANCE_BAND = 0.05;
const STOP_LOSS = 0.05;
const TRAILING_STOP = 0.07;
const MIN_TRADES = 8;
const MIN_TRADES_BAR = 60;
const EXIT_R12 = -0.01;
const REENTRY_COOLDOWN = 14;
const VOL_CAP = 0.025;
const MIN_SCORE = 0.05;
const LAST_BUY_BAR = 68; // leave the tail to the harness flatten
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 450;
const MAX_IMPACT_BPS = 90n; // refuse entries whose own impact eats the edge

interface SymbolStats {
  symbol: string;
  price: number;
  r6: number;
  r12: number;
  vol: number;
  emaFast: number;
  emaSlow: number;
  score: number;
}

const closes = new Map<string, number[]>();
const lastExitBar = new Map<string, number>();
const peakPrice = new Map<string, number>();
let probed = false;
let filledTrades = 0;

function ema(values: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let out = values[0]!;
  for (let i = 1; i < values.length; i++) out = alpha * values[i]! + (1 - alpha) * out;
  return out;
}

function statsFor(symbol: string): SymbolStats | null {
  const series = closes.get(symbol);
  if (!series || series.length === 0) return null;
  const n = series.length;
  const ret = (h: number) => (n > h ? series[n - 1]! / series[n - 1 - h]! - 1 : series[n - 1]! / series[0]! - 1);
  const logRets: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) logRets.push(Math.log(series[i]! / series[i - 1]!));
  let vol = 0.008;
  if (logRets.length >= 4) {
    const mean = logRets.reduce((a, b) => a + b, 0) / logRets.length;
    vol = Math.sqrt(logRets.reduce((a, b) => a + (b - mean) ** 2, 0) / logRets.length);
  }
  vol = Math.max(vol, 0.002);
  const r6 = ret(6);
  const r12 = ret(12);
  return {
    symbol,
    price: series[n - 1]!,
    r6,
    r12,
    vol,
    emaFast: ema(series.slice(-36), 8),
    emaSlow: ema(series.slice(-48), 21),
    score: (0.4 * r6 + 0.6 * r12) / (vol * Math.sqrt(10)),
  };
}

await runBars({
  onBatch(state, batch) {
    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const equity = Number(state.equity) / quoteScale;
    const cash = Number(state.cash) / quoteScale;
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / quoteScale;

    for (const bar of batch.bars as Bar[]) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      closes.set(bar.symbol, series);
    }

    if (state.warmingUp || equity <= 0) return [];

    const stats = new Map<string, SymbolStats>();
    for (const meta of state.hello.symbols) {
      const s = statsFor(meta.symbol);
      if (s) stats.set(meta.symbol, s);
    }
    if (stats.size === 0) return [];

    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const tradableBar = state.seq - state.warmupBars;

    if (!probed) {
      probed = true;
      const names = [...stats.keys()].sort();
      const slice = Math.min((equity * PROBE_FRACTION) / names.length, equity * MAX_WEIGHT, cash / names.length);
      if (slice >= minNotional) {
        for (const symbol of names.slice(0, maxOrders)) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(slice * quoteScale)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
        }
      }
      return orders;
    }

    const positionValue = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) return 0;
      return Number(state.value(symbol, pos.qty)) / quoteScale;
    };

    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const s = stats.get(symbol);
      if (!s || pos.qty === 0n) continue;
      const avgCost = Number(pos.cost) / quoteScale / (Number(pos.qty) / 10 ** state.symbols.get(symbol)!.qty_scale);
      const peak = Math.max(peakPrice.get(symbol) ?? s.price, s.price);
      peakPrice.set(symbol, peak);
      const stoppedOut = s.price / avgCost - 1 <= -STOP_LOSS;
      const trailedOut = peak > avgCost && s.price / peak - 1 <= -TRAILING_STOP;
      if (stoppedOut || trailedOut) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        exiting.add(symbol);
        lastExitBar.set(symbol, state.seq);
        peakPrice.delete(symbol);
      }
    }
    for (const symbol of [...peakPrice.keys()]) {
      if (!state.positions.has(symbol)) peakPrice.delete(symbol);
    }

    if (tradableBar === MIN_TRADES_BAR && filledTrades + orders.length < MIN_TRADES && cash > minNotional * 5) {
      const strongest = [...stats.values()].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))[0]!;
      if (!exiting.has(strongest.symbol)) {
        orders.push({
          side: 'buy',
          symbol: strongest.symbol,
          notional_quote_units: BigInt(Math.floor(minNotional * 5 * quoteScale)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }

    if (tradableBar < FIRST_REVIEW_BAR || tradableBar % REVIEW_EVERY !== 0) return orders.slice(0, maxOrders);

    for (const [symbol, pos] of state.positions) {
      const s = stats.get(symbol);
      if (!s || pos.qty === 0n || exiting.has(symbol)) continue;
      if (s.emaFast < s.emaSlow && s.r12 < EXIT_R12) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        exiting.add(symbol);
        lastExitBar.set(symbol, state.seq);
        peakPrice.delete(symbol);
      }
    }

    if (tradableBar <= LAST_BUY_BAR) {
      const breadth = [...stats.values()].filter((s) => s.r12 > 0).length / stats.size;
      const exposure = Math.min(MAX_EXPOSURE, BASE_EXPOSURE + BREADTH_WEIGHT * breadth);
      const candidates = [...stats.values()]
        .filter(
          (s) =>
            !exiting.has(s.symbol) &&
            state.seq - (lastExitBar.get(s.symbol) ?? -REENTRY_COOLDOWN) >= REENTRY_COOLDOWN &&
            s.emaFast > s.emaSlow &&
            s.r12 > 0 &&
            s.vol <= VOL_CAP &&
            s.score > MIN_SCORE,
        )
        .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
        .slice(0, TOP_K);

      if (candidates.length > 0) {
        const scoreTotal = candidates.reduce((a, s) => a + Math.max(s.score, 0.05), 0);
        let cashLeft = cash * 0.98;
        for (const s of candidates) {
          const target = Math.min(MAX_WEIGHT, (exposure * Math.max(s.score, 0.05)) / scoreTotal) * equity;
          const spend = Math.min(target - positionValue(s.symbol), cashLeft);
          if (spend <= equity * REBALANCE_BAND || spend < Math.max(minNotional, equity * 0.02)) continue;
          const amount = BigInt(Math.floor(spend * quoteScale));
          const impact = state.impactBps(s.symbol, amount);
          if (impact !== null && impact > MAX_IMPACT_BPS) continue;
          if (amount > state.weightRoom(s.symbol)) continue;
          orders.push({ side: 'buy', symbol: s.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          cashLeft -= spend;
        }
      }
    }

    return orders.slice(0, maxOrders);
  },
});
