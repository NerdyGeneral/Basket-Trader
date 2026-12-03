import test from 'node:test';
import assert from 'node:assert/strict';
import { BrokerService } from '../local/broker-service.mjs';
import { normalizePriceHistory, priceWindow, recordPortfolioObservation, restorePerformanceHistory } from '../lib/performance-service.mjs';

const ACCOUNT = 'PRIVATE-ACCOUNT-1234';
const NOW = Date.parse('2026-11-10T16:00:00Z');
const DAY = 86_400_000;
const portfolio = () => ({ currency: 'USD', total_value: '1400.00', equity_value: '850', cash: '200', options_value: '350', buying_power: { display_currency: 'USD', buying_power: '200', unleveraged_buying_power: '200' } });
const position = (symbol, quantity, average) => ({ symbol, quantity, average_buy_price: average, type: 'long', shares_available_for_sells: quantity });
const quote = (symbol, price, at = NOW) => ({ symbol, state: 'active', has_traded: true, last_trade_price: price, venue_last_trade_time: new Date(at).toISOString(), last_non_reg_trade_price: null, venue_last_non_reg_trade_time: null, adjusted_previous_close: '100', previous_close: '200' });
const bar = (at, open, close, rest = {}) => ({ begins_at: at, open_price: open, close_price: close, high_price: close, low_price: open, volume: 10, session: 'reg', ...rest });

function harness(options = {}) {
  let clock = NOW;
  const calls = [], saved = [];
  const state = { portfolio: portfolio(), positions: [position('MSFT', '1', '500'), position('AAPL', '2', '100'), position('ZERO', '0', '1')], prices: { AAPL: '150', MSFT: '550' }, ...options.state };
  const mcp = {
    connected: () => true,
    getToolSchema: name => options.historyUnavailable && name === 'get_equity_historicals' ? null : {},
    async callTool(name, args) {
      calls.push({ name, args: structuredClone(args) });
      if (options.fail?.includes(name)) throw new Error('Fixture broker read failed');
      if (name === 'get_accounts') return { data: { accounts: [{ account_number: ACCOUNT, nickname: 'Brokerage', brokerage_account_type: 'individual', type: 'cash', agentic_allowed: false, state: 'active' }] } };
      if (name === 'get_portfolio') return { data: structuredClone(state.portfolio) };
      if (name === 'get_equity_positions') return { data: { positions: structuredClone(state.positions), next: '' } };
      if (name === 'get_equity_quotes') return { data: { results: options.quotes ? options.quotes(args.symbols, clock) : args.symbols.map(symbol => ({ symbol, quote: quote(symbol, state.prices[symbol] ?? '100', clock) })) } };
      if (name === 'get_equity_historicals') return { data: { results: args.symbols.map(symbol => ({ symbol, bounds: args.bounds, interval: args.interval, bars: [bar('2026-11-03T15:00:00Z', '100', '105'), bar('2026-11-10T15:00:00Z', '107', '110')] })) } };
      throw new Error(`Unexpected or mutating tool: ${name}`);
    },
  };
  const service = new BrokerService({ mcp, now: () => clock, initialPerformanceHistory: options.initialPerformanceHistory, persistState: async data => saved.push(structuredClone(data)) });
  return { service, state, calls, saved, advance: ms => { clock += ms; }, input: overrides => ({ accountNumber: ACCOUNT, range: '1M', ...overrides }) };
}

test('performance covers all held equities, keeps account value separate, and selects a deterministic held symbol', async () => {
  const h = harness();
  const result = await h.service.performance(h.input());
  assert.equal(result.accountValue, 1400);
  assert.deepEqual(result.holdings.map(row => row.symbol), ['AAPL', 'MSFT']);
  assert.deepEqual(result.equitySummary, { marketValue: 850, costBasis: 700, unrealizedGain: 150, unrealizedGainPercent: 150 / 700 * 100, pricedCount: 2, totalCount: 2, complete: true });
  assert.equal(result.holdings[0].unrealizedGain, 100);
  assert.equal(result.holdings[0].unrealizedGainPercent, 50);
  assert.equal(result.holdings[0].dayChangePercent, 50, 'daily price change must use adjusted close, not raw split-affected close');
  assert.equal(result.stockHistory.symbol, 'AAPL');
  assert.equal(result.stockHistory.change, 10, 'chart change uses first bar open, not first bar close');
  assert.ok(Math.abs(result.stockHistory.changePercent - 10) < 1e-10);
  assert.deepEqual(result.portfolioHistory.points, [{ at: new Date(NOW).toISOString(), value: 1400 }]);
  assert.match(result.portfolioHistory.notice, /Deposits, withdrawals/);
  assert.equal(JSON.stringify(result).includes(ACCOUNT), false);
  assert.ok(h.calls.every(call => call.name.startsWith('get_')));
});

