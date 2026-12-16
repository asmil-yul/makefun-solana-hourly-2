// Hourly Solana bars, sprint II: a patient paper-trading strategy.
//
// Why patient? The bar to clear is the best buy-and-hold baseline over
// seventy-two hourly bars. Cash held early is return forgone, so this
// bot commits three quarters of equity on the first tradable bar,
// split evenly, and only then starts discriminating between names.
//
// Every sixth bar it re-ranks the universe. The ranking key blends the
// six-hour and twelve-hour returns, divided by realised hourly
// volatility, so a calm climber outranks a jumpy one with the same
// gain. Names must also be trending (fast EMA above slow EMA, twelve
// hour return positive) and not excessively volatile. The five best
// are topped up toward score-weighted targets; how much of the account
// is invested at all follows market breadth, the fraction of names
// whose twelve-hour return is positive. Broad strength means near
// full investment, broad weakness parks a large share in cash.
//
// Risk exits run on every bar, not just review bars: five percent
// below average cost is a hard stop, and a winner that slips seven
// percent from its peak close is sold to bank the move. Reviews also
// drop names whose trend has broken. Anything sold sits out fourteen
// bars before it can be bought again, which keeps fees from nibbling
// the edge away. Buying stops after bar sixty-eight, leaving the
// harness to flatten the tail, and a guardrail buy near bar sixty
// makes sure the minimum trade count is met.
//
// Everything is deterministic: no clock, no dice, no network, no
// environment. Identical bar streams produce identical order streams.

import { runBars, type Bar, type OrderInput } from './vendor/makefun-bars.ts';

const cfg = {
  probeShare: 0.75,
  reviewGap: 6,
  firstReview: 6,
  keepNames: 5,
  nameCap: 0.22,
  exposureFloor: 0.6,
  exposureBreadth: 0.45,
  exposureCap: 0.98,
  rebalanceBand: 0.05,
  hardStop: 0.05,
  trailGiveback: 0.07,
  minTrades: 8,
  guardrailBar: 60,
  brokenReturn: -0.01,
  cooldownBars: 14,
  volCeiling: 0.025,
  scoreFloor: 0.05,
  finalBuyBar: 68, // after this, only exits; the harness flattens the rest
  buySlippage: 300,
  sellSlippage: 450,
  impactCeiling: 90n,
};

type Snapshot = {
  ticker: string;
  last: number;
  halfDay: number;
  trendUp: boolean;
  calm: boolean;
  rank: number;
};

const history = new Map<string, number[]>();
const soldAt = new Map<string, number>();
const highWater = new Map<string, number>();
let probeDone = false;
let fillsSeen = 0;

function smoothed(values: number[], span: number): number {
  const weight = 2 / (span + 1);
  let acc = values[0]!;
  for (let idx = 1; idx < values.length; idx++) {
    acc = weight * values[idx]! + (1 - weight) * acc;
  }
  return acc;
}

function lookbackReturn(series: number[], barsBack: number): number {
  const end = series.length - 1;
  const start = end > barsBack ? end - barsBack : 0;
  return series[end]! / series[start]! - 1;
}

