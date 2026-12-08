import test from "node:test";
import assert from "node:assert/strict";
import {
  allocateBuy,
  allocateSell,
  allocateWeightedSell,
  normalizeWeights,
  money,
  type BasketItem,
  type Holding,
} from "../lib/basket-engine.ts";

const three: BasketItem[] = [
  { symbol: "AAPL", weight: 33.33 },
  { symbol: "MSFT", weight: 33.33 },
  { symbol: "NVDA", weight: 33.34 },
];
const holding: Holding = { symbol: "AAPL", quantity: 12, availableQuantity: 10.1234567, price: 125 };

test("buy allocation conserves cents with deterministic largest remainders", () => {
  const plan = allocateBuy(three, 10);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.orders.map((order) => order.dollarAmount), [3.33, 3.33, 3.34]);
  assert.equal(plan.total, 10);
  assert.equal(plan.residual, 0);
  assert.deepEqual(allocateBuy(three, 10), plan);
});

test("zero-weight and below-minimum slices stay unspent rather than changing the mix", () => {
  const plan = allocateBuy([
    { symbol: "AAPL", weight: 99 },
    { symbol: "MSFT", weight: 1 },
    { symbol: "NVDA", weight: 0 },
  ], 10);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.orders.map((order) => [order.symbol, order.dollarAmount]), [["AAPL", 9.9]]);
  assert.equal(plan.residual, 0.1);
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /MSFT/);
});

test("fractional-cent budgets round down and never cause an overspend", () => {
  const basket = [{ symbol: "AAPL", weight: 100 }];
  const plan = allocateBuy(basket, 12.349);
  assert.equal(plan.budget, 12.34);
  assert.equal(plan.total, 12.34);
  assert.ok(plan.warnings.some((warning) => warning.includes("rounded down")));
  assert.equal(allocateBuy(basket, 1.15).total, 1.15);
  assert.equal(allocateBuy(basket, 1.005).total, 1);
  assert.ok(allocateBuy(basket, 0.009).errors.length > 0);
});

test("allocation never overspends across many penny totals and normalized mixes", () => {
  for (let cents = 100; cents <= 20000; cents += 37) {
    const basket = normalizeWeights([
      { symbol: "AAPL", weight: 12.3 },
      { symbol: "MSFT", weight: 17.1 },
      { symbol: "NVDA", weight: 0.6 },
      { symbol: "AMZN", weight: 29.9 },
    ]);
    const plan = allocateBuy(basket, cents / 100);
    const allocated = plan.orders.reduce((sum, order) => sum + Math.round(order.dollarAmount! * 100), 0);
    assert.equal(allocated + Math.round(plan.residual * 100), cents);
    assert.ok(allocated <= cents);
    assert.ok(plan.orders.every((order) => order.dollarAmount! >= 1));
  }
});

test("buy rejects invalid budgets, minimums, incomplete totals and invalid weights", () => {
  for (const budget of [0, -1, NaN, Infinity, 100_000_000.01]) {
    assert.ok(allocateBuy(three, budget).errors.length > 0);
  }
  for (const minimum of [0, -1, NaN, Infinity]) {
    assert.ok(allocateBuy(three, 100, minimum).errors.length > 0);
  }
  assert.ok(allocateBuy([{ symbol: "AAPL", weight: 99 }], 100).errors.length > 0);
  for (const weight of [-1, NaN, Infinity, 101]) {
    assert.ok(allocateBuy([{ symbol: "AAPL", weight }], 100).errors.length > 0);
  }
  const nearTotal = [{ symbol: "AAPL", weight: 50 }, { symbol: "MSFT", weight: 49.99995 }];
  assert.equal(allocateBuy(nearTotal, 100).total, 100);
});

test("buy rejects duplicated, lowercase, malformed and excessive symbols", () => {
  assert.ok(allocateBuy([{ symbol: "AAPL", weight: 50 }, { symbol: "AAPL", weight: 50 }], 100).errors.length > 0);
  for (const symbol of ["aapl", " AAPL", "AAPL ", "", "A/APL", "AAPL<script>"]) {
    assert.ok(allocateBuy([{ symbol, weight: 100 }], 100).errors.length > 0);
  }
  assert.equal(allocateBuy([{ symbol: "BRK.B", weight: 100 }], 100).errors.length, 0);
  assert.ok(allocateBuy([], 100).errors.length > 0);
  assert.ok(allocateBuy(null as unknown as BasketItem[], 100).errors.length > 0);
  assert.ok(allocateBuy([null] as unknown as BasketItem[], 100).errors.length > 0);
  assert.ok(allocateBuy(Array.from({ length: 21 }, (_, index) => ({ symbol: `A${index}`, weight: 100 / 21 })), 100).errors.length > 0);
});

