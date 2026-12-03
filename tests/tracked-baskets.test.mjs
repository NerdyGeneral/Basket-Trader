import test from 'node:test';
import assert from 'node:assert/strict';
import { BasketBook, planBasketFunding } from '../lib/tracked-baskets.mjs';

const ACCOUNT = 'account-1234';
const NOW = Date.parse('2026-11-10T16:00:00.000Z');
const items = [{ symbol: 'AAPL', weight: 50 }, { symbol: 'MSFT', weight: 50 }];
function fixture() {
  let time = NOW, seq = 0;
  const book = new BasketBook({ now: () => time, id: () => `event-${++seq}` });
  const save = (id = 'growth', rest = {}) => book.save({ basket: { id, name: id, accountNumber: ACCOUNT, items, ...rest }, expectedRevision: book.list().revision });
  const assign = (basketId, symbol, quantity, holdings) => book.assign({ accountNumber: ACCOUNT, basketId, symbol, quantity, expectedRevision: book.list().revision }, holdings);
  const fill = (value = {}) => book.applyFill({ accountNumber: ACCOUNT, basketId: 'growth', refId: 'buy-aapl', symbol: 'AAPL', side: 'buy', quantity: '2', averagePrice: '100', at: new Date(time).toISOString(), ...value });
  return { book, save, assign, fill, advance: ms => { time += ms; }, at: () => new Date(time).toISOString(), now: () => time };
}
const holding = (symbol = 'AAPL', quantity = 10, price = 100, availableQuantity = quantity) => ({ symbol, quantity, price, availableQuantity });
const stateOf = book => JSON.stringify(book.exportState());
const revision = book => book.list().revision;

test('templates can be edited before weights total 100 and are returned as isolated copies', () => {
  const f = fixture();
  f.save('growth', { items: [{ symbol: 'AAPL', weight: 10 }] });
  f.save('empty', { items: [] });
  const copy = f.book.list(); copy.baskets[0].name = 'tampered'; copy.baskets[0].items[0].weight = 100;
  const exported = f.book.exportState(); exported.baskets.length = 0;
  assert.equal(f.book.list().baskets[0].name, 'growth');
  assert.equal(f.book.list().baskets[0].items[0].weight, 10);
  assert.equal(f.book.list().baskets.length, 2);
});

test('every user mutation requires an exact optimistic revision and failures are atomic', () => {
  const f = fixture(); f.save(); const before = stateOf(f.book);
  for (const operation of [
    () => f.book.save({ basket: { id: 'other', name: 'Other', items }, expectedRevision: 0 }),
    () => f.book.archive({ basketId: 'growth' }),
    () => f.book.assign({ accountNumber: ACCOUNT, basketId: 'growth', symbol: 'AAPL', quantity: 1, expectedRevision: 0 }, [holding()]),
  ]) assert.throws(operation, { status: 409 });
  assert.equal(stateOf(f.book), before);
});

test('import is idempotent for matching identifiers and never partially imports invalid files', () => {
  const f = fixture(), templates = [{ id: 'browser-one', name: 'Saved mix', items }];
  f.book.importTemplates({ baskets: templates, expectedRevision: 0 });
  const before = stateOf(f.book), rev = revision(f.book);
  f.book.importTemplates({ baskets: templates, expectedRevision: rev });
  assert.equal(stateOf(f.book), before);
  assert.throws(() => f.book.importTemplates({ baskets: [{ id: 'new-one', name: 'New', items }, { id: 'bad', name: 'Bad', items: [{ symbol: 'aapl', weight: 100 }] }], expectedRevision: rev }), { status: 400 });
  assert.equal(stateOf(f.book), before);
  assert.throws(() => f.book.importTemplates({ baskets: [{ ...templates[0], name: 'Changed' }], expectedRevision: rev }), { status: 409 });
  assert.equal(f.book.list().baskets[0].accountNumber, null, 'importing templates never invents an account binding');
});

test('template count, symbols, names and unsafe account keys are validated', () => {
  const f = fixture();
  for (const basket of [
    { id: '__proto__', name: 'Bad', items },
    { id: 'bad', name: ' ', items },
    { id: 'bad', name: 'Bad', items: [...items, items[0]] },
    { id: 'bad', name: 'Bad', items, accountNumber: 'constructor' },
    { id: 'bad', name: 'Bad', items: [{ symbol: 'AAPL', weight: Infinity }] },
  ]) assert.throws(() => f.book.save({ basket, expectedRevision: revision(f.book) }), { status: 400 });
  for (let n = 0; n < 30; n++) f.save(`basket-${n}`);
  assert.throws(() => f.save('too-many'), { status: 422 });
  assert.equal(f.book.list().baskets.length, 30);
});

