import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AppError, BrokerService } from '../local/broker-service.mjs';

// Only fake broker tools are used. No credentials or external accounts are read.
const ACCOUNT = 'TRACKED-1234';
const position = (symbol, quantity, available = quantity) => ({ symbol, quantity: String(quantity), shares_available_for_sells: String(available), average_buy_price: '20.00' });
const mix = [{ symbol: 'AAPL', weight: 50 }, { symbol: 'MSFT', weight: 50 }];
function harness({ initial, state: inputState = {}, clock: initialClock = 1_800_000_000_000, service: serviceOptions = {} } = {}) {
  let clock = initialClock;
  const calls = [], saved = [];
  const state = { positions: [], prices: {}, buyingPower: '1000.00', cashBuyingPower: '1000.00', orders: {}, failPersistence: false, ...structuredClone(inputState) };
  const quote = symbol => ({ symbol, has_traded: true, state: 'active', ask_price: String(state.prices[symbol] ?? 100), bid_price: String(state.prices[symbol] ?? 100), last_trade_price: String(state.prices[symbol] ?? 100), last_non_reg_trade_price: null, venue_last_trade_time: new Date(clock).toISOString(), venue_last_non_reg_trade_time: null });
  const mcp = { connected: () => true, async callTool(name, args) {
    calls.push({ name, args: structuredClone(args) });
    switch (name) {
      case 'get_accounts': return { data: { accounts: [{ account_number: ACCOUNT, nickname: 'Tracked account', brokerage_account_type: 'individual', agentic_allowed: true, state: 'active', deactivated: false, permanently_deactivated: false, is_default: true, type: 'cash' }] } };
      case 'get_portfolio': return { data: { currency: 'USD', total_value: '10000.00', cash: '1000.00', buying_power: { buying_power: state.buyingPower, unleveraged_buying_power: state.cashBuyingPower, display_currency: 'USD' } } };
      case 'get_equity_positions': return { data: { positions: structuredClone(state.positions), next: '' } };
      case 'get_equity_quotes': return { data: { results: args.symbols.map(symbol => ({ symbol, quote: quote(symbol) })) } };
      case 'get_equity_tradability': return { data: { results: args.symbols.map(symbol => ({ symbol, tradeable: true, state: 'active', fractional_tradability: 'tradable', account_type_tradabilities: [{ account_type: 'individual', account_type_tradability: 'tradable' }] })) } };
      case 'review_equity_order': {
        const quoteData = quote(args.symbol);
        if (state.reviewBids?.[args.symbol] !== undefined) quoteData.bid_price = String(state.reviewBids[args.symbol]);
        return { data: { ...structuredClone(args), quote_data: quoteData, market_data_disclosure: 'Broker-supplied review disclosure.', order_checks: {} } };
      }
      case 'place_equity_order': {
        const order = { id: randomUUID(), symbol: args.symbol, side: args.side, state: 'queued', cumulative_quantity: '0.00000000', average_price: null };
        if (args.quantity !== undefined) order.quantity = args.quantity;
        state.orders[order.id] = order;
        return { data: { order: structuredClone(order) } };
      }
      case 'get_equity_orders': return { data: { orders: state.orders[args.order_id] ? [structuredClone(state.orders[args.order_id])] : [] } };
      default: throw new Error(`Unexpected fake broker tool: ${name}`);
    }
  } };
  const service = new BrokerService({ mcp, now: () => clock, ...serviceOptions,
    initialBatches: initial?.batches ?? [], initialReviews: initial?.reviews ?? [],
    initialBasketBook: initial?.basketBook, initialAnalyticsState: initial?.analyticsState,
    initialPerformanceHistory: initial?.performanceHistory ?? {},
    persistState: async value => { if (state.failPersistence) throw new Error('Simulated journal failure'); saved.push(structuredClone(value)); },
  });
  return { service, state, calls, saved, now: () => clock, advance: ms => { clock += ms; },
    places: () => calls.filter(call => call.name === 'place_equity_order'),
    restart: () => harness({ initial: saved.at(-1), state, clock, service: serviceOptions }),
  };
}
const revision = h => h.service.basketList().revision;
async function save(h, id = 'core', items = mix, extra = {}) {
  return h.service.editBaskets({ operation: 'save', expectedRevision: revision(h), basket: { id, name: id, items, accountNumber: ACCOUNT, ...extra } });
}
async function assign(h, basketId, symbol, quantity) {
  return h.service.assignBasket({ accountNumber: ACCOUNT, basketId, symbol, quantity, expectedRevision: revision(h) });
}
async function snapshot(h) { return h.service.basketSnapshot({ accountNumber: ACCOUNT }); }
async function review(h, extra = {}) {
  return h.service.review({ accountNumber: ACCOUNT, basketId: 'core', expectedBasketRevision: revision(h), action: 'buy', useMargin: false, budget: 200, ...extra });
}
async function submit(h, plan) { return h.service.submit({ reviewId: plan.reviewId, confirm: true }); }
async function refresh(h, batch) { return h.service.refresh({ batchId: batch.batchId, accountNumber: ACCOUNT }); }
function report(h, batch, patch, index = 0) { Object.assign(h.state.orders[batch.orders[index].orderId], patch); }