test("a plan with no executable minimum-sized buy is clearly invalid", () => {
  const plan = allocateBuy(three, 1);
  assert.equal(plan.orders.length, 0);
  assert.equal(plan.residual, 1);
  assert.ok(plan.errors.length > 0);
});

test("sell uses sellable shares, floors to six decimals, and ignores target weight totals", () => {
  const plan = allocateSell([{ symbol: "AAPL", weight: 15 }], [holding], 25);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.orders[0].quantity, 2.530864);
  assert.equal(plan.orders[0].side, "sell");
  assert.equal(plan.orders[0].dollarAmount, undefined);
  assert.ok(plan.orders[0].quantity! <= holding.availableQuantity * 0.25);
  assert.equal(plan.total, 316.36);
});

test("100% sells never exceed available shares and retain only six decimals", () => {
  for (const availableQuantity of [1.000001, 1.1234567, 10.000001, 1234.5678912]) {
    const plan = allocateSell([{ symbol: "AAPL", weight: 100 }], [{ ...holding, quantity: 2000, availableQuantity }], 100);
    assert.equal(plan.errors.length, 0);
    const quantity = plan.orders[0].quantity!;
    assert.ok(quantity <= availableQuantity);
    assert.ok(availableQuantity - quantity < 0.00000101);
    assert.equal(quantity, Number(quantity.toFixed(6)));
  }
});

test("sell skips missing positions, unavailable shares, and below-minimum proceeds", () => {
  const plan = allocateSell(three, [
    { ...holding, availableQuantity: 1 },
    { symbol: "MSFT", quantity: 1, availableQuantity: 1, price: 0.25 },
  ], 50);
  assert.equal(plan.errors.length, 0);
  assert.deepEqual(plan.orders.map((order) => order.symbol), ["AAPL"]);
  assert.equal(plan.total, 62.5);
  assert.equal(plan.residual, 0.13);
  assert.ok(plan.warnings.some((warning) => warning.includes("MSFT")));
  assert.ok(plan.warnings.some((warning) => warning.includes("NVDA")));
});

test("sell minimum uses actual estimate before display rounding", () => {
  const plan = allocateSell([{ symbol: "AAPL", weight: 100 }], [
    { symbol: "AAPL", quantity: 1, availableQuantity: 1, price: 0.99999 },
  ], 100);
  assert.equal(plan.orders.length, 0);
  assert.equal(plan.residual, 1);
  assert.ok(plan.errors.length > 0);
});

test("sell rejects invalid percentages, negative/oversold positions, prices and duplicates", () => {
  const items = [{ symbol: "AAPL", weight: 100 }];
  for (const percent of [0, -1, 100.001, NaN, Infinity]) {
    assert.ok(allocateSell(items, [holding], percent).errors.length > 0);
  }
  for (const change of [
    { quantity: -1 },
    { availableQuantity: -1 },
    { availableQuantity: NaN },
    { availableQuantity: 13 },
    { quantity: Infinity },
    { price: 0 },
    { price: -1 },
    { price: NaN },
    { price: Infinity },
  ]) {
    const plan = allocateSell(items, [{ ...holding, ...change }], 50);
    assert.ok(plan.errors.length > 0, JSON.stringify(change));
    assert.equal(plan.orders.length, 0);
  }
  assert.ok(allocateSell(items, [holding, holding], 50).errors.length > 0);
  assert.ok(allocateSell(items, null as unknown as Holding[], 50).errors.length > 0);
  assert.ok(allocateSell(items, [null] as unknown as Holding[], 50).errors.length > 0);
  assert.ok(allocateSell(items, [{ ...holding, quantity: 1e100, availableQuantity: 1e100 }], 100).errors.length > 0);
});

test("unrelated short holdings do not invalidate a long basket sale", () => {
  const plan = allocateSell([{ symbol: "AAPL", weight: 100 }], [
    holding,
    { symbol: "MSFT", quantity: -10, availableQuantity: -10, price: 250 },
  ], 50);
  assert.equal(plan.errors.length, 0);
  assert.equal(plan.orders.length, 1);
});

test("weighted sales allocate each target cent and convert each slice to sell shares", () => {
  const holdings = three.map(({ symbol }) => ({ symbol, quantity: 10, availableQuantity: 10, price: 10 }));
  const plan = allocateWeightedSell(three, holdings, 10.01);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.orders.map(({ symbol, side, quantity, estimatedAmount, dollarAmount }) =>
    [symbol, side, quantity, estimatedAmount, dollarAmount]), [
    ["AAPL", "sell", 0.334, 3.34, undefined],
    ["MSFT", "sell", 0.333, 3.33, undefined],
    ["NVDA", "sell", 0.334, 3.34, undefined],
  ]);
  assert.equal(plan.budget, 10.01);
  assert.equal(plan.total, 10.01);
  assert.equal(plan.residual, 0);
});

