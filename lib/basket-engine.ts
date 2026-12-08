/** Deterministic basket arithmetic. No broker calls or account state live here. */
export type BasketItem = {
  symbol: string;
  name?: string;
  weight: number;
};

export type Holding = {
  symbol: string;
  quantity: number;
  availableQuantity: number;
  price: number | null;
};

export type PlanOrder = {
  symbol: string;
  side: "buy" | "sell";
  dollarAmount?: number;
  quantity?: number;
  estimatedAmount: number;
  weight: number;
};

export type PlanResult = {
  orders: PlanOrder[];
  errors: string[];
  warnings: string[];
  budget: number;
  total: number;
  residual: number;
};

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const MAX_ITEMS = 20;
const MAX_BUY_BUDGET = 100_000_000;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const SHARE_SCALE = 1_000_000n;
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function money(value: number): string {
  return Number.isFinite(value) ? usd.format(value) : "—";
}

function emptyPlan(): PlanResult {
  return { orders: [], errors: [], warnings: [], budget: 0, total: 0, residual: 0 };
}

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Exact rational for the decimal string represented by a finite number. */
function decimal(value: number): { numerator: bigint; denominator: bigint } {
  const [mantissa, exponentText = "0"] = value.toString().toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const exponent = Number(exponentText) - fraction.length;
  const numerator = BigInt(whole + fraction);
  return exponent >= 0
    ? { numerator: numerator * 10n ** BigInt(exponent), denominator: 1n }
    : { numerator, denominator: 10n ** BigInt(-exponent) };
}

function floorCents(value: number): number {
  const { numerator, denominator } = decimal(value);
  return Number((numerator * 100n) / denominator);
}

function validateItems(items: BasketItem[], requireTotal: boolean): string[] {
  const errors: string[] = [];
  if (!Array.isArray(items) || items.length === 0) {
    return ["Add at least one stock or ETF to the basket."];
  }
  if (items.length > MAX_ITEMS) errors.push(`A basket can contain at most ${MAX_ITEMS} symbols.`);
  const seen = new Set<string>();
  let total = 0;
  for (const [index, item] of items.entries()) {
    if (!item || typeof item !== "object") {
      errors.push(`Basket row ${index + 1} is invalid.`);
      continue;
    }
    if (typeof item.symbol !== "string" || !SYMBOL.test(item.symbol)) {
      errors.push(`Basket row ${index + 1} needs an uppercase stock or ETF symbol.`);
    } else if (seen.has(item.symbol)) {
      errors.push(`${item.symbol} appears more than once. Combine its allocation into one row.`);
    } else {
      seen.add(item.symbol);
    }
    if (!validNumber(item.weight) || item.weight < 0 || item.weight > 100) {
      errors.push(`${item.symbol || `Basket row ${index + 1}`} needs a percentage between 0 and 100.`);
    } else {
      total += item.weight;
    }
  }
  if (requireTotal && Math.abs(total - 100) > 0.0001) {
    errors.push(`Basket allocations must total 100% (currently ${Number(total.toFixed(4))}%).`);
  }
  return errors;
}

/** Largest-remainder apportionment. Ties go to the earlier basket row. */
function apportion(units: number, weights: number[]): number[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const parts = weights.map((weight, index) => {
    const exact = (units * weight) / total;
    return { index, whole: Math.floor(exact), fraction: exact - Math.floor(exact) };
  });
  const remaining = units - parts.reduce((sum, part) => sum + part.whole, 0);
  const ranked = [...parts].sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (let index = 0; index < remaining; index++) ranked[index % ranked.length].whole++;
  return parts.map((part) => part.whole);
}

/**
 * Allocate a dollar budget. Sub-minimum slices are omitted, never redistributed.
 * The budget is rounded down to a whole cent before allocating.
 */
export function allocateBuy(items: BasketItem[], budget: number, minOrder = 1): PlanResult {
  const result = emptyPlan();
  result.errors.push(...validateItems(items, true));
  if (!validNumber(budget) || budget <= 0 || budget > MAX_BUY_BUDGET) {
    result.errors.push(`Enter a buying budget greater than $0 and at most ${money(MAX_BUY_BUDGET)}.`);
  }
  if (!validNumber(minOrder) || minOrder <= 0 || minOrder > MAX_BUY_BUDGET) {
    result.errors.push("The minimum order amount must be a finite positive dollar amount.");
  }
  if (result.errors.length) return result;

  const budgetCents = floorCents(budget);
  result.budget = budgetCents / 100;
  if (budgetCents === 0) {
    result.errors.push("The buying budget must contain at least one whole cent.");
    return result;
  }
  if (Math.abs(result.budget - budget) > 1e-9) {
    result.warnings.push(`The budget was rounded down to ${money(result.budget)} to avoid spending fractional cents.`);
  }
  const cents = apportion(budgetCents, items.map((item) => item.weight));
  let totalCents = 0;
  for (const [index, item] of items.entries()) {
    const amount = cents[index] / 100;
    if (item.weight === 0) continue;
    if (amount < minOrder) {
      result.warnings.push(`${item.symbol}: ${money(amount)} is below the ${money(minOrder)} minimum and stays unspent.`);
      continue;
    }
    result.orders.push({
      symbol: item.symbol,
      side: "buy",
      dollarAmount: amount,
      estimatedAmount: amount,
      weight: item.weight,
    });
    totalCents += cents[index];
  }
  result.total = totalCents / 100;
  result.residual = (budgetCents - totalCents) / 100;
  if (result.orders.length === 0) result.errors.push("No buy orders meet the minimum order amount. Increase the budget or adjust the basket.");
  return result;
}