test('tracked templates, revisions, observations and ownership survive private-state restart', async () => {
  let h = harness({ state: { positions: [position('AAPL', 10)] } });
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  await assign(h, 'core', 'AAPL', 4);
  const before = await snapshot(h), savedRevision = before.revision;
  h.advance(60_000);
  await snapshot(h);
  assert.equal(revision(h), savedRevision, 'background observations do not invalidate edits');
  assert.equal(h.saved.at(-1).basketBook.revision, savedRevision);
  h = h.restart();
  const restored = await snapshot(h);
  assert.equal(restored.baskets[0].holdings[0].quantity, 4);
  assert.equal(restored.baskets[0].holdings[0].trackingBasis, 400);
  assert.equal(restored.unassigned[0].quantity, 6);
  assert.ok(restored.baskets[0].history.length >= 2);
  await assert.rejects(h.service.editBaskets({ operation: 'save', expectedRevision: savedRevision - 1, basket: { id: 'core', name: 'stale', items: mix } }), { status: 409 });
  assert.equal(h.service.basketList().baskets[0].name, 'core');
  assert.equal(h.places().length, 0);
});

test('failed persistence restores the previous template and ownership state', async () => {
  const h = harness({ state: { positions: [position('AAPL', 10)] } });
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  await assign(h, 'core', 'AAPL', 4);
  const before = h.service.book.exportState();
  h.state.failPersistence = true;
  await assert.rejects(save(h, 'core', [], { name: 'Unsaved change' }), /journal failure/);
  assert.deepEqual(h.service.book.exportState(), before);
  await assert.rejects(assign(h, 'core', 'AAPL', 5), /journal failure/);
  assert.deepEqual(h.service.book.exportState(), before);
  assert.equal(h.places().length, 0);
});

test('overlapping baskets retain distinct assigned shares and an explicit Unassigned remainder', async () => {
  const h = harness({ state: { positions: [position('AAPL', 10)] } });
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  await save(h, 'second', [{ symbol: 'AAPL', weight: 100 }]);
  await assign(h, 'core', 'AAPL', 4);
  await assign(h, 'second', 'AAPL', 3);
  const current = await snapshot(h), before = h.service.book.exportState();
  assert.deepEqual(current.baskets.map(b => b.holdings[0].quantity), [4, 3]);
  assert.equal(current.unassigned[0].quantity, 3);
  assert.equal(current.exposure[0].quantity, 10);
  assert.deepEqual(current.exposure[0].baskets.map(b => b.quantity), [4, 3]);
  await assert.rejects(assign(h, 'second', 'AAPL', 7), { status: 409 });
  assert.deepEqual(h.service.book.exportState(), before);
});

