import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTrackedDemoFill, loadTrackedDemo, resetTrackedDemo, saveTrackedDemo } from '../lib/tracked-demo.ts';
import { demoPerformance } from '../lib/performance-demo.ts';

const STORE = 'basket-studio-tracked-demo-v1';
const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} differs from ${expected}`);
const performance = demo => demoPerformance('AAPL', '1M', demo.buyingPower, { holdings: demo.holdings, buyingPower: demo.buyingPower, asOf: new Date().toISOString() });
function buyCore(demo) {
  for (const [symbol, dollars] of [['AAPL', 41.86], ['VOO', 158.14]]) {
    const position = demo.holdings.find(row => row.symbol === symbol);
    applyTrackedDemoFill(demo, { basketId: 'demo-core', refId: `buy-${symbol}`, symbol, side: 'buy', quantity: Math.floor(dollars / position.price * 1e6) / 1e6 });
  }
}
function withStorage(run) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  } });
  try { return run(values); }
  finally { if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else delete globalThis.localStorage; }
}

test('demo buys at the current price increase cost basis without creating unrealized profit', () => {
  const demo = resetTrackedDemo(1000), before = performance(demo);
  closeTo(before.equitySummary.unrealizedGain, 1040);
  buyCore(demo);
  const after = performance(demo), spent = 1000 - demo.buyingPower;
  closeTo(after.accountValue, before.accountValue);
  closeTo(after.equitySummary.unrealizedGain, before.equitySummary.unrealizedGain);
  closeTo(after.equitySummary.costBasis - before.equitySummary.costBasis, spent);
  for (const symbol of ['AAPL', 'VOO']) {
    const original = before.holdings.find(row => row.symbol === symbol), updated = after.holdings.find(row => row.symbol === symbol);
    assert.ok(updated.averageCost > original.averageCost);
    closeTo(updated.unrealizedGain, original.unrealizedGain);
  }
});

test('replaying a demo fill cannot change holdings, cash, or cost basis again', () => {
  const demo = resetTrackedDemo(1000);
  const fill = { basketId: 'demo-core', refId: 'one-buy', symbol: 'AAPL', side: 'buy', quantity: 1 };
  const first = applyTrackedDemoFill(demo, fill);
  const before = { holdings: structuredClone(demo.holdings), cash: demo.buyingPower, book: demo.book.exportState() };
  assert.deepEqual(applyTrackedDemoFill(demo, fill), first);
  assert.deepEqual({ holdings: demo.holdings, cash: demo.buyingPower, book: demo.book.exportState() }, before);
});

test('a demo partial sale retains average cost and releases the proportional unrealized result', () => {
  const demo = resetTrackedDemo(1000);
  buyCore(demo);
  const before = performance(demo), original = before.holdings.find(row => row.symbol === 'AAPL');
  applyTrackedDemoFill(demo, { basketId: 'demo-core', refId: 'one-sale', symbol: 'AAPL', side: 'sell', quantity: 1 });
  const after = performance(demo), updated = after.holdings.find(row => row.symbol === 'AAPL');
  closeTo(updated.averageCost, original.averageCost);
  closeTo(after.accountValue, before.accountValue);
  closeTo(updated.costBasis, original.costBasis - original.averageCost);
  closeTo(original.unrealizedGain - updated.unrealizedGain, original.price - original.averageCost);
});

test('a newly opened demo holding has zero unrealized gain and a fresh basis after closing and reopening', () => {
  const demo = resetTrackedDemo(1000);
  applyTrackedDemoFill(demo, { basketId: 'demo-core', refId: 'new-buy', symbol: 'VTI', side: 'buy', quantity: 2 });
  closeTo(performance(demo).holdings.find(row => row.symbol === 'VTI').unrealizedGain, 0);
  applyTrackedDemoFill(demo, { basketId: 'demo-core', refId: 'close-position', symbol: 'VTI', side: 'sell', quantity: 2 });
  const position = demo.holdings.find(row => row.symbol === 'VTI');
  assert.equal(position.averageCost, 0);
  position.price = 120;
  applyTrackedDemoFill(demo, { basketId: 'demo-core', refId: 'reopen', symbol: 'VTI', side: 'buy', quantity: 1 });
  closeTo(position.averageCost, 120);
  closeTo(performance(demo).holdings.find(row => row.symbol === 'VTI').unrealizedGain, 0);
});

test('saved demo sessions retain corrected cost basis and existing records after reload', () => withStorage(() => {
  const demo = resetTrackedDemo(1000);
  buyCore(demo);
  saveTrackedDemo(demo);
  const restored = loadTrackedDemo(1000);
  assert.deepEqual(restored.holdings, demo.holdings);
  assert.deepEqual(restored.book.exportState(), demo.book.exportState());
  closeTo(restored.buyingPower, demo.buyingPower);
  closeTo(performance(restored).equitySummary.unrealizedGain, 1040);
}));

test('older demo sessions repair average cost from recorded fills while preserving baskets and cash', () => withStorage(values => {
  const demo = resetTrackedDemo(1000);
  buyCore(demo);
  const expected = structuredClone(demo.holdings), book = demo.book.exportState();
  demo.holdings.find(row => row.symbol === 'AAPL').averageCost = 178;
  demo.holdings.find(row => row.symbol === 'VOO').averageCost = 480;
  assert.ok(performance(demo).equitySummary.unrealizedGain > 1056);
  values.set(STORE, JSON.stringify({ version: 1, holdings: demo.holdings, buyingPower: demo.buyingPower, book }));
  const restored = loadTrackedDemo(1000);
  assert.deepEqual(restored.holdings, expected);
  assert.deepEqual(restored.book.exportState(), book);
  closeTo(restored.buyingPower, demo.buyingPower);
  closeTo(performance(restored).equitySummary.unrealizedGain, 1040);
  assert.equal(JSON.parse(values.get(STORE)).costBasisVersion, 1);
}));

test('unmatched legacy demo holdings preserve saved records instead of inventing cost or resetting baskets', () => withStorage(values => {
  const demo = resetTrackedDemo(1000);
  demo.holdings.find(row => row.symbol === 'AAPL').quantity += 1;
  const original = JSON.stringify({ version: 1, holdings: demo.holdings, buyingPower: demo.buyingPower, book: demo.book.exportState() });
  values.set(STORE, original);
  const restored = loadTrackedDemo(2000);
  assert.deepEqual(restored.holdings, demo.holdings);
  assert.deepEqual(restored.book.exportState(), demo.book.exportState());
  assert.equal(restored.buyingPower, 1000);
  assert.equal(restored.costBasisVersion, 0);
  assert.equal(values.get(STORE), original);
}));
