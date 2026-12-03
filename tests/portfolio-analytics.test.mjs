import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAnalytics, calculateObservedReturn, cleanObservations, collectAnalytics, recordCashFlow, removeCashFlow, restoreAnalyticsState } from '../lib/portfolio-analytics.mjs';

const NOW = Date.parse('2026-11-10T21:00:00.000Z'), DAY = 86_400_000;
const A = 'PRIVATE-ACCOUNT-1234', B = 'PRIVATE-ACCOUNT-5678';
const at = offset => new Date(NOW - offset * DAY).toISOString();
const points = [{ at: at(10), value: 1000 }, { at: at(0), value: 1700 }];
const input = (overrides = {}) => ({ accountNumber: A, id: 'flow-request-1234', expectedRevision: 0, type: 'deposit', amount: 500, at: at(5), note: 'Completed transfer', ...overrides });

test('recording a cash flow is immutable, account scoped, and idempotent by stable request id', () => {
  const empty = restoreAnalyticsState();
  const saved = recordCashFlow(empty, input(), NOW);
  assert.equal(saved.revision, 1);
  assert.deepEqual(empty.accounts, {});
  assert.equal(saved.accounts[A][0].amount, 500);
  assert.equal(saved.accounts[B], undefined);
  assert.deepEqual(recordCashFlow(saved, input(), NOW), saved);
  assert.throws(() => recordCashFlow(saved, input({ amount: 501, expectedRevision: 1 }), NOW), { status: 409 });
  assert.throws(() => recordCashFlow(saved, input({ accountNumber: B, expectedRevision: 1 }), NOW), { status: 409 });
});

test('cash-flow revisions prevent stale-tab changes and require numeric versions', () => {
  const saved = recordCashFlow(undefined, input(), NOW);
  for (const expectedRevision of [undefined, '1', -1, .5, NaN]) assert.throws(() => recordCashFlow(saved, input({ id: 'another-request', expectedRevision }), NOW), { status: 409 });
  assert.throws(() => recordCashFlow(saved, input({ id: 'another-request', expectedRevision: 0 }), NOW), { status: 409 });
  assert.equal(recordCashFlow(saved, input({ id: 'another-request', expectedRevision: 1 }), NOW).revision, 2);
});

test('cash-flow amounts, timestamps, notes, and account identifiers are bounded', () => {
  for (const amount of [0, -1, .001, 100_000_001, Infinity, '500', true]) assert.throws(() => recordCashFlow(undefined, input({ amount }), NOW), { status: 400 });
  for (const time of ['2026-11-10', 'not-a-date', new Date(NOW + 1).toISOString()]) assert.throws(() => recordCashFlow(undefined, input({ at: time }), NOW), { status: 400 });
  for (const accountNumber of ['__proto__', 'constructor', '', 'x\ny', 'x'.repeat(81)]) assert.throws(() => recordCashFlow(undefined, input({ accountNumber }), NOW), { status: 400 });
  for (const note of ['x'.repeat(161), 'x\ny']) assert.throws(() => recordCashFlow(undefined, input({ note }), NOW), { status: 400 });
});

test('removing a record requires explicit confirmation, matching account, and current revision', () => {
  const saved = recordCashFlow(undefined, input(), NOW);
  assert.throws(() => removeCashFlow(saved, { accountNumber: A, id: input().id, expectedRevision: 1 }), { status: 400 });
  assert.throws(() => removeCashFlow(saved, { accountNumber: B, id: input().id, expectedRevision: 1, confirm: true }), { status: 404 });
  assert.throws(() => removeCashFlow(saved, { accountNumber: A, id: input().id, expectedRevision: 0, confirm: true }), { status: 409 });
  const next = removeCashFlow(saved, { accountNumber: A, id: input().id, expectedRevision: 1, confirm: true });
  assert.deepEqual(next.accounts[A], []);
  assert.equal(next.revision, 2);
  assert.equal(saved.accounts[A].length, 1);
});

test('malformed saved records fail closed instead of silently erasing cash flows', () => {
  for (const state of [{}, { version: 1, revision: 0, accounts: [] }, { version: 1, revision: -1, accounts: {} }, { version: 1, revision: 1, accounts: { [A]: [{ ...input(), amount: -1 }] } }]) assert.throws(() => restoreAnalyticsState(state), { status: 503 });
  const state = recordCashFlow(undefined, input(), NOW);
  state.accounts[B] = structuredClone(state.accounts[A]);
  assert.throws(() => restoreAnalyticsState(state), { status: 503 });
});