test('overlapping baskets own distinct shares and expose the remaining Unassigned holding', () => {
  const f = fixture(); f.save('growth'); f.save('income');
  f.assign('growth', 'AAPL', 6, [holding()]);
  const snapshot = f.assign('income', 'AAPL', 3, [holding()]);
  assert.equal(snapshot.baskets.find(row => row.id === 'growth').holdings[0].quantity, 6);
  assert.equal(snapshot.baskets.find(row => row.id === 'income').holdings[0].quantity, 3);
  assert.deepEqual(snapshot.unassigned, [{ symbol: 'AAPL', quantity: 1, availableQuantity: 1, price: 100, marketValue: 100 }]);
  assert.equal(snapshot.exposure[0].quantity, 10);
  assert.equal(snapshot.exposure[0].baskets.length, 2);
  assert.equal(snapshot.issues.length, 0);
  const before = stateOf(f.book);
  assert.throws(() => f.assign('income', 'AAPL', 5, [holding()]), { status: 409 });
  assert.equal(stateOf(f.book), before);
});

test('assignments use a current-price tracking baseline, never the broker average tax cost', () => {
  const f = fixture(); f.save();
  const basket = f.assign('growth', 'AAPL', 2, [{ ...holding(), averageCost: 20 }]).baskets[0];
  assert.equal(basket.holdings[0].trackingBasis, 200);
  assert.equal(basket.unrealizedGain, 0);
  assert.equal(basket.netContributions, 200);
  assert.equal(basket.flows[0].amount, 200);
  assert.equal(basket.flows[0].type, 'assignment_in');
  assert.equal(basket.realizedGain, 0);
  assert.equal(basket.flowsComplete, true);
});

test('release to Unassigned records a valued transfer, not an invented realized sale', () => {
  const f = fixture(); f.save(); f.assign('growth', 'AAPL', 2, [holding()]); f.advance(1000);
  const basket = f.assign('growth', 'AAPL', 1, [holding('AAPL', 10, 120)]).baskets[0];
  assert.equal(basket.holdings[0].trackingBasis, 100);
  assert.equal(basket.realizedGain, 0);
  assert.equal(basket.netContributions, 80);
  assert.equal(basket.flows.at(-1).type, 'assignment_out');
  assert.equal(basket.flows.at(-1).amount, -120);
});

test('missing prices preserve unknown basis and incomplete flows instead of reporting fake returns', () => {
  const f = fixture(); f.save();
  let snapshot = f.assign('growth', 'AAPL', 2, [holding('AAPL', 10, null)]);
  assert.equal(snapshot.baskets[0].marketValue, null);
  assert.equal(snapshot.baskets[0].holdings[0].trackingBasis, null);
  assert.equal(snapshot.baskets[0].netContributions, null);
  assert.equal(snapshot.baskets[0].flowsComplete, false);
  assert.equal(f.book.observe(ACCOUNT, [holding('AAPL', 10, null)]).changed, false);
  snapshot = f.book.snapshot(ACCOUNT, [holding()]);
  assert.equal(snapshot.baskets[0].marketValue, 200);
  assert.equal(snapshot.baskets[0].unrealizedGain, null);
  assert.equal(snapshot.baskets[0].flowsComplete, false);
});

test('share attribution uses exact eight-decimal units and cannot overassign fractional dust', () => {
  const f = fixture(); f.save('a'); f.save('b');
  f.assign('a', 'AAPL', 0.1, [holding('AAPL', 0.3)]);
  f.assign('b', 'AAPL', 0.2, [holding('AAPL', 0.3)]);
  assert.equal(f.book.snapshot(ACCOUNT, [holding('AAPL', 0.3)]).unassigned.length, 0);
  assert.throws(() => f.assign('b', 'AAPL', 0.20000001, [holding('AAPL', 0.3)]), { status: 409 });
  assert.throws(() => f.assign('b', 'AAPL', 0.200000001, [holding('AAPL', 0.3)]), { status: 400 });
});