test('funding toward target uses server holdings and protects the requested cash reserve', async () => {
  const h = harness({ state: { positions: [position('AAPL', 6), position('MSFT', 4)], buyingPower: '300', cashBuyingPower: '300' } });
  await save(h);
  await assign(h, 'core', 'AAPL', 6);
  await assign(h, 'core', 'MSFT', 4);
  const plan = await review(h, { allocationMode: 'underweight', cashReserve: 100, items: [{ symbol: 'NVDA', weight: 100 }] });
  assert.equal(plan.total, 200);
  assert.deepEqual(plan.orders.map(row => [row.symbol, row.dollar_amount]), [['MSFT', '200.00']]);
  await assert.rejects(review(h, { allocationMode: 'underweight', budget: 201, cashReserve: 100 }), { status: 422 });
  h.state.cashBuyingPower = '299';
  await assert.rejects(submit(h, plan), /reserved amount/);
  assert.equal(h.places().length, 0);
});

test('a basket sale includes assigned securities after all target items have been removed', async () => {
  const h = harness({ state: { positions: [position('AAPL', 4), position('MSFT', 3)] } });
  await save(h);
  await assign(h, 'core', 'AAPL', 4);
  await assign(h, 'core', 'MSFT', 3);
  await save(h, 'core', []);
  const plan = await review(h, { action: 'sell', sellPercent: 50 });
  assert.deepEqual(plan.orders.map(row => [row.symbol, row.quantity]), [['AAPL', '2'], ['MSFT', '1.5']]);
  const batch = await submit(h, plan);
  assert.equal(batch.orders.length, 2);
  assert.equal(h.places().length, 2);
  assert.deepEqual(h.places().map(call => call.args.symbol), ['AAPL', 'MSFT']);
});

test('cash-target sales use fresh sellable shares and report the shortfall using broker review quotes', async () => {
  const h = harness({ state: { positions: [position('AAPL', 10), position('MSFT', 9)] } });
  await save(h);
  await save(h, 'second', [{ symbol: 'AAPL', weight: 100 }]);
  await assign(h, 'core', 'AAPL', 4);
  await assign(h, 'core', 'MSFT', 7);
  await assign(h, 'second', 'AAPL', 5);
  assert.equal((await snapshot(h)).baskets[0].holdings[0].availableQuantity, 4);

  h.state.positions[0] = position('AAPL', 10, 8);
  h.state.prices = { AAPL: 125, MSFT: 80 };
  h.state.reviewBids = { AAPL: 100, MSFT: 75 };
  const plan = await review(h, { action: 'sell', sellTarget: 1000, sellWeights: [
    { symbol: 'AAPL', weight: 60 }, { symbol: 'MSFT', weight: 40 },
  ] });
  assert.equal(plan.sellTarget, 1000);
  assert.deepEqual(plan.orders.map(row => [row.symbol, row.quantity, row.estimatedAmount]), [
    ['AAPL', '3', 300], ['MSFT', '5', 375],
  ], 'the available shares cap applies only to AAPL and the remaining target is not moved to MSFT');
  assert.equal(plan.total, 675);
  assert.ok(plan.warnings.some(warning => warning.includes('$325.00')));
  assert.equal(h.places().length, 0);

  await submit(h, plan);
  assert.deepEqual(h.places().map(({ args }) => [args.symbol, args.quantity]), [['AAPL', '3'], ['MSFT', '5']]);
});

test('cash-target sales reject unassigned symbols and mixed sale modes before broker review', async () => {
  const h = harness({ state: { positions: [position('AAPL', 10), position('MSFT', 9)] } });
  await save(h);
  await assign(h, 'core', 'AAPL', 4);
  const fields = { action: 'sell', sellTarget: 300 };
  await assert.rejects(review(h, { ...fields, sellWeights: [{ symbol: 'MSFT', weight: 100 }] }), AppError);
  await assert.rejects(review(h, { ...fields, sellWeights: [{ symbol: 'AAPL', weight: 100 }], sellPercent: 50 }), AppError);
  assert.equal(h.calls.filter(call => call.name === 'review_equity_order').length, 0);
  assert.equal(h.places().length, 0);
});