test('cash-flow storage limits reject a new record without mutating existing state', () => {
  const state = { version: 1, revision: 300, accounts: { [A]: Array.from({ length: 300 }, (_, i) => ({ id: `request-${String(i).padStart(5, '0')}`, type: 'deposit', amount: 1, at: at(5), note: '' })) } };
  assert.throws(() => recordCashFlow(state, input({ expectedRevision: 300 }), NOW), { status: 422 });
  assert.equal(state.accounts[A].length, 300);
});

test('a deposit alone is never investment profit', () => {
  const result = calculateObservedReturn([{ at: at(10), value: 1000 }, { at: at(0), value: 1500 }], [input()], { confirmedComplete: true, now: NOW });
  assert.equal(result.available, true);
  assert.equal(result.investmentGain, 0);
  assert.equal(result.netFlows, 500);
  assert.equal(result.returnPercent, 0);
});

test('Modified Dietz weights contributions by time and does not annualize the estimate', () => {
  const result = calculateObservedReturn(points, [input()], { confirmedComplete: true, now: NOW });
  assert.equal(result.investmentGain, 200);
  assert.equal(result.weightedCapital, 1250);
  assert.equal(result.returnPercent, 16);
  assert.equal(result.method, 'modified_dietz_estimate');
});

test('withdrawals reduce time-weighted capital and are not mistaken for investment loss', () => {
  const result = calculateObservedReturn([{ at: at(10), value: 1000 }, { at: at(0), value: 550 }], [input({ type: 'withdrawal' })], { confirmedComplete: true, now: NOW });
  assert.equal(result.netFlows, -500);
  assert.equal(result.investmentGain, 50);
  assert.equal(result.weightedCapital, 750);
  assert.ok(Math.abs(result.returnPercent - 50 / 750 * 100) < 1e-10);
});

test('endpoint cash flows use a documented start-after, end-inclusive convention', () => {
  const data = [{ at: at(10), value: 1000 }, { at: at(0), value: 1500 }];
  const result = calculateObservedReturn(data, [input({ id: 'at-start', at: at(10), amount: 1000 }), input({ id: 'at-end00', at: at(0) })], { confirmedComplete: true, now: NOW });
  assert.equal(result.netFlows, 500);
  assert.equal(result.weightedCapital, 1000);
  assert.equal(result.returnPercent, 0);
});

test('unconfirmed, incomplete, duplicate, and nonpositive-capital periods remain unavailable', () => {
  assert.equal(calculateObservedReturn(points, [], { now: NOW }).available, false);
  assert.equal(calculateObservedReturn([points[0]], [], { confirmedComplete: true, now: NOW }).available, false);
  assert.equal(calculateObservedReturn(points, [input(), input()], { confirmedComplete: true, now: NOW }).available, false);
  const zero = calculateObservedReturn([{ at: at(10), value: 0 }, { at: at(0), value: 0 }], [], { confirmedComplete: true, now: NOW });
  assert.equal(zero.available, false);
  assert.equal(zero.returnPercent, null);
  assert.match(zero.reason, /positive/);
  assert.equal(calculateObservedReturn(points, [{ at: at(5), amount: null }], { confirmedComplete: true, now: NOW }).available, false);
});

test('invalid or conflicting observations are not fabricated and arithmetic overflow is unavailable', () => {
  const rows = [...points, { at: at(0), value: 1701 }, { at: at(-1), value: 10000 }, { at: at(2), value: false }];
  assert.deepEqual(cleanObservations(rows, NOW), [points[0]]);
  const result = calculateObservedReturn([{ at: at(10), value: -1e308 }, { at: at(0), value: 1e308 }], [], { confirmedComplete: true, now: NOW });
  assert.equal(result.available, false);
  assert.equal(result.returnPercent, null);
});