test('broker available quantities conservatively reserve the shares attributed to other baskets', () => {
  const f = fixture(); f.save('a'); f.save('b'); f.assign('a', 'AAPL', 6, [holding()]); f.assign('b', 'AAPL', 3, [holding()]);
  const snapshot = f.book.snapshot(ACCOUNT, [holding('AAPL', 10, 100, 8)]);
  assert.equal(snapshot.baskets.find(row => row.id === 'a').holdings[0].availableQuantity, 5);
  assert.equal(snapshot.baskets.find(row => row.id === 'b').holdings[0].availableQuantity, 2);
  assert.equal(snapshot.unassigned[0].availableQuantity, 0);
});

test('external quantity deficits become explicit issues and do not silently change ownership or values', () => {
  const f = fixture(); f.save('a'); f.save('b'); f.assign('a', 'AAPL', 6, [holding()]); f.assign('b', 'AAPL', 3, [holding()]);
  const before = stateOf(f.book), snapshot = f.book.snapshot(ACCOUNT, [holding('AAPL', 8)]);
  assert.deepEqual(snapshot.issues.map(({ symbol, allocated, actual }) => ({ symbol, allocated, actual })), [{ symbol: 'AAPL', allocated: 9, actual: 8 }]);
  assert.equal(snapshot.baskets.find(row => row.id === 'a').holdings[0].quantity, 6);
  assert.equal(snapshot.baskets.find(row => row.id === 'a').marketValue, null);
  assert.equal(snapshot.baskets.find(row => row.id === 'a').holdings[0].availableQuantity, 0);
  assert.equal(stateOf(f.book), before);
});

test('reconciliation is a reviewed full replacement and restarts tracking at current prices', () => {
  const f = fixture(); f.save('a'); f.save('b'); f.assign('a', 'AAPL', 6, [holding()]); f.assign('b', 'AAPL', 3, [holding()]);
  f.book.observe(ACCOUNT, [holding()]); f.advance(86_400_000);
  const snapshot = f.book.reconcile({ accountNumber: ACCOUNT, allocations: { a: { AAPL: 4 }, b: { AAPL: 3 } }, expectedRevision: revision(f.book) }, [holding('AAPL', 8, 120)]);
  assert.equal(snapshot.issues.length, 0); assert.equal(snapshot.unassigned[0].quantity, 1);
  const a = snapshot.baskets.find(row => row.id === 'a');
  assert.equal(a.holdings[0].trackingBasis, 480); assert.equal(a.realizedGain, 0);
  assert.equal(a.trackingStartedAt, f.at()); assert.equal(a.history.length, 0);
  assert.deepEqual(a.flows.map(flow => ({ amount: flow.amount, type: flow.type })), [{ amount: 480, type: 'reconcile' }]);
  assert.equal(f.book.exportState().audit.at(-1).previous.a.positions.AAPL.quantity, 6);
  f.book.reconcile({ accountNumber: ACCOUNT, allocations: { a: { AAPL: 2 } }, expectedRevision: revision(f.book) }, [holding('AAPL', 8, 120)]);
  assert.equal(f.book.snapshot(ACCOUNT, [holding('AAPL', 8, 120)]).baskets.find(row => row.id === 'b').holdings[0].quantity, 0, 'omitted baskets are explicitly released by a full replacement');
});

test('invalid reconciliations do not partially bind, release or change another basket', () => {
  const f = fixture(); f.save('a'); f.save('b', { accountNumber: null }); f.assign('a', 'AAPL', 4, [holding()]);
  const before = stateOf(f.book);
  assert.throws(() => f.book.reconcile({ accountNumber: ACCOUNT, allocations: { a: { AAPL: 9 }, b: { AAPL: 2 } }, expectedRevision: revision(f.book) }, [holding()]), { status: 409 });
  assert.equal(stateOf(f.book), before);
});

test('archive requires releasing holdings, restore keeps the same basket identity', () => {
  const f = fixture(); f.save(); f.assign('growth', 'AAPL', 2, [holding()]);
  assert.throws(() => f.book.archive({ basketId: 'growth', expectedRevision: revision(f.book) }), { status: 409 });
  f.assign('growth', 'AAPL', 0, [holding()]);
  f.book.archive({ basketId: 'growth', expectedRevision: revision(f.book) });
  assert.equal(f.book.list().baskets[0].archivedAt, f.at());
  const archivedFlows = f.book.snapshot(ACCOUNT, [holding()]).baskets[0].flows;
  f.book.reconcile({ accountNumber: ACCOUNT, allocations: {}, expectedRevision: revision(f.book) }, [holding()]);
  assert.deepEqual(f.book.snapshot(ACCOUNT, [holding()]).baskets[0].flows, archivedFlows, 'reconciling active baskets preserves archived history');
  f.book.restore({ basketId: 'growth', expectedRevision: revision(f.book) });
  assert.equal(f.book.list().baskets[0].archivedAt, null); assert.equal(f.book.list().baskets[0].id, 'growth');
});