test('unknown basis, non-long positions and invalid numbers remain unavailable instead of zero', async () => {
  const h = harness({ state: { positions: [position('AAPL', '2', null), { ...position('MSFT', '-1', '500'), type: 'short' }, position('BROKEN', true, '')] } });
  const result = await h.service.performance(h.input());
  assert.equal(result.holdings.find(row => row.symbol === 'AAPL').unrealizedGain, null);
  assert.equal(result.holdings.find(row => row.symbol === 'MSFT').marketValue, -550);
  assert.equal(result.holdings.find(row => row.symbol === 'MSFT').unrealizedGain, null);
  assert.equal(result.holdings.find(row => row.symbol === 'BROKEN').quantity, null);
  assert.equal(result.equitySummary.complete, false);
  assert.equal(result.equitySummary.marketValue, null);
  assert.equal(result.equitySummary.unrealizedGain, null);
});

test('a reported zero cost basis and zero account balance are retained, with percentage return unavailable', async () => {
  const h = harness({ state: { portfolio: { ...portfolio(), total_value: '0', cash: '0' }, positions: [position('AAPL', '2', '0')] } });
  const result = await h.service.performance(h.input());
  assert.equal(result.accountValue, 0);
  assert.equal(result.portfolioHistory.points[0].value, 0);
  assert.equal(result.holdings[0].costBasis, 0);
  assert.equal(result.holdings[0].unrealizedGain, 300);
  assert.equal(result.holdings[0].unrealizedGainPercent, null);
  assert.equal(result.equitySummary.unrealizedGainPercent, null);
});

test('overflowed provider arithmetic is unavailable and cannot be marked complete', async () => {
  const huge = `1${'0'.repeat(200)}`;
  const h = harness({ state: { positions: [position('AAPL', huge, '1')], prices: { AAPL: huge } } });
  const result = await h.service.performance(h.input());
  assert.equal(result.holdings[0].marketValue, null);
  assert.equal(result.holdings[0].unrealizedGain, null);
  assert.equal(result.equitySummary.marketValue, null);
  assert.equal(result.equitySummary.complete, false);
  assert.equal(JSON.stringify(result).includes('Infinity'), false);
  const aggregate = harness({ state: { positions: [position('AAPL', '1', '1'), position('MSFT', '1', '1')], prices: { AAPL: `1${'0'.repeat(308)}`, MSFT: `1${'0'.repeat(308)}` } } });
  assert.equal((await aggregate.service.performance(aggregate.input())).equitySummary.complete, false);
});

test('missing quote, conflicting quote, future timestamp and mismatched symbol never become current valuations', async () => {
  for (const makeQuotes of [
    () => [],
    symbols => symbols.flatMap(symbol => [{ symbol, quote: quote(symbol, '100') }, { symbol, quote: quote(symbol, '101') }]),
    symbols => symbols.map(symbol => ({ symbol, quote: quote(symbol, '100', NOW + 60_000) })),
    symbols => symbols.map(symbol => ({ symbol, quote: quote('WRONG', '100') })),
  ]) {
    const h = harness({ quotes: makeQuotes });
    const result = await h.service.performance(h.input());
    assert.equal(result.holdings[0].price, null);
    assert.equal(result.holdings[0].priceAsOf, null);
    assert.equal(result.holdings[0].dayChangePercent, null);
    assert.equal(result.equitySummary.marketValue, null);
    assert.equal(result.equitySummary.complete, false);
    assert.equal(result.accountValue, 1400);
  }
});

test('quote and historical failures preserve account metrics and recorded history', async () => {
  const initialPerformanceHistory = { [ACCOUNT]: { startedAt: new Date(NOW - DAY).toISOString(), points: [{ at: new Date(NOW - DAY).toISOString(), value: 1300 }] } };
  const h = harness({ initialPerformanceHistory, fail: ['get_equity_quotes', 'get_equity_historicals'] });
  const result = await h.service.performance(h.input());
  assert.equal(result.accountValue, 1400);
  assert.equal(result.portfolioHistory.points.length, 2);
  assert.equal(result.portfolioHistory.points[0].value, 1300);
  assert.equal(result.stockHistory.available, false);
  assert.deepEqual(result.stockHistory.points, []);
  assert.equal(result.equitySummary.complete, false);
  assert.ok(result.warnings.length);
});

test('missing historical tool does not call a guessed endpoint and does not discard holding metrics', async () => {
  const h = harness({ historyUnavailable: true });
  const result = await h.service.performance(h.input());
  assert.equal(result.stockHistory.available, false);
  assert.equal(result.equitySummary.unrealizedGain, 150);
  assert.equal(h.calls.some(call => call.name === 'get_equity_historicals'), false);
});