function hourlyVolatility(series: number[]): number {
  const moves: number[] = [];
  for (let idx = Math.max(1, series.length - 24); idx < series.length; idx++) {
    moves.push(Math.log(series[idx]! / series[idx - 1]!));
  }
  if (moves.length < 4) return 0.008;
  const avg = moves.reduce((sum, move) => sum + move, 0) / moves.length;
  const variance = moves.reduce((sum, move) => sum + (move - avg) ** 2, 0) / moves.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function snapshotOf(ticker: string): Snapshot | null {
  const series = history.get(ticker);
  if (!series || series.length === 0) return null;
  const sixHour = lookbackReturn(series, 6);
  const twelveHour = lookbackReturn(series, 12);
  const vol = hourlyVolatility(series);
  return {
    ticker,
    last: series[series.length - 1]!,
    halfDay: twelveHour,
    trendUp: smoothed(series.slice(-36), 8) > smoothed(series.slice(-48), 21),
    calm: vol <= cfg.volCeiling,
    rank: (0.4 * sixHour + 0.6 * twelveHour) / (vol * Math.sqrt(10)),
  };
}

await runBars({
  onBatch(state, batch) {
    const scale = 10 ** state.hello.capital.quote_scale;
    const equityNow = Number(state.equity) / scale;
    const cashNow = Number(state.cash) / scale;
    const smallestTrade = Number(BigInt(state.hello.fees.min_notional_quote_units)) / scale;

    for (const bar of batch.bars as Bar[]) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const series = history.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      history.set(bar.symbol, series);
    }
    if (state.warmingUp || equityNow <= 0) return [];

    const snaps = new Map<string, Snapshot>();
    for (const meta of state.hello.symbols) {
      const snap = snapshotOf(meta.symbol);
      if (snap) snaps.set(meta.symbol, snap);
    }
    if (snaps.size === 0) return [];
    fillsSeen += batch.fills.filter((fill) => fill.status === 'filled').length;

    const out: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_bar;
    const barIndex = state.seq - state.warmupBars;

    if (!probeDone) {
      probeDone = true;
      const tickers = [...snaps.keys()].sort();
      const each = Math.min(
        (equityNow * cfg.probeShare) / tickers.length,
        equityNow * cfg.nameCap,
        cashNow / tickers.length,
      );
      if (each >= smallestTrade) {
        for (const ticker of tickers.slice(0, orderCap)) {
          out.push({
            side: 'buy',
            symbol: ticker,
            notional_quote_units: BigInt(Math.floor(each * scale)),
            max_slippage_bps: cfg.buySlippage,
          });
        }
      }
      return out;
    }

    const heldValue = (ticker: string): number => {
      const pos = state.positions.get(ticker);
      if (!pos || pos.qty === 0n) return 0;
      return Number(state.value(ticker, pos.qty)) / scale;
    };

    const leaving = new Set<string>();
    const queueSale = (ticker: string, qty: bigint) => {
      out.push({ side: 'sell', symbol: ticker, qty, max_slippage_bps: cfg.sellSlippage });
      leaving.add(ticker);
      soldAt.set(ticker, state.seq);
      highWater.delete(ticker);
    };

    for (const [ticker, pos] of state.positions) {
      const snap = snaps.get(ticker);
      if (!snap || pos.qty === 0n) continue;
      const qtyUnits = Number(pos.qty) / 10 ** state.symbols.get(ticker)!.qty_scale;
      const unitCost = Number(pos.cost) / scale / qtyUnits;
      const peak = Math.max(highWater.get(ticker) ?? snap.last, snap.last);
      highWater.set(ticker, peak);
      const underWater = snap.last / unitCost - 1 <= -cfg.hardStop;
      const faded = peak > unitCost && snap.last / peak - 1 <= -cfg.trailGiveback;
      if (underWater || faded) queueSale(ticker, pos.qty);
    }
    for (const ticker of [...highWater.keys()]) {
      if (!state.positions.has(ticker)) highWater.delete(ticker);
    }

    if (barIndex === cfg.guardrailBar && fillsSeen + out.length < cfg.minTrades && cashNow > smallestTrade * 5) {
      const leader = [...snaps.values()].sort(
        (a, b) => b.rank - a.rank || (a.ticker < b.ticker ? -1 : 1),
      )[0]!;
      if (!leaving.has(leader.ticker)) {
        out.push({
          side: 'buy',
          symbol: leader.ticker,
          notional_quote_units: BigInt(Math.floor(smallestTrade * 5 * scale)),
          max_slippage_bps: cfg.buySlippage,
        });
      }
    }

    const reviewBar = barIndex >= cfg.firstReview && barIndex % cfg.reviewGap === 0;
    if (!reviewBar) return out.slice(0, orderCap);

    for (const [ticker, pos] of state.positions) {
      const snap = snaps.get(ticker);
      if (!snap || pos.qty === 0n || leaving.has(ticker)) continue;
      if (!snap.trendUp && snap.halfDay < cfg.brokenReturn) queueSale(ticker, pos.qty);
    }

    if (barIndex <= cfg.finalBuyBar) {
      const advancing = [...snaps.values()].filter((snap) => snap.halfDay > 0).length;
      const breadth = advancing / snaps.size;
      const investedShare = Math.min(cfg.exposureCap, cfg.exposureFloor + cfg.exposureBreadth * breadth);
      const shortlist = [...snaps.values()]
        .filter(
          (snap) =>
            !leaving.has(snap.ticker) &&
            state.seq - (soldAt.get(snap.ticker) ?? -cfg.cooldownBars) >= cfg.cooldownBars &&
            snap.trendUp &&
            snap.halfDay > 0 &&
            snap.calm &&
            snap.rank > cfg.scoreFloor,
        )
        .sort((a, b) => b.rank - a.rank || (a.ticker < b.ticker ? -1 : 1))
        .slice(0, cfg.keepNames);

      const rankSum = shortlist.reduce((sum, snap) => sum + Math.max(snap.rank, 0.05), 0);
      let spendable = cashNow * 0.98;
      for (const snap of shortlist) {
        const wanted = Math.min(cfg.nameCap, (investedShare * Math.max(snap.rank, 0.05)) / rankSum) * equityNow;
        const topUp = Math.min(wanted - heldValue(snap.ticker), spendable);
        if (topUp <= equityNow * cfg.rebalanceBand) continue;
        if (topUp < Math.max(smallestTrade, equityNow * 0.02)) continue;
        const amount = BigInt(Math.floor(topUp * scale));
        const impact = state.impactBps(snap.ticker, amount);
        if (impact !== null && impact > cfg.impactCeiling) continue;
        if (amount > state.weightRoom(snap.ticker)) continue;
        out.push({
          side: 'buy',
          symbol: snap.ticker,
          notional_quote_units: amount,
          max_slippage_bps: cfg.buySlippage,
        });
        spendable -= topUp;
      }
    }

    return out.slice(0, orderCap);
  },
});