test("weighted sales cap quantities and keep unavailable allocations as a shortfall", () => {
  const plan = allocateWeightedSell([
    { symbol: "AAPL", weight: 50 },
    { symbol: "MSFT", weight: 35 },
    { symbol: "NVDA", weight: 10 },
    { symbol: "VTI", weight: 5 },
    { symbol: "QQQ", weight: 0 },
  ], [
    { symbol: "AAPL", quantity: 10, availableQuantity: 1.23456789, price: 25 },
    { symbol: "MSFT", quantity: 30, availableQuantity: 30, price: 5 },
    { symbol: "NVDA", quantity: 4, availableQuantity: 0, price: null },
    { symbol: "QQQ", quantity: 5, availableQuantity: 5, price: null },
  ], 100);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.orders.map(({ symbol, quantity, estimatedAmount }) => [symbol, quantity, estimatedAmount]), [
    ["AAPL", 1.234567, 30.86],
    ["MSFT", 7, 35],
  ]);
  assert.equal(plan.total, 65.86);
  assert.equal(plan.residual, 34.14);
  assert.match(plan.warnings[0], /AAPL: Available shares limit/);
  assert.match(plan.warnings[1], /NVDA: no shares/);
  assert.match(plan.warnings[2], /VTI: no shares/);
  assert.equal(plan.warnings.length, 3);
});

test("weighted sales report share rounding and exclude orders below the exact minimum", () => {
  const plan = allocateWeightedSell([
    { symbol: "BRK.A", weight: 90 },
    { symbol: "MSFT", weight: 10 },
  ], [
    { symbol: "BRK.A", quantity: 1, availableQuantity: 1, price: 700_000 },
    { symbol: "MSFT", quantity: 1, availableQuantity: 1, price: 3 },
  ], 10.009);
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.budget, 10);
  assert.deepEqual(plan.orders.map(({ symbol, quantity, estimatedAmount }) => [symbol, quantity, estimatedAmount]), [
    ["BRK.A", 0.000012, 8.4],
  ]);
  assert.equal(plan.total, 8.4);
  assert.equal(plan.residual, 1.6);
  assert.match(plan.warnings[0], /rounded down/);
  assert.match(plan.warnings[1], /BRK.A: Share rounding/);
  assert.match(plan.warnings[2], /MSFT:.*minimum/);
});

test("weighted sales validate the target, sale weights and sellable holdings", () => {
  const items = [{ symbol: "AAPL", weight: 100 }];
  for (const target of [0, -1, 0.009, NaN, Infinity, 100_000_000.01]) {
    assert.ok(allocateWeightedSell(items, [holding], target).errors.length > 0);
  }
  assert.match(allocateWeightedSell([{ symbol: "AAPL", weight: 99 }], [holding], 100).errors[0], /total 100%/);
  const unavailableQuote = allocateWeightedSell(items, [{ ...holding, price: null }], 100);
  assert.match(unavailableQuote.errors[0], /valid positive price/);
  assert.equal(unavailableQuote.residual, 0);
  assert.match(allocateWeightedSell(items, [{ ...holding, availableQuantity: 13 }], 100).errors[0], /more sellable shares/);
  const unavailable = allocateWeightedSell(items, [], 100);
  assert.equal(unavailable.orders.length, 0);
  assert.equal(unavailable.residual, 100);
  assert.match(unavailable.warnings[0], /no shares/);
  assert.match(unavailable.errors[0], /No sellable/);
});

test("normalization preserves proportions to basis points without mutating inputs", () => {
  const input = [{ symbol: "AAPL", name: "Apple", weight: 10 }, { symbol: "MSFT", weight: 20 }];
  const snapshot = structuredClone(input);
  const normalized = normalizeWeights(input);
  assert.deepEqual(normalized.map((item) => item.weight), [33.33, 66.67]);
  assert.equal(Math.round(normalized.reduce((sum, item) => sum + item.weight, 0) * 100), 10000);
  assert.deepEqual(input, snapshot);
  assert.notEqual(normalized[0], input[0]);
  assert.equal(normalized[0].name, "Apple");
});

test("zero allocations normalize equally; invalid weights are not silently repaired", () => {
  assert.deepEqual(normalizeWeights(three.map((item) => ({ ...item, weight: 0 }))).map((item) => item.weight), [33.34, 33.33, 33.33]);
  assert.deepEqual(normalizeWeights([]), []);
  assert.throws(() => normalizeWeights([{ symbol: "AAPL", weight: NaN }]), RangeError);
  assert.throws(() => normalizeWeights([{ symbol: "AAPL", weight: -1 }]), RangeError);
  assert.equal(money(1234.5), "$1,234.50");
  assert.equal(money(NaN), "—");
});