test('account-value read failure preserves prior observations and does not invent a portfolio value from stocks', async () => {
  const initialPerformanceHistory = { [ACCOUNT]: { points: [{ at: new Date(NOW - DAY).toISOString(), value: 1300 }] } };
  const h = harness({ initialPerformanceHistory, fail: ['get_portfolio'] });
  const result = await h.service.performance(h.input());
  assert.equal(result.accountAvailable, false);
  assert.equal(result.accountValue, null);
  assert.equal(result.equitySummary.marketValue, 850);
  assert.deepEqual(result.portfolioHistory.points, initialPerformanceHistory[ACCOUNT].points);
  assert.equal(h.saved.length, 0);
});

test('unavailable holdings differ from an empty account, and read-only accounts can view performance', async () => {
  const unavailable = harness({ fail: ['get_equity_positions'] });
  const a = await unavailable.service.performance(unavailable.input());
  assert.equal(a.holdingsAvailable, false);
  assert.equal(a.equitySummary.marketValue, null);
  assert.equal(a.equitySummary.complete, false);
  assert.equal(a.accountValue, 1400);
  const empty = harness({ state: { positions: [] } });
  const b = await empty.service.performance(empty.input());
  assert.equal(b.holdingsAvailable, true);
  assert.equal(b.equitySummary.marketValue, 0);
  assert.equal(b.equitySummary.complete, true);
  assert.equal(b.stockHistory, null);
  assert.equal(empty.calls.some(call => call.name.includes('quote') || call.name.includes('historical')), false);
});

test('quotes are batched at twenty symbols and only the selected held stock requests history', async () => {
  const symbols = Array.from({ length: 25 }, (_, index) => `SYM${index}`);
  const h = harness({ state: { positions: symbols.map(symbol => position(symbol, '1', '50')) } });
  const result = await h.service.performance(h.input({ symbol: 'SYM24', range: '5Y' }));
  assert.equal(result.holdings.length, 25);
  assert.deepEqual(h.calls.filter(call => call.name === 'get_equity_quotes').map(call => call.args.symbols.length), [20, 5]);
  const histories = h.calls.filter(call => call.name === 'get_equity_historicals');
  assert.equal(histories.length, 1);
  assert.deepEqual(histories[0].args.symbols, ['SYM24']);
  assert.equal(histories[0].args.adjustment_type, 'split');
  assert.equal(histories[0].args.bounds, 'regular');
  assert.equal(histories[0].args.interval, 'week');
});

test('invalid range, non-held symbol and inaccessible account cannot escape validation', async () => {
  const h = harness();
  await assert.rejects(h.service.performance(h.input({ range: '100Y' })), /supported chart range/);
  assert.equal(h.calls.length, 0);
  await assert.rejects(h.service.performance(h.input({ symbol: 'OUTSIDE' })), /not a current holding/);
  await assert.rejects(h.service.performance(h.input({ accountNumber: 'SOMEONE-ELSE' })), /not available/);
  assert.equal(h.calls.some(call => call.name === 'get_equity_historicals'), false);
});

test('historical normalization sorts real bars, rejects ambiguous duplicates, ignores gap fills and retains timestamp gaps', () => {
  const window = priceWindow('1M', NOW);
  const data = { results: [{ symbol: 'AAPL', bounds: 'regular', interval: 'day', bars: [
    bar('2026-11-10T15:00:00Z', '107', '110'),
    bar('2026-11-03T15:00:00Z', '100', '105'),
    bar('2026-11-03T15:00:00Z', '100', '105'),
    bar('2026-11-04T15:00:00Z', '105', '105', { interpolated: true }),
    bar('2026-11-05T15:00:00Z', '106', '107'),
    bar('2026-11-05T15:00:00Z', '106', '108'),
    bar('2026-11-11T15:00:00Z', '200', '300'),
    bar('2026-11-06T15:00:00Z', null, '109'),
    bar('2026-11-09T13:00:00Z', '108', '109', { session: 'pre' }),
  ] }] };
  const result = normalizePriceHistory(data, 'AAPL', '1M', window);
  assert.deepEqual(result.points, [{ at: '2026-11-03T15:00:00.000Z', value: 105 }, { at: '2026-11-10T15:00:00.000Z', value: 110 }]);
  assert.equal(result.startPrice, 100);
  assert.equal(result.endPrice, 110);
  assert.match(result.notice, /omitted/);
});