test('pending basket sales reserve owned shares even before the broker available balance updates', async () => {
  const h = harness({ state: { positions: [position('AAPL', 10)] } });
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  await save(h, 'second', [{ symbol: 'AAPL', weight: 100 }]);
  await assign(h, 'core', 'AAPL', 6);
  await assign(h, 'second', 'AAPL', 3);
  const batch = await submit(h, await review(h, { action: 'sell', sellPercent: 50 }));
  let current = await snapshot(h);
  assert.equal(current.baskets[0].holdings[0].availableQuantity, 3);
  assert.equal(current.baskets[0].pendingOrders, 1);
  await assert.rejects(assign(h, 'core', 'AAPL', 5), { status: 409 });
  await assert.rejects(h.service.reconcileBaskets({ accountNumber: ACCOUNT, expectedRevision: revision(h), allocations: { core: { AAPL: 6 }, second: { AAPL: 3 } }, confirm: true }), { status: 409 });
  h.state.positions = [position('AAPL', 10, 7)];
  current = await snapshot(h);
  assert.equal(current.baskets[0].holdings[0].availableQuantity, 3, 'a broker reservation is not subtracted from this basket twice');
  const next = await review(h, { action: 'sell', sellPercent: 100 });
  assert.equal(next.orders[0].quantity, '3');
  report(h, batch, { state: 'cancelled' });
  await refresh(h, batch);
  h.state.positions = [position('AAPL', 10)];
  assert.equal((await snapshot(h)).baskets[0].holdings[0].availableQuantity, 6);
});

test('cumulative partial fills update quantity and value exactly once across refresh and restart', async () => {
  let h = harness();
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  const batch = await submit(h, await review(h, { budget: 300 }));
  report(h, batch, { state: 'partially_filled', cumulative_quantity: '1.00000000', average_price: '100.00' });
  h.state.positions = [position('AAPL', 1)]; h.advance(60_000);
  await refresh(h, batch);
  const firstRevision = revision(h);
  await refresh(h, batch);
  assert.equal(revision(h), firstRevision);
  let current = await snapshot(h);
  assert.equal(current.baskets[0].holdings[0].quantity, 1);
  assert.equal(current.baskets[0].holdings[0].trackingBasis, 100);
  h = h.restart();
  report(h, batch, { state: 'filled', cumulative_quantity: '2.00000000', average_price: '110.00' });
  h.state.positions = [position('AAPL', 2)]; h.advance(60_000);
  await refresh(h, batch);
  current = await snapshot(h);
  assert.equal(current.baskets[0].holdings[0].quantity, 2);
  assert.equal(current.baskets[0].holdings[0].trackingBasis, 220);
  assert.equal(current.baskets[0].netContributions, 220);
  assert.deepEqual(current.baskets[0].flows.map(row => row.amount), [100, 120]);
  const restoredRevision = revision(h);
  h = h.restart();
  await refresh(h, batch);
  assert.equal(revision(h), restoredRevision);
  assert.equal(h.places().length, 0, 'refresh after restart never repeats order creation');
});

test('filled basket sales realize only the attributed tracking basis and leave other shares intact', async () => {
  const h = harness({ state: { positions: [position('AAPL', 8)] } });
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  await save(h, 'second', [{ symbol: 'AAPL', weight: 100 }]);
  await assign(h, 'core', 'AAPL', 5);
  await assign(h, 'second', 'AAPL', 3);
  h.state.prices.AAPL = 120;
  const batch = await submit(h, await review(h, { action: 'sell', sellPercent: 40 }));
  report(h, batch, { state: 'filled', cumulative_quantity: '2.00000000', average_price: '120.00' });
  h.state.positions = [position('AAPL', 6)]; h.advance(60_000);
  await refresh(h, batch);
  const current = await snapshot(h), core = current.baskets[0], other = current.baskets[1];
  assert.equal(core.holdings[0].quantity, 3);
  assert.equal(core.holdings[0].trackingBasis, 300);
  assert.equal(core.realizedGain, 40);
  assert.equal(core.netContributions, 260);
  assert.equal(other.holdings[0].quantity, 3);
  assert.equal(other.realizedGain, 0);
});