test('analytics only uses selected-account flows and basket tracking since its current baseline', () => {
  let state = recordCashFlow(undefined, input(), NOW);
  state = recordCashFlow(state, input({ accountNumber: B, id: 'another-account', expectedRevision: 1, amount: 2000 }), NOW);
  const data = buildAnalytics({ accountNumber: A, history: { points }, analyticsState: state, range: 'ALL', flowsConfirmed: true, now: NOW, basketSnapshot: { baskets: [{ id: 'basket-1', name: 'Growth', accountNumber: A, marketValue: 1100, realizedGain: 0, unrealizedGain: 100, history: [{ at: at(20), value: 50000 }, { at: at(10), value: 1000 }, { at: at(0), value: 1100 }], trackingStartedAt: at(10), flows: [], flowsComplete: true }] } });
  assert.equal(data.account.performance.returnPercent, 16);
  assert.equal(data.account.flows.length, 1);
  assert.equal(data.baskets[0].points.length, 2);
  assert.equal(data.baskets[0].performance.returnPercent, 10);
  assert.equal(JSON.stringify(data).includes(A), false);
  assert.equal(JSON.stringify(data).includes(B), false);
});

test('unknown basket flow coverage disables returns and missing exposure prices remain unknown', () => {
  const result = buildAnalytics({ accountNumber: A, history: points, now: NOW, basketSnapshot: { baskets: [{ id: 'basket', name: 'Basket', history: points, flows: [], flowsComplete: false }], exposure: [{ symbol: 'AAPL', quantity: 5, marketValue: 1000, baskets: [] }, { symbol: 'MSFT', quantity: 1, marketValue: null, baskets: [] }] } });
  assert.equal(result.baskets[0].performance.available, false);
  assert.equal(result.exposureComplete, false);
  assert.equal(result.exposureValue, null);
  assert.equal(result.exposure[0].weight, null);
});

function harness({ schemas = {}, responses = {} } = {}) {
  const calls = [];
  const mcp = { getToolSchema: name => schemas[name] ?? null, async callTool(name, args) { calls.push({ name, args }); if (!(name in responses)) throw new Error('Unsupported read'); const value = responses[name]; if (value instanceof Error) throw value; return { data: typeof value === 'function' ? value(args) : value }; } };
  return { calls, run: input => collectAnalytics({ mcp, getAccount: async accountNumber => { assert.equal(accountNumber, A); return { nickname: 'Account' }; }, getHistory: () => ({ [A]: { points } }), getBasketSnapshot: async () => ({ baskets: [], exposure: [] }), analyticsState: restoreAnalyticsState(), now: () => NOW }, { accountNumber: A, range: '1M', flowsConfirmed: true, confirmationWindow: { startAt: points[0].at, endAt: points[1].at }, confirmationRevision: 0, ...input }) };
}
const datedSchema = { type: 'object', properties: { account_number: { type: 'string' }, start_time: { type: 'string' }, end_time: { type: 'string' } }, required: ['account_number', 'start_time', 'end_time'], additionalProperties: false };

test('absent optional provider tools do not prevent recorded analytics or trigger guessed reads', async () => {
  const h = harness();
  const data = await h.run({ benchmark: 'SPY' });
  assert.equal(data.account.performance.available, true);
  assert.equal(data.realized.available, false);
  assert.equal(data.benchmark.available, false);
  assert.deepEqual(h.calls, []);
});

test('unknown required provider arguments and missing date bounds never trigger unbounded calls', async () => {
  for (const schema of [{ ...datedSchema, required: [...datedSchema.required, 'unknown_scope'] }, { properties: { account_number: {} }, required: ['account_number'] }]) {
    const h = harness({ schemas: { get_realized_pnl: schema } });
    await h.run();
    assert.deepEqual(h.calls, []);
  }
});

test('realized totals use recognized USD provider values and never sum a partial page of trade details', async () => {
  const h = harness({ schemas: { get_realized_pnl: datedSchema, get_pnl_trade_history: datedSchema }, responses: { get_realized_pnl: { currency: 'USD', total_realized_pnl: '42.50' }, get_pnl_trade_history: { currency: 'USD', next: 'more', trades: [{ id: 'trade-1', symbol: 'AAPL', executed_at: at(2), realized_pnl: '5.00' }, { id: 'outside-period', symbol: 'AAPL', executed_at: at(20), realized_pnl: '1000.00' }] } } });
  const result = await h.run();
  assert.equal(result.realized.total, 42.5);
  assert.equal(result.realized.rows.length, 1);
  assert.match(result.realized.notice, /first page/);
  assert.ok(h.calls.every(call => call.name.startsWith('get_')));
  assert.equal(h.calls[0].args.account_number, A);
  assert.equal(h.calls[0].args.start_time, points[0].at);
});

