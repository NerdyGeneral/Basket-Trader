export type PerformanceRange = "1D" | "1W" | "1M" | "3M" | "1Y" | "5Y";
export type PerformancePoint = { at: string; value: number };
export type DemoPerformanceSnapshot = {
  holdings: { symbol: string; quantity: number; averageCost: number; price: number }[];
  buyingPower: number; asOf: string;
};
export type PerformanceHolding = {
  symbol: string; quantity: number | null; type: string; averageCost: number | null;
  price: number | null; priceAsOf: string | null; marketValue: number | null; costBasis: number | null;
  unrealizedGain: number | null; unrealizedGainPercent: number | null; dayChangePercent: number | null;
};
export type PerformanceData = {
  accountLabel: string; currency: string | null; asOf: string; accountValue: number | null;
  accountAvailable?: boolean; holdingsAvailable?: boolean;
  buyingPower: number | null; cashBuyingPower: number | null;
  holdings: PerformanceHolding[];
  equitySummary: {
    marketValue: number | null; costBasis: number | null; unrealizedGain: number | null;
    unrealizedGainPercent: number | null; pricedCount: number; totalCount: number; complete: boolean;
  };
  portfolioHistory: {
    kind: "account_value_observations"; points: PerformancePoint[]; startedAt: string | null; notice: string;
  };
  stockHistory: null | {
    symbol: string; range: PerformanceRange; interval: string | null; kind: "split_adjusted_price";
    points: PerformancePoint[]; startPrice: number | null; endPrice: number | null;
    change: number | null; changePercent: number | null; notice: string; available: boolean;
  };
  warnings: string[];
};

const SAMPLE_AT = "2026-11-09T21:00:00.000Z";
const SAMPLE_POSITIONS = [
  { symbol: "AAPL", quantity: 12, averageCost: 178, price: 205, dayChangePercent: 1.25 },
  { symbol: "AMD", quantity: 10, averageCost: 150, price: 138, dayChangePercent: -1.1 },
  { symbol: "MSFT", quantity: 6, averageCost: 385, price: 420, dayChangePercent: 0.55 },
  { symbol: "NVDA", quantity: 18, averageCost: 105, price: 132, dayChangePercent: 2.15 },
  { symbol: "VOO", quantity: 4, averageCost: 480, price: 515, dayChangePercent: 0.72 },
];
const PERIODS: Record<PerformanceRange, { duration: number; count: number; change: number }> = {
  "1D": { duration: 6.5 * 60 * 60 * 1000, count: 79, change: 0.0125 },
  "1W": { duration: 7 * 86400000, count: 61, change: 0.026 },
  "1M": { duration: 30 * 86400000, count: 91, change: 0.069 },
  "3M": { duration: 90 * 86400000, count: 91, change: 0.119 },
  "1Y": { duration: 365 * 86400000, count: 181, change: 0.205 },
  "5Y": { duration: 5 * 365 * 86400000, count: 251, change: 0.74 },
};

function series(start: number, end: number, duration: number, count: number, seed: number, asOf = SAMPLE_AT): PerformancePoint[] {
  const finalTime = Date.parse(asOf);
  return Array.from({ length: count }, (_, index) => {
    const progress = index / (count - 1);
    const wave = (Math.sin(progress * 25 + seed) * 0.014 + Math.sin(progress * 83 + seed) * 0.004) * Math.sin(progress * Math.PI);
    const value = start + (end - start) * progress + end * wave;
    return { at: new Date(finalTime - duration + duration * progress).toISOString(), value: Math.round(value * 10000) / 10000 };
  });
}

/** Synthetic examples only. This function is never used for a live account. */
export function demoPerformance(symbol = "AAPL", range: PerformanceRange = "1M", buyingPower = 1000, snapshot?: DemoPerformanceSnapshot): PerformanceData {
  const asOf = snapshot?.asOf ?? SAMPLE_AT;
  const cashBalance = snapshot?.buyingPower ?? buyingPower;
  const holdings: PerformanceHolding[] = (snapshot?.holdings ?? SAMPLE_POSITIONS).filter(row => row.quantity > 0).map(row => ({
    ...row, type: "long", priceAsOf: asOf,
    dayChangePercent: SAMPLE_POSITIONS.find(sample => sample.symbol === row.symbol)?.dayChangePercent ?? null,
    marketValue: row.quantity * row.price, costBasis: row.quantity * row.averageCost,
    unrealizedGain: row.quantity * (row.price - row.averageCost),
    unrealizedGainPercent: row.averageCost > 0 ? (row.price - row.averageCost) / row.averageCost * 100 : null,
  }));
  const selected = holdings.find(row => row.symbol === symbol) ?? holdings[0];
  const marketValue = holdings.reduce((sum, row) => sum + (row.marketValue ?? 0), 0);
  const costBasis = holdings.reduce((sum, row) => sum + (row.costBasis ?? 0), 0);
  const accountValue = marketValue + cashBalance;
  const period = PERIODS[range], seed = holdings.indexOf(selected) + 1;
  const changeRatio = range === "1D" ? (selected?.dayChangePercent ?? 0) / 100 : period.change * (selected?.symbol === "AMD" ? -0.45 : 0.8 + seed * 0.13);
  const endPrice = selected?.price ?? 0, startPrice = endPrice / (1 + changeRatio);
  const portfolioPoints = series(accountValue * 0.79, accountValue, 365 * 86400000, 366, 4, asOf);
  return {
    accountLabel: "Sample account", currency: "USD", asOf, accountValue, accountAvailable: true, holdingsAvailable: true,
    buyingPower: cashBalance, cashBuyingPower: cashBalance, holdings,
    equitySummary: { marketValue, costBasis, unrealizedGain: marketValue - costBasis, unrealizedGainPercent: costBasis > 0 ? (marketValue - costBasis) / costBasis * 100 : null, pricedCount: holdings.length, totalCount: holdings.length, complete: true },
    portfolioHistory: {
      kind: "account_value_observations", points: portfolioPoints, startedAt: portfolioPoints[0].at,
      notice: "Synthetic account history ending at your current demo holdings and cash. It is not a history of your simulated trades or real market values.",
    },
    stockHistory: selected && endPrice > 0 ? {
      symbol: selected.symbol, range, interval: range === "1D" ? "5minute" : "sample",
      kind: "split_adjusted_price", points: series(startPrice, endPrice, period.duration, period.count, seed, asOf),
      startPrice, endPrice, change: endPrice - startPrice, changePercent: changeRatio * 100,
      available: true, notice: "Synthetic price history for the demo. Values are examples, not market quotes.",
    } : null,
    warnings: [],
  };
}