test('an ownership or allocation edit invalidates a reviewed order before dispatch', async () => {
  const h = harness();
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  const plan = await review(h);
  await save(h, 'core', [{ symbol: 'MSFT', weight: 100 }]);
  await assert.rejects(submit(h, plan), { status: 409 });
  assert.equal(h.places().length, 0);
});

test('external holding deficits stop trading and reviewed reconciliation restarts the baseline', async () => {
  const h = harness({ state: { positions: [position('AAPL', 10)] } });
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  await assign(h, 'core', 'AAPL', 8);
  h.state.positions = [position('AAPL', 5)];
  const current = await snapshot(h);
  assert.equal(current.issues[0].allocated, 8);
  assert.equal(current.issues[0].actual, 5);
  assert.equal(current.baskets[0].marketValue, null);
  await assert.rejects(review(h), { status: 409 });
  const input = { accountNumber: ACCOUNT, expectedRevision: revision(h), allocations: { core: { AAPL: 5 } } };
  await assert.rejects(h.service.reconcileBaskets(input), /confirm/);
  h.state.prices.AAPL = 110; h.advance(60_000);
  const reconciled = await h.service.reconcileBaskets({ ...input, confirm: true });
  assert.equal(reconciled.issues.length, 0);
  assert.equal(reconciled.baskets[0].holdings[0].quantity, 5);
  assert.equal(reconciled.baskets[0].holdings[0].trackingBasis, 550);
  assert.equal(reconciled.baskets[0].history.length, 1);
  assert.equal(reconciled.baskets[0].realizedGain, 0);
  assert.equal(h.places().length, 0);
});

test('a changed fill after accounting reconciliation reopens the trading gate instead of disappearing', async () => {
  const h = harness();
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  const batch = await submit(h, await review(h));
  report(h, batch, { state: 'filled', cumulative_quantity: '2', average_price: '100.00' });
  h.state.positions = [position('AAPL', 2)];
  await refresh(h, batch);
  report(h, batch, { average_price: '110.00' });
  const problem = await refresh(h, batch);
  assert.equal(problem.accountingIssue, true);
  await assert.rejects(review(h), { status: 409 });
  await h.service.reconcileBaskets({ accountNumber: ACCOUNT, expectedRevision: revision(h), allocations: { core: { AAPL: 2 } }, confirm: true });
  assert.equal((await refresh(h, batch)).accountingIssue, false);
  const before = h.service.book.exportState();
  report(h, batch, { cumulative_quantity: '2.5', average_price: '112.00' });
  h.state.positions = [position('AAPL', 2.5)];
  const changed = await refresh(h, batch);
  assert.equal(changed.accountingIssue, true);
  assert.equal(changed.needsReconciliation, true);
  assert.deepEqual(h.service.book.exportState(), before, 'uncertain late quantities require a new reviewed reconciliation');
  await assert.rejects(review(h), { status: 409 });
  assert.equal(h.places().length, 1);
});

test('legacy template sales cannot consume shares assigned to tracked baskets', async () => {
  const h = harness({ state: { positions: [position('AAPL', 10), position('MSFT', 4)] } });
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  await assign(h, 'core', 'AAPL', 4);
  const input = { accountNumber: ACCOUNT, action: 'sell', useMargin: false, sellPercent: 50, items: [{ symbol: 'AAPL', weight: 100 }] };
  await assert.rejects(h.service.review(input), /tracked baskets/);
  const allowed = await h.service.review({ ...input, items: [{ symbol: 'MSFT', weight: 100 }] });
  assert.deepEqual(allowed.orders.map(row => [row.symbol, row.quantity]), [['MSFT', '2']]);
  assert.equal(h.places().length, 0);
});