test('account binding cannot change while holdings or a filled-trade record exist', () => {
  const f = fixture(); f.save(); f.fill();
  assert.throws(() => f.save('growth', { accountNumber: 'different-account' }), { status: 409 });
  f.fill({ refId: 'sell-all', side: 'sell', quantity: 2, averagePrice: 110 });
  assert.throws(() => f.save('growth', { accountNumber: 'different-account' }), { status: 409 });
  assert.throws(() => f.book.assign({ accountNumber: 'different-account', basketId: 'growth', symbol: 'AAPL', quantity: 1, expectedRevision: revision(f.book) }, [holding()]), { status: 409 });
});

test('removing a target preserves owned shares as a visible zero-target holding', () => {
  const f = fixture(); f.save(); f.assign('growth', 'AAPL', 2, [holding()]);
  f.save('growth', { items: [{ symbol: 'MSFT', weight: 100 }] });
  const aapl = f.book.snapshot(ACCOUNT, [holding()]).baskets[0].holdings.find(row => row.symbol === 'AAPL');
  assert.equal(aapl.quantity, 2); assert.equal(aapl.targetWeight, 0); assert.equal(aapl.currentWeight, 100); assert.equal(aapl.drift, 100);
});

test('partial fills use cumulative quantity and cumulative value, then survive reload without duplication', () => {
  const f = fixture(); f.save();
  assert.deepEqual(f.fill(), { changed: true, revision: 2, deltaQuantity: 2, deltaValue: 200 });
  f.advance(1000);
  assert.deepEqual(f.fill({ quantity: '3', averagePrice: '110' }), { changed: true, revision: 3, deltaQuantity: 1, deltaValue: 130 });
  const basket = f.book.snapshot(ACCOUNT, [holding('AAPL', 3, 120)]).baskets[0];
  assert.equal(basket.holdings[0].trackingBasis, 330); assert.equal(basket.unrealizedGain, 30);
  assert.deepEqual(basket.flows.map(flow => flow.amount), [200, 130]);
  const restored = new BasketBook({ state: f.book.exportState(), now: f.now, id: () => 'after-reload' });
  const before = stateOf(restored);
  assert.equal(restored.applyFill({ accountNumber: ACCOUNT, basketId: 'growth', refId: 'buy-aapl', symbol: 'AAPL', side: 'buy', quantity: '3', averagePrice: '110', at: f.at() }).changed, false);
  assert.equal(stateOf(restored), before);
});

test('changed identities, decreasing fills and same-quantity price corrections fail closed', () => {
  const f = fixture(); f.save(); f.fill(); const before = stateOf(f.book);
  for (const change of [{ symbol: 'MSFT' }, { accountNumber: 'other' }, { quantity: 1 }, { quantity: 2, averagePrice: 101 }, { quantity: 3, averagePrice: 60 }]) {
    assert.throws(() => f.fill(change), { status: 409 }); assert.equal(stateOf(f.book), before);
  }
});

test('sales use attributed average tracking basis and never sell another basket’s shares', () => {
  const f = fixture(); f.save(); f.fill({ quantity: 3, averagePrice: 110 });
  f.advance(1000); f.fill({ refId: 'sale', side: 'sell', quantity: 2, averagePrice: 150 });
  const basket = f.book.snapshot(ACCOUNT, [holding('AAPL', 1, 120)]).baskets[0];
  assert.equal(basket.holdings[0].quantity, 1); assert.equal(basket.holdings[0].trackingBasis, 110);
  assert.equal(basket.realizedGain, 80); assert.equal(basket.unrealizedGain, 10);
  assert.equal(basket.netContributions, 30); assert.equal(basket.flows.at(-1).amount, -300);
  const before = stateOf(f.book);
  assert.throws(() => f.fill({ refId: 'oversell', side: 'sell', quantity: 2, averagePrice: 120 }), { status: 409 });
  assert.equal(stateOf(f.book), before);
});

