import { buildAnalytics, restoreAnalyticsState } from './portfolio-analytics.mjs';
import { DEMO_TRACKED_ACCOUNT, type TrackedDemo } from './tracked-demo';
import type { AnalyticsData, AnalyticsRange } from './analytics-types';

export const ANALYTICS_DEMO_ACCOUNT = DEMO_TRACKED_ACCOUNT;
const day = 86_400_000;

export function initialAnalyticsDemoState(now = Date.now()) {
  return restoreAnalyticsState({ version: 1, revision: 1, accounts: { [ANALYTICS_DEMO_ACCOUNT]: [{ id: 'sample-deposit-1', type: 'deposit', amount: 500, at: new Date(now - 15 * day).toISOString(), note: 'Illustrative contribution' }] } });
}

/** Only used by the explicitly labeled, local demo. Never backfills live history. */
export function demoAnalytics(range: AnalyticsRange, benchmark: string | null, state: ReturnType<typeof initialAnalyticsDemoState>, session: TrackedDemo, now: number): AnalyticsData {
  const at = (days: number) => new Date(now - days * day).toISOString();
  const snapshot = session.book.snapshot(DEMO_TRACKED_ACCOUNT, session.holdings);
  const currentValue = session.holdings.reduce((sum, holding) => sum + holding.quantity * holding.price, 0) + session.buyingPower;
  const baseline = currentValue - 656;
  const history = [30, 25, 20, 15, 10, 5, 0].map((days, index) => ({ at: at(days), value: [baseline, baseline + 80, baseline + 35, baseline + 590, baseline + 545, baseline + 615, currentValue][index] }));
  const result = buildAnalytics({ accountNumber: ANALYTICS_DEMO_ACCOUNT, accountLabel: 'Illustrative account', history, basketSnapshot: snapshot, analyticsState: state, range, flowsConfirmed: true, now }) as AnalyticsData;
  result.realized = { available: true, total: 42.5, rows: [{ id: 'sample-trade', symbol: 'AAPL', at: at(5), realizedGain: 42.5 }], currency: 'USD', startAt: result.window.startAt, endAt: result.window.endAt, notice: 'Illustrative realized result for a completed sample trade. No order was placed.' };
  if (benchmark && result.account.points.length >= 2) {
    const prices = result.account.points.map((point, index, rows) => ({ at: point.at, value: index / (rows.length - 1) * (benchmark === 'QQQ' ? 4.1 : benchmark === 'VTI' ? 2.9 : 3.4) + Math.sin(index * 1.5) * .2 }));
    result.benchmark = { symbol: benchmark, available: true, points: prices, changePercent: prices.at(-1)!.value, startAt: prices[0].at, endAt: prices.at(-1)!.at, notice: 'Synthetic benchmark prices for the demo. This is not historical market data.' };
  }
  return result;
}