test('explicit completed cash-flow records persist with their own revision and roll back on storage failure', async () => {
  let h = harness();
  const input = { operation: 'save', accountNumber: ACCOUNT, expectedRevision: 0, id: 'deposit-1', type: 'deposit', amount: 125.25, at: new Date(h.now() - 60_000).toISOString(), note: 'Completed contribution' };
  const saved = await h.service.cashFlow(input);
  assert.equal(saved.revision, 1);
  assert.equal(saved.flows[0].amount, 125.25);
  assert.equal(revision(h), 0, 'account cash flows do not edit basket ownership');
  h = h.restart();
  assert.equal(h.service.exportState().analyticsState.accounts[ACCOUNT][0].id, 'deposit-1');
  await assert.rejects(h.service.cashFlow({ ...input, id: 'deposit-2' }), { status: 409 });
  assert.equal((await h.service.cashFlow(input)).revision, 1, 'an identical saved record can be retried');
  h.state.failPersistence = true;
  await assert.rejects(h.service.cashFlow({ ...input, id: 'deposit-2', expectedRevision: 1 }), /journal failure/);
  assert.equal(h.service.exportState().analyticsState.revision, 1);
  assert.equal(h.service.exportState().analyticsState.accounts[ACCOUNT].length, 1);
  h.state.failPersistence = false;
  const removed = await h.service.cashFlow({ operation: 'remove', accountNumber: ACCOUNT, id: 'deposit-1', expectedRevision: 1, confirm: true });
  assert.equal(removed.revision, 2);
  assert.deepEqual(removed.flows, []);
  assert.equal(h.places().length, 0);
});

test('a tracked purchase can be reviewed while a sale from the same basket is still open', async () => {
  const h = harness({ state: { positions: [position('AAPL', 0.3)] } });
  await save(h, 'core', [{ symbol: 'AAPL', weight: 100 }]);
  await assign(h, 'core', 'AAPL', 0.3);
  const sale = await submit(h, await review(h, { action: 'sell', sellPercent: 33.3334 }));
  assert.deepEqual(sale.orders.map(row => [row.quantity, row.state]), [['0.1', 'queued']]);
  const open = await snapshot(h);
  assert.equal(open.baskets[0].holdings[0].availableQuantity, 0.2, 'reserved shares are subtracted without float noise');
  const purchase = await review(h, { budget: 200 });
  assert.deepEqual(purchase.orders.map(row => [row.symbol, row.dollar_amount]), [['AAPL', '200.00']]);
  const rest = await review(h, { action: 'sell', sellPercent: 100 });
  assert.deepEqual(rest.orders.map(row => row.quantity), ['0.2'], 'a second sale can use exactly the unreserved shares');
});

test('repeating a toward-target purchase counts the open buy order instead of funding the same gap twice', async () => {
  const h = harness({ state: { positions: [position('AAPL', 6), position('MSFT', 4)] } });
  await save(h); await assign(h, 'core', 'AAPL', 6); await assign(h, 'core', 'MSFT', 4);
  const first = await review(h, { allocationMode: 'underweight' });
  assert.deepEqual(first.orders.map(row => [row.symbol, row.dollar_amount]), [['MSFT', '200.00']]);
  const batch = await submit(h, first);
  assert.deepEqual((await snapshot(h)).baskets[0].pendingBuys, { MSFT: 200 });
  const repeat = await review(h, { allocationMode: 'underweight' });
  assert.deepEqual(repeat.orders.map(row => [row.symbol, row.dollar_amount]), [['AAPL', '100.00'], ['MSFT', '100.00']]);
  assert.ok(repeat.warnings.some(text => /Open buy orders worth \$200\.00 are counted/.test(text)));
  assert.ok(repeat.warnings.some(text => /MSFT already has an open buy order .*\$200\.00 not yet filled/.test(text)));
  const byWeights = await review(h, { allocationMode: 'weights' });
  assert.ok(byWeights.warnings.some(text => /MSFT already has an open buy order/.test(text)), 'target-percentage purchases are warned, not changed');
  assert.deepEqual(byWeights.orders.map(row => row.dollar_amount), ['100.00', '100.00']);
  // Once the fill is recorded the shares are held and nothing is pending.
  report(h, batch, { state: 'filled', cumulative_quantity: '2', average_price: '100' });
  h.state.positions = [position('AAPL', 6), position('MSFT', 6)];
  await refresh(h, batch);
  assert.deepEqual((await snapshot(h)).baskets[0].pendingBuys, {});
  const settled = await review(h, { allocationMode: 'underweight' });
  assert.deepEqual(settled.orders.map(row => [row.symbol, row.dollar_amount]), [['AAPL', '100.00'], ['MSFT', '100.00']]);
  assert.ok(!settled.warnings.some(text => /open buy order/i.test(text)));
});