test('observations do not invalidate revision and keep baseline plus bounded recent points', () => {
  const f = fixture(); f.save(); f.assign('growth', 'AAPL', 2, [holding()]); const rev = revision(f.book);
  f.book.observe(ACCOUNT, [holding()]); f.advance(60_000); f.book.observe(ACCOUNT, [holding('AAPL', 10, 101)]);
  f.advance(60_000); f.book.observe(ACCOUNT, [holding('AAPL', 10, 102)]);
  let history = f.book.snapshot(ACCOUNT, [holding()]).baskets[0].history;
  assert.equal(history.length, 2); assert.equal(history[0].value, 200); assert.equal(history[1].value, 204);
  for (let n = 0; n < 300; n++) { f.advance(15 * 60_000); f.book.observe(ACCOUNT, [holding('AAPL', 10, 102 + n)]); }
  history = f.book.snapshot(ACCOUNT, [holding()]).baskets[0].history;
  const cutoff = Date.parse(history.at(-1).at) - 48 * 3_600_000;
  const older = history.slice(1).filter(point => Date.parse(point.at) < cutoff), recent = history.filter(point => Date.parse(point.at) >= cutoff);
  assert.equal(history[0].value, 200, 'the baseline reading is kept');
  assert.ok(older.length >= 1 && older.length <= 3);
  assert.equal(new Set(older.map(point => point.at.slice(0, 10))).size, older.length, 'readings older than 48 hours keep one per day');
  assert.equal(recent.length, 193, 'recent readings keep their 15-minute detail');
  for (let n = 0; n < 420; n++) { f.advance(24 * 3_600_000); f.book.observe(ACCOUNT, [holding('AAPL', 10, 102 + n)]); }
  history = f.book.snapshot(ACCOUNT, [holding()]).baskets[0].history;
  assert.equal(history.length, 400); assert.equal(revision(f.book), rev);
  assert.equal(new BasketBook({ state: f.book.exportState() }).list().revision, rev);
});

test('old chart readings are coarsened instead of blocking views, releases or tracked orders', () => {
  const f = fixture(), symbols = Array.from({ length: 10 }, (_, index) => `S${String.fromCharCode(65 + index)}`);
  const mix = symbols.map(symbol => ({ symbol, weight: 10 }));
  const holdings = price => symbols.map((symbol, index) => holding(symbol, 1000, Number((price + index * 1.37).toFixed(2))));
  for (let b = 0; b < 15; b++) {
    f.save(`basket-${b}`, { items: mix });
    for (const symbol of symbols) f.assign(`basket-${b}`, symbol, 1.2345, holdings(100));
  }
  const rev = revision(f.book);
  for (let day = 0; day < 320; day++) { f.advance(24 * 3_600_000); assert.equal(f.book.observe(ACCOUNT, holdings(100 + Math.sin(day) * 7 + day * 0.013)).changed, true); }
  assert.equal(revision(f.book), rev, 'coarsening chart readings does not invalidate ownership edits');
  assert.ok(stateOf(f.book).length <= 400_000, 'records stay below the limit with room for fills');
  assert.deepEqual(f.book.assertFillCapacity(20), { available: true });
  const tracking = f.book.exportState().accounts[ACCOUNT].baskets['basket-0'];
  assert.ok(tracking.history.length >= 24 && tracking.history.length < 320);
  assert.equal(tracking.history.at(-1).at, f.at(), 'the newest reading is always kept');
  assert.equal(tracking.flows.length, 10, 'flows are never removed to make room');
  const released = f.assign('basket-0', 'SA', 0, holdings(100));
  assert.equal(released.baskets.find(row => row.id === 'basket-0').holdings.find(row => row.symbol === 'SA').quantity, 0);
  assert.doesNotThrow(() => new BasketBook({ state: f.book.exportState() }));
});

test('a larger local record limit accepts state the default limit rejects', () => {
  const f = fixture(); f.save(); f.assign('growth', 'AAPL', 1, [holding()]);
  const state = f.book.exportState();
  state.audit = Array.from({ length: 120 }, (_, index) => ({ id: `audit-${index}`, at: f.at(), type: 'note', text: 'x'.repeat(5000) }));
  assert.throws(() => new BasketBook({ state }), { status: 503 });
  assert.equal(new BasketBook({ state, maxStateBytes: 4_000_000 }).list().revision, state.revision);
  for (const maxStateBytes of [0, 499_999, 1.5, 60_000_000, '4000000']) assert.throws(() => new BasketBook({ maxStateBytes }), TypeError);
});

