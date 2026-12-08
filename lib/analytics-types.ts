export type AnalyticsRange = '1W' | '1M' | '3M' | '1Y' | 'ALL';
export type AnalyticsPoint = { at: string; value: number };
export type ObservedReturn = {
  available: boolean; returnPercent: number | null; investmentGain: number | null;
  netFlows: number | null; weightedCapital: number | null; startAt: string | null;
  endAt: string | null; method: string; reason: string;
};
export type CashFlowRecord = { id: string; type: 'deposit' | 'withdrawal'; amount: number; at: string; note: string; inPeriod?: boolean };
export type AnalyticsBasket = {
  id: string; name: string; marketValue: number | null; unrealizedGain: number | null;
  realizedGain: number | null; points: AnalyticsPoint[]; returnPoints: AnalyticsPoint[];
  trackingStartedAt: string | null; trackingNotice: string; performance: ObservedReturn;
};
export type AnalyticsData = {
  asOf: string; accountLabel: string; range: AnalyticsRange;
  window: { startAt: string | null; endAt: string | null }; flowRevision: number;
  account: { points: AnalyticsPoint[]; returnPoints: AnalyticsPoint[]; flows: CashFlowRecord[]; performance: ObservedReturn; flowsConfirmed: boolean };
  baskets: AnalyticsBasket[];
  exposure: { symbol: string; quantity: number | null; marketValue: number | null; weight: number | null; baskets: { id: string; name: string; quantity: number | null }[] }[];
  exposureValue: number | null; exposureComplete: boolean;
  realized: { available: boolean; total: number | null; rows: { id: string; symbol: string; at: string; realizedGain: number }[]; currency: string | null; notice: string; startAt: string | null; endAt: string | null };
  benchmark: { symbol: string | null; available: boolean; points: AnalyticsPoint[]; changePercent: number | null; startAt: string | null; endAt: string | null; notice: string };
  warnings: string[];
};
export type AnalyticsInput = { accountNumber: string; range: AnalyticsRange; benchmark?: string | null; flowsConfirmed?: boolean; confirmationWindow?: { startAt: string; endAt: string }; confirmationRevision?: number };