test('a review must name the newest batch the page has shown before another batch can be prepared', async () => {
  const h = harness({ service: { requireSeenBatch: true }, state: { positions: [position('AAPL', 6), position('MSFT', 4)] } });
  await save(h); await assign(h, 'core', 'AAPL', 6); await assign(h, 'core', 'MSFT', 4);
  assert.equal(h.service.history().latestBatchId, null);
  const batch = await submit(h, await review(h, { lastBatchId: null }));
  assert.equal(h.service.history().latestBatchId, batch.batchId);
  const placed = h.places().length;
  // The page never saw the result: a reload or a lost response leaves it with its old marker.
  for (const lastBatchId of [undefined, null, randomUUID(), 5]) {
    await assert.rejects(review(h, lastBatchId === undefined ? {} : { lastBatchId }), { status: 409, code: 'UNSEEN_BATCH' });
  }
  await assert.rejects(h.service.review({ accountNumber: ACCOUNT, action: 'buy', useMargin: false, budget: 200, items: mix }), { code: 'UNSEEN_BATCH' });
  assert.equal(h.places().length, placed, 'nothing is sent while the latest batch is unseen');
  const next = await review(h, { lastBatchId: batch.batchId });
  assert.equal(next.orders.length, 2);
  const restarted = h.restart();
  await assert.rejects(review(restarted, { lastBatchId: null }), { code: 'UNSEEN_BATCH' });
  assert.equal((await review(restarted, { lastBatchId: batch.batchId })).orders.length, 2);
  // Services that do not require the marker still check one when it is supplied.
  const lenient = harness({ state: { positions: [position('AAPL', 6)] } });
  await save(lenient); await assign(lenient, 'core', 'AAPL', 6);
  const seen = await submit(lenient, await review(lenient));
  assert.equal((await review(lenient)).orders.length, 2);
  await assert.rejects(review(lenient, { lastBatchId: null }), { code: 'UNSEEN_BATCH' });
  assert.equal((await review(lenient, { lastBatchId: seen.batchId })).orders.length, 2);
});

test('a fully filled order is closed at its final fill and can never be counted twice', async () => {
  let h = harness({ service: { fillRecordTarget: 2 } });
  await save(h);
  const first = await submit(h, await review(h));
  report(h, first, { state: 'filled', cumulative_quantity: '1.00000000', average_price: '100.00' }, 0);
  report(h, first, { state: 'partially_filled', cumulative_quantity: '0.50000000', average_price: '100.00' }, 1);
  h.state.positions = [position('AAPL', 1), position('MSFT', 0.5)]; h.advance(60_000);
  await refresh(h, first);
  assert.equal(Object.keys(h.saved.at(-1).basketBook.fills).length, 2);
  const quantities = async () => Object.fromEntries((await snapshot(h)).baskets[0].holdings.map(row => [row.symbol, row.quantity]));
  assert.deepEqual(await quantities(), { AAPL: 1, MSFT: 0.5 });

  // Preparing more orders closes the finished order; the still-open one keeps its record.
  const editRevision = revision(h);
  const second = await submit(h, await review(h));
  assert.equal(revision(h), editRevision, 'closing an order does not invalidate reviews or edits');
  const stored = h.saved.at(-1);
  const closed = stored.batches[0].orders[0], open = stored.batches[0].orders[1];
  assert.deepEqual(Object.keys(stored.basketBook.fills), [open.refId]);
  assert.deepEqual(closed.basketReconciliationFill, { quantity: '1.00000000', averagePrice: '100.00' });
  assert.equal(open.basketAccountingReconciled, undefined);
  assert.deepEqual(await quantities(), { AAPL: 1, MSFT: 0.5 });

  // Reading the closed order again changes nothing; the open order still adds only its new shares.
  report(h, first, { state: 'filled', cumulative_quantity: '1.00000000', average_price: '100.00' }, 1);
  h.state.positions = [position('AAPL', 1), position('MSFT', 1)]; h.advance(60_000);
  let again = await refresh(h, first);
  assert.equal(again.needsReconciliation, false);
  assert.deepEqual(await quantities(), { AAPL: 1, MSFT: 1 });
  h = h.restart();
  again = await refresh(h, first);
  assert.equal(again.needsReconciliation, false);
  assert.deepEqual(await quantities(), { AAPL: 1, MSFT: 1 });
  assert.equal((await snapshot(h)).baskets[0].netContributions, 200);

  // A closed order that later reports a different fill stops trading instead of being absorbed.
  report(h, first, { cumulative_quantity: '1.50000000' }, 0);
  again = await refresh(h, first);
  assert.equal(again.needsReconciliation, true);
  assert.deepEqual(await quantities(), { AAPL: 1, MSFT: 1 });
  await assert.rejects(review(h), /accounting difference/);
  assert.equal(second.orders.length, 2);
});