/**
 * Sell the same percentage of every basket position's currently sellable shares.
 * Target allocation weights do not change sale quantities and need not total 100.
 * Share quantities are floored exactly to six decimals; the engine never shorts.
 */
export function allocateSell(items: BasketItem[], holdings: Holding[], percent: number, minOrder = 1): PlanResult {
  const result = emptyPlan();
  result.errors.push(...validateItems(items, false));
  if (!validNumber(percent) || percent <= 0 || percent > 100) {
    result.errors.push("Enter a sale percentage greater than 0 and at most 100%.");
  }
  if (!validNumber(minOrder) || minOrder <= 0 || minOrder > MAX_BUY_BUDGET) {
    result.errors.push("The minimum order amount must be a finite positive dollar amount.");
  }
  if (!Array.isArray(holdings)) result.errors.push("Holdings must be a list of positions.");
  if (result.errors.length) return result;

  const selected = new Set(items.map((item) => item.symbol));
  const bySymbol = new Map<string, Holding>();
  for (const [index, holding] of holdings.entries()) {
    if (!holding || typeof holding !== "object" || typeof holding.symbol !== "string" || !SYMBOL.test(holding.symbol)) {
      result.errors.push(`Holding ${index + 1} has an invalid stock symbol.`);
      continue;
    }
    // Unrelated positions do not affect a sale from this basket.
    if (!selected.has(holding.symbol)) continue;
    if (bySymbol.has(holding.symbol)) {
      result.errors.push(`${holding.symbol} has duplicate holdings. Refresh account positions before selling.`);
      continue;
    }
    bySymbol.set(holding.symbol, holding);
    if (!validNumber(holding.quantity) || holding.quantity < 0) {
      result.errors.push(`${holding.symbol} has an invalid long-position quantity.`);
    }
    if (!validNumber(holding.availableQuantity) || holding.availableQuantity < 0) {
      result.errors.push(`${holding.symbol} has an invalid sellable quantity.`);
    } else if (validNumber(holding.quantity) && holding.availableQuantity > holding.quantity) {
      result.errors.push(`${holding.symbol} has more sellable shares than held shares. Refresh account positions.`);
    }
    if (!validNumber(holding.price) || holding.price <= 0) {
      result.errors.push(`${holding.symbol} needs a valid positive price before estimating a sale.`);
    }
  }
  if (result.errors.length) return result;

  const fraction = decimal(percent);
  const minimum = decimal(minOrder);
  let budgetCents = 0;
  let totalCents = 0;
  for (const item of items) {
    const holding = bySymbol.get(item.symbol);
    if (!holding || holding.availableQuantity === 0) {
      result.warnings.push(`${item.symbol}: no shares are available to sell; this symbol is excluded.`);
      continue;
    }
    const shares = decimal(holding.availableQuantity);
    const microshares = (shares.numerator * fraction.numerator * SHARE_SCALE)
      / (shares.denominator * fraction.denominator * 100n);
    if (microshares > MAX_SAFE) {
      result.errors.push(`${item.symbol} has a sale quantity too large to represent safely.`);
      continue;
    }
    const quantity = Number(microshares) / Number(SHARE_SCALE);
    if (quantity === 0) {
      result.warnings.push(`${item.symbol}: the sale is smaller than 0.000001 shares and is excluded.`);
      continue;
    }
    // Every selected price passed the validation loop before planning begins.
    const price = decimal(holding.price!);
    const notionalNumerator = microshares * price.numerator;
    const notionalDenominator = SHARE_SCALE * price.denominator;
    const roundedCents = (notionalNumerator * 200n + notionalDenominator) / (notionalDenominator * 2n);
    if (roundedCents > MAX_SAFE || budgetCents + Number(roundedCents) > Number.MAX_SAFE_INTEGER) {
      result.errors.push(`${item.symbol} has a sale value too large to represent safely.`);
      continue;
    }
    const amountCents = Number(roundedCents);
    budgetCents += amountCents;
    if (notionalNumerator * minimum.denominator < minimum.numerator * notionalDenominator) {
      result.warnings.push(`${item.symbol}: the estimated sale of ${money(amountCents / 100)} is below the ${money(minOrder)} minimum and is excluded.`);
      continue;
    }
    result.orders.push({
      symbol: item.symbol,
      side: "sell",
      quantity,
      estimatedAmount: amountCents / 100,
      weight: item.weight,
    });
    totalCents += amountCents;
  }
  if (result.errors.length) {
    result.orders = [];
    return result;
  }
  result.budget = budgetCents / 100;
  result.total = totalCents / 100;
  result.residual = (budgetCents - totalCents) / 100;
  if (result.orders.length === 0) result.errors.push("No sellable basket positions meet the minimum order amount.");
  return result;
}

/** Return a copy of the basket with allocations totaling 10,000 basis points. */
export function normalizeWeights(items: BasketItem[]): BasketItem[] {
  if (!Array.isArray(items)) throw new TypeError("Basket items must be an array.");
  if (items.length === 0) return [];
  if (items.length > MAX_ITEMS) throw new RangeError(`A basket can contain at most ${MAX_ITEMS} symbols.`);
  if (items.some((item) => !item || !validNumber(item.weight) || item.weight < 0 || item.weight > 100)) {
    throw new RangeError("Basket weights must be finite percentages between 0 and 100.");
  }
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  const basisPoints = apportion(10_000, total === 0 ? items.map(() => 1) : items.map((item) => item.weight));
  return items.map((item, index) => ({ ...item, weight: basisPoints[index] / 100 }));
}