test('realized results with unknown currency, mismatched account, or rejected response remain unavailable', async () => {
  for (const response of [{ total_realized_pnl: '42.50' }, { currency: 'EUR', total_realized_pnl: '42.50' }, { currency: 'USD', total_realized_pnl: '42.50', account_number: B }, { currency: 'USD', total_realized_pnl: '42.50', success: false }]) {
    const h = harness({ schemas: { get_realized_pnl: datedSchema }, responses: { get_realized_pnl: response } });
    const result = await h.run();
    assert.equal(result.realized.available, false);
    assert.equal(result.realized.total, null);
    assert.equal(result.account.points.length, 2);
  }
});

test('benchmark comparison uses actual matching bars, rebases close prices, and excludes dividends explicitly', async () => {
  const h = harness({ schemas: { get_equity_historicals: { properties: { symbols: {} }, required: ['symbols', 'start_time', 'end_time', 'interval', 'bounds', 'adjustment_type'] } }, responses: { get_equity_historicals: args => ({ results: [{ symbol: 'SPY', bounds: 'regular', interval: args.interval, bars: [{ begins_at: at(9), open_price: '90', close_price: '100', session: 'reg' }, { begins_at: at(1), open_price: '107', close_price: '110', session: 'reg' }, { begins_at: at(0), open_price: '110', close_price: '999', interpolated: true }] }] }) } });
  const result = await h.run({ benchmark: 'SPY' });
  assert.equal(result.benchmark.available, true);
  assert.ok(Math.abs(result.benchmark.changePercent - 10) < 1e-10);
  assert.equal(result.benchmark.points[0].value, 0);
  assert.equal(result.benchmark.points.length, 2);
  assert.match(result.benchmark.notice, /excluding dividends/);
  assert.match(result.benchmark.notice, /no excess-return/);
  assert.equal(h.calls[0].args.start_time, points[0].at);
});

test('invalid analytics inputs fail before any provider read', async () => {
  const h = harness();
  for (const input of [{ benchmark: 'BAD/TICKER' }, { range: '10Y' }, { flowsConfirmed: 'yes' }, { accountNumber: '__proto__' }]) await assert.rejects(h.run(input), { status: 400 });
  assert.deepEqual(h.calls, []);
});

test('confirmation is bound to the displayed readings, not the newest snapshot taken during the request', async () => {
  const history = [{ at: at(10), value: 1000 }, { at: at(1), value: 1100 }];
  const result = await collectAnalytics({
    mcp: { getToolSchema: () => null }, getAccount: async () => ({}),
    getHistory: () => ({ [A]: { points: history } }),
    getBasketSnapshot: async () => { history.push({ at: at(0), value: 100000 }); return { baskets: [{ id: 'basket', history, flows: [], flowsComplete: true }] }; },
    analyticsState: restoreAnalyticsState(), now: () => NOW,
  }, { accountNumber: A, range: '1M', flowsConfirmed: true, confirmationWindow: { startAt: at(10), endAt: at(1) }, confirmationRevision: 0 });
  assert.equal(result.account.points.length, 2);
  assert.equal(result.account.performance.returnPercent, 10);
  assert.equal(result.window.endAt, at(1));
  assert.equal(result.baskets[0].points.length, 2);
});

test('unseen or invalid confirmation windows cannot authorize returns', async () => {
  const h = harness();
  for (const confirmationWindow of [null, undefined, {}, { startAt: at(1), endAt: at(10) }]) await assert.rejects(h.run({ confirmationWindow }), { status: 400 });
  await assert.rejects(h.run({ confirmationWindow: { startAt: at(9), endAt: at(0) } }), { status: 409 });
  await assert.rejects(h.run({ range: '1W' }), { status: 409 });
});

test('overflowing exposure totals remain unavailable, without fabricated zero weights', () => {
  const data = buildAnalytics({ accountNumber: A, history: points, now: NOW, basketSnapshot: { exposure: [{ symbol: 'AAPL', marketValue: 1e308 }, { symbol: 'MSFT', marketValue: 1e308 }] } });
  assert.equal(data.exposureValue, null);
  assert.equal(data.exposureComplete, false);
  assert.ok(data.exposure.every(row => row.weight === null));
});

test('confirmation cannot silently calculate from changed or unseen cash-flow records', async () => {
  const h = harness();
  for (const confirmationRevision of [undefined, '0', 1, -1]) await assert.rejects(h.run({ confirmationRevision }), { status: 409 });
  assert.deepEqual(h.calls, []);
});