test('toward-target funding counts unfilled open buy orders as already held', () => {
  const held = [holding('AAPL', 6, 100), holding('MSFT', 4, 100)];
  const first = planBasketFunding({ items, holdings: held, budget: 200, mode: 'underweight' });
  assert.deepEqual(first.orders.map(row => [row.symbol, row.dollarAmount]), [['MSFT', 200]]);
  const repeat = planBasketFunding({ items, holdings: held, budget: 200, mode: 'underweight', pendingBuys: { MSFT: 200 } });
  assert.deepEqual(repeat.orders.map(row => [row.symbol, row.dollarAmount]), [['AAPL', 100], ['MSFT', 100]]);
  assert.ok(repeat.warnings.some(text => /Open buy orders worth \$200\.00/.test(text)));
  const byWeights = planBasketFunding({ items, holdings: held, budget: 200, mode: 'weights', pendingBuys: { MSFT: 200 } });
  assert.deepEqual(byWeights.orders.map(row => row.dollarAmount), [100, 100], 'buying by target percentages is unchanged');
  for (const pendingBuys of [[], { msft: 5 }, { MSFT: -1 }, { MSFT: '200' }, { MSFT: Infinity }]) assert.ok(planBasketFunding({ items, holdings: held, budget: 200, mode: 'underweight', pendingBuys }).errors.length);
});

test('corrupt saved state, orphaned positions and incomplete flow claims are rejected', () => {
  const f = fixture(); f.save(); f.assign('growth', 'AAPL', 1, [holding()]); f.book.observe(ACCOUNT, [holding()]);
  const mutations = [
    state => { state.version = 2; },
    state => { state.revision = -1; },
    state => { state.accounts[ACCOUNT].baskets.growth.positions.AAPL.quantity = -1; },
    state => { state.accounts[ACCOUNT].baskets.growth.positions.AAPL.basis = Infinity; },
    state => { state.baskets[0].accountNumber = 'different'; },
    state => { state.accounts[ACCOUNT].baskets.growth.flows[0].amount = null; },
    state => { state.accounts[ACCOUNT].baskets.growth.history.push(clone(state.accounts[ACCOUNT].baskets.growth.history[0])); },
  ];
  for (const mutate of mutations) { const state = f.book.exportState(); mutate(state); assert.throws(() => new BasketBook({ state }), { status: 503 }); }
});
const clone = value => structuredClone(value);

test('preflight fill capacity fails before a new batch can exceed tracked-order limits', () => {
  const f = fixture(); f.save(); f.fill();
  const before = stateOf(f.book);
  assert.deepEqual(f.book.assertFillCapacity(20), { available: true });
  assert.throws(() => f.book.assertFillCapacity(2000), { status: 422 });
  assert.throws(() => f.book.assertFillCapacity(-1), { status: 400 });
  assert.equal(stateOf(f.book), before, 'capacity checks never mutate saved records');
});

test('new money restores a 50/50 target without selling an overweight holding', () => {
  const plan = planBasketFunding({ items, holdings: [holding('AAPL', 6, 100), holding('MSFT', 4, 100)], budget: 200, mode: 'underweight', buyingPower: 250, cashReserve: 50 });
  assert.deepEqual(plan.orders, [{ symbol: 'MSFT', side: 'buy', dollarAmount: 200, estimatedAmount: 200, weight: 50 }]);
  assert.deepEqual(plan.errors, []); assert.equal(plan.total, 200); assert.equal(plan.unspent, 0);
});

test('an overweight basket uses the available budget only to move toward target', () => {
  const plan = planBasketFunding({ items, holdings: [holding('AAPL', 10, 100)], budget: 100, mode: 'underweight' });
  assert.equal(plan.orders.length, 1); assert.equal(plan.orders[0].symbol, 'MSFT'); assert.equal(plan.total, 100);
  assert.ok(plan.orders.every(order => order.side === 'buy'));
});

test('cash reserves and invalid funding inputs block the complete plan', () => {
  for (const input of [
    { budget: 100, buyingPower: 109, cashReserve: 10 }, { budget: 100, buyingPower: NaN },
    { budget: 100, cashReserve: -1 }, { budget: Infinity }, { budget: 0 },
    { budget: 100, mode: 'sell' }, { budget: 100, items: [{ symbol: 'AAPL', weight: 99 }] },
  ]) {
    const plan = planBasketFunding({ items, ...input });
    assert.ok(plan.errors.length > 0); assert.equal(plan.orders.length, 0);
  }
});