test('one-day chart chooses the latest New York regular session on a weekend', () => {
  const sunday = Date.parse('2026-11-08T16:00:00Z');
  const window = priceWindow('1D', sunday);
  const result = normalizePriceHistory({ results: [{ symbol: 'AAPL', bounds: 'regular', interval: '5minute', bars: [
    bar('2026-11-05T20:55:00Z', '90', '95'),
    bar('2026-11-06T14:30:00Z', '100', '101'),
    bar('2026-11-06T20:55:00Z', '109', '110'),
  ] }] }, 'AAPL', '1D', window);
  assert.equal(result.points.length, 2);
  assert.ok(result.points.every(point => point.at.startsWith('2026-11-06')));
  assert.equal(result.startPrice, 100);
  assert.match(result.notice, /latest available regular trading session/);
});

test('price windows clamp calendar months and historical mismatches stay unavailable', () => {
  assert.equal(priceWindow('1M', Date.parse('2026-03-31T16:00:00Z')).start_time, '2026-02-28T16:00:00.000Z');
  assert.equal(priceWindow('5Y', Date.parse('2024-02-29T16:00:00Z')).start_time, '2019-02-28T16:00:00.000Z');
  for (const change of [{ bounds: 'extended' }, { interval: 'minute' }, { symbol: 'MSFT' }]) {
    const result = normalizePriceHistory({ results: [{ symbol: 'AAPL', bounds: 'regular', interval: 'day', bars: [bar('2026-11-03T15:00:00Z', '100', '105')], ...change }] }, 'AAPL', '1M', priceWindow('1M', NOW));
    assert.equal(result.available, false);
    assert.deepEqual(result.points, []);
  }
});

test('observation slots deduplicate refreshes and never treat missing values or currency as zero', () => {
  const first = recordPortfolioObservation({}, ACCOUNT, { currency: 'USD', total_value: '0' }, NOW);
  const second = recordPortfolioObservation(first.history, ACCOUNT, { currency: 'USD', total_value: '100' }, NOW + 5 * 60_000);
  assert.equal(second.history[ACCOUNT].points.length, 1);
  assert.equal(second.history[ACCOUNT].points[0].value, 100);
  assert.equal(second.history[ACCOUNT].startedAt, new Date(NOW).toISOString());
  const third = recordPortfolioObservation(second.history, ACCOUNT, { currency: 'USD', total_value: '110' }, NOW + 16 * 60_000);
  assert.equal(third.history[ACCOUNT].points.length, 2);
  for (const invalid of [{ total_value: '120' }, { currency: null, total_value: '120' }, { currency: 'EUR', total_value: '120' }, { currency: 'USD', total_value: null }, { currency: 'USD', total_value: '' }]) {
    const result = recordPortfolioObservation(third.history, ACCOUNT, invalid, NOW + 20 * 60_000);
    assert.equal(result.changed, false);
    assert.strictEqual(result.history, third.history);
  }
});

test('observation retention is bounded, older days are compacted, and future points are not displayed', () => {
  const points = Array.from({ length: 1000 }, (_, index) => ({ at: new Date(NOW - (1000 - index) * DAY).toISOString(), value: index }));
  points.push({ at: new Date(NOW - 3 * DAY + 1000).toISOString(), value: 9000 });
  points.push({ at: new Date(NOW + DAY).toISOString(), value: 999999 });
  const restored = restorePerformanceHistory({ [ACCOUNT]: { points } }, NOW);
  assert.equal(restored[ACCOUNT].points.length, 800);
  assert.equal(restored[ACCOUNT].points.some(point => point.value === 999999), false);
  assert.equal(restored[ACCOUNT].points.some(point => point.value === 9000), true);
  const accounts = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`ACCOUNT-${index}`, { points: [{ at: new Date(NOW - index * 1000).toISOString(), value: index }] }]));
  assert.equal(Object.keys(restorePerformanceHistory(accounts, NOW)).length, 10);
  assert.equal(Object.hasOwn(restorePerformanceHistory(accounts, NOW), 'ACCOUNT-10'), false);
});

test('balance and snapshot reads record history that survives service restoration without exposing private keys', async () => {
  const h = harness();
  await h.service.balances({ accountNumber: ACCOUNT });
  h.advance(16 * 60_000);
  await h.service.snapshot({ accountNumber: ACCOUNT, symbols: ['AAPL'] });
  const stored = h.service.exportState();
  assert.equal(stored.performanceHistory[ACCOUNT].points.length, 2);
  const restored = harness({ initialPerformanceHistory: stored.performanceHistory });
  // This harness clock predates the second point, so restore correctly omits it.
  assert.equal(restored.service.exportState().performanceHistory[ACCOUNT].points.length, 1);
  assert.equal(h.saved.at(-1).performanceHistory[ACCOUNT].points.length, 2);
});