test('a journal past the former 2,000-fill limit keeps accepting tracked orders', async () => {
  const symbols = Array.from({ length: 20 }, (_, index) => `T${String.fromCharCode(65 + index)}`);
  const options = { service: { basketStateBytes: 4_000_000 } };
  const round = async (h, count) => {
    const batch = await submit(h, await review(h, { budget: 100 }));
    assert.equal(batch.orders.length, 20);
    batch.orders.forEach((_, index) => report(h, batch, { state: 'filled', cumulative_quantity: '0.05000000', average_price: '100.00' }, index));
    h.state.positions = symbols.map(symbol => position(symbol, (count * 0.05).toFixed(8)));
    h.advance(60_000);
    assert.equal((await refresh(h, batch)).needsReconciliation, false);
    return batch;
  };
  let h = harness(options);
  await save(h, 'core', symbols.map(symbol => ({ symbol, weight: 5 })));
  await round(h, 1);
  // Age the journal: 98 more fully filled batches like the first, for 1,980 recorded fills.
  const journal = structuredClone(h.saved.at(-1)), template = journal.batches[0], orders = structuredClone(h.state.orders);
  let oldest;
  for (let copy = 0; copy < 98; copy += 1) {
    const batch = structuredClone(template);
    batch.batchId = randomUUID();
    for (const row of batch.orders) {
      const fill = journal.basketBook.fills[row.refId], order = structuredClone(h.state.orders[row.orderId]);
      row.refId = randomUUID(); row.orderId = order.id = randomUUID();
      orders[order.id] = order;
      journal.basketBook.fills[row.refId] = { ...fill, at: new Date(Date.parse(fill.at) - (98 - copy) * 60_000).toISOString() };
    }
    oldest ??= batch;
    journal.batches.unshift(batch);
  }
  assert.equal(Object.keys(journal.basketBook.fills).length, 1980);
  h = harness({ ...options, initial: journal, state: { ...h.state, orders }, clock: h.now() });
  for (let count = 2; count <= 4; count += 1) await round(h, count);
  const stored = h.saved.at(-1);
  assert.equal(stored.batches.flatMap(batch => batch.orders).filter(row => row.state === 'filled').length, 2040);
  assert.ok(Object.keys(stored.basketBook.fills).length <= 1000, 'old records were released');
  h = h.restart();
  assert.equal((await refresh(h, oldest)).needsReconciliation, false);
  const basket = (await snapshot(h)).baskets[0];
  for (const row of basket.holdings) assert.equal(row.quantity, 0.2, row.symbol);
  assert.equal(basket.netContributions, 400);
  assert.equal((await review(h, { budget: 100 })).orders.length, 20);
});