test('funding uses deterministic largest remainders, floors fractional cents, and leaves small slices unspent', () => {
  const plan = planBasketFunding({ items: [{ symbol: 'A', weight: 33.33 }, { symbol: 'B', weight: 33.33 }, { symbol: 'C', weight: 33.34 }], budget: 10.019 });
  assert.deepEqual(plan.orders.map(order => order.dollarAmount), [3.34, 3.33, 3.34]);
  assert.equal(plan.budget, 10.01); assert.equal(plan.total, 10.01);
  const small = planBasketFunding({ items: [{ symbol: 'A', weight: 90 }, { symbol: 'B', weight: 5 }, { symbol: 'C', weight: 5 }], budget: 2 });
  assert.deepEqual(small.orders.map(order => order.dollarAmount), [1.8]); assert.equal(small.unspent, 0.2);
});

test('largest remainder budgets conserve exact cents over varied targets and large budgets', () => {
  for (let n = 1; n <= 200; n++) {
    const weight = n / 3;
    const plan = planBasketFunding({ items: [{ symbol: 'A', weight }, { symbol: 'B', weight: 100 - weight }], budget: n % 2 ? n * 0.137 + 1 : 100_000_000 - n * 0.01 });
    const spent = plan.orders.reduce((sum, order) => sum + Math.round(order.dollarAmount * 100), 0);
    assert.equal(spent + Math.round(plan.residual * 100), Math.round(plan.budget * 100));
    assert.ok(plan.total <= plan.budget); assert.ok(plan.orders.every(order => order.dollarAmount >= 1));
  }
});

test('toward-target funding requires complete prices and cannot double count duplicate holdings', () => {
  for (const holdings of [[holding('AAPL', 1, null)], [holding(), holding()], [holding('AAPL', 1, 100, 2)]]) {
    const plan = planBasketFunding({ items, holdings, budget: 100, mode: 'underweight' });
    assert.ok(plan.errors.length > 0); assert.equal(plan.orders.length, 0);
  }
  const regular = planBasketFunding({ items, holdings: [holding('AAPL', 1, null)], budget: 100 });
  assert.deepEqual(regular.errors, [], 'fixed dollar allocations do not infer unavailable prices');
});

test('released fill records leave holdings, results and the account binding unchanged', () => {
  let tick = Date.parse('2026-01-01T00:00:00Z'), next = 0;
  const book = new BasketBook({ now: () => tick, id: () => `id-${next += 1}` });
  book.save({ expectedRevision: 0, basket: { id: 'core', name: 'Core', items: [{ symbol: 'AAPL', weight: 100 }], accountNumber: 'ACCT-1' } });
  book.applyFill({ accountNumber: 'ACCT-1', basketId: 'core', refId: 'buy-1', symbol: 'AAPL', side: 'buy', quantity: '2', averagePrice: '100' });
  tick += 60_000;
  book.applyFill({ accountNumber: 'ACCT-1', basketId: 'core', refId: 'sell-1', symbol: 'AAPL', side: 'sell', quantity: '2', averagePrice: '110' });
  assert.deepEqual(book.fillRecords().map(row => row.refId), ['buy-1', 'sell-1']);
  const revision = book.list().revision, before = book.snapshot('ACCT-1', []).baskets[0];
  assert.deepEqual(book.releaseFills(['buy-1', 'sell-1', 'never-recorded']), { released: 2 });
  assert.deepEqual(book.releaseFills(['buy-1']), { released: 0 });
  assert.equal(book.list().revision, revision);
  assert.deepEqual(book.fillRecords(), []);
  const after = book.snapshot('ACCT-1', []).baskets[0];
  assert.equal(after.realizedGain, 20);
  assert.deepEqual(after.flows, before.flows);
  // A basket that has traded stays with its account even after its records are released.
  assert.throws(() => book.save({ expectedRevision: revision, basket: { id: 'core', name: 'Core', items: [{ symbol: 'AAPL', weight: 100 }], accountNumber: 'ACCT-2' } }), /original account/);
  assert.throws(() => book.releaseFills('buy-1'), /invalid/);
  new BasketBook({ state: book.exportState() });
});
