import { BasketBook } from "./tracked-baskets.mjs";

export type DemoPosition = { symbol: string; quantity: number; availableQuantity: number; price: number; averageCost: number };
export type TrackedDemo = { book: any; holdings: DemoPosition[]; buyingPower: number; costBasisVersion?: 0 | 1 };
export const DEMO_TRACKED_ACCOUNT = "DEMO-ACCOUNT";
const STORE = "basket-studio-tracked-demo-v1";
const positions: DemoPosition[] = [
  { symbol: "AAPL", quantity: 12, availableQuantity: 12, price: 205, averageCost: 178 },
  { symbol: "MSFT", quantity: 6, availableQuantity: 6, price: 420, averageCost: 385 },
  { symbol: "NVDA", quantity: 18, availableQuantity: 18, price: 132, averageCost: 105 },
  { symbol: "AMD", quantity: 10, availableQuantity: 10, price: 138, averageCost: 150 },
  { symbol: "VOO", quantity: 4, availableQuantity: 4, price: 515, averageCost: 480 },
];

/** The sample account uses average cost; basket tracking keeps its own baseline. */
export function applyTrackedDemoFill(session: TrackedDemo, input: {
  basketId: string; refId: string; symbol: string; side: "buy" | "sell"; quantity: number; at?: string;
}) {
  const existing = session.holdings.find(row => row.symbol === input.symbol);
  const position = existing ?? { symbol: input.symbol, quantity: 0, availableQuantity: 0, price: 100, averageCost: 0 };
  const fill = session.book.applyFill({ ...input, accountNumber: DEMO_TRACKED_ACCOUNT, averagePrice: position.price });
  if (fill.changed) {
    const previousBasis = position.quantity * position.averageCost;
    const nextQuantity = Math.max(0, Math.round((position.quantity + (input.side === "buy" ? fill.deltaQuantity : -fill.deltaQuantity)) * 1e8) / 1e8);
    // A buy adds its actual cost, so shares bought at the displayed price do
    // not create an immediate unrealized gain. A sale retains average cost.
    position.averageCost = nextQuantity === 0 ? 0 : input.side === "buy" ? (previousBasis + fill.deltaValue) / nextQuantity : position.averageCost;
    position.quantity = nextQuantity;
    position.availableQuantity = nextQuantity;
    if (!existing) session.holdings.push(position);
    session.buyingPower = Math.max(0, session.buyingPower + (input.side === "buy" ? -fill.deltaValue : fill.deltaValue));
  }
  return { symbol: input.symbol, filledQuantity: String(input.quantity), averagePrice: String(position.price) };
}

function restoreDemoCosts(holdings: DemoPosition[], book: any): DemoPosition[] {
  const totals = new Map(positions.map(row => [row.symbol, { quantity: row.quantity, basis: row.quantity * row.averageCost }]));
  const fills = Object.values(book.exportState().fills) as { accountNumber: string; symbol: string; side: string; quantity: number; value: number; at: string }[];
  // Demo orders are filled once, in order. Preserve the recorded baskets and
  // cash while repairing older sessions that changed shares without their cost.
  for (const fill of fills.sort((a, b) => a.at.localeCompare(b.at))) {
    if (fill.accountNumber !== DEMO_TRACKED_ACCOUNT) throw new Error("Invalid demo account.");
    const before = totals.get(fill.symbol) ?? { quantity: 0, basis: 0 };
    if (fill.side === "sell" && fill.quantity > before.quantity + 1e-8) throw new Error("Invalid demo share history.");
    const quantity = Math.max(0, Math.round((before.quantity + (fill.side === "buy" ? fill.quantity : -fill.quantity)) * 1e8) / 1e8);
    const basis = fill.side === "buy" ? before.basis + fill.value : quantity === 0 ? 0 : before.basis * quantity / before.quantity;
    totals.set(fill.symbol, { quantity, basis });
  }
  if (new Set(holdings.map(row => row.symbol)).size !== holdings.length || [...totals].some(([symbol, expected]) => Math.abs(expected.quantity - (holdings.find(row => row.symbol === symbol)?.quantity ?? 0)) > 1e-8)) throw new Error("Invalid demo share history.");
  return holdings.map(position => {
    const expected = totals.get(position.symbol) ?? { quantity: 0, basis: 0 };
    if (Math.abs(position.quantity - expected.quantity) > 1e-8 || !Number.isFinite(expected.basis)) throw new Error("Invalid demo cost history.");
    return { ...position, averageCost: position.quantity > 0 ? expected.basis / position.quantity : 0 };
  });
}

export function loadTrackedDemo(buyingPower: number): TrackedDemo {
  try {
    const raw = localStorage.getItem(STORE);
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved.version === 1 && Array.isArray(saved.holdings) && saved.holdings.length <= 100 && saved.holdings.every((p: DemoPosition) => typeof p.symbol === "string" && /^[A-Z][A-Z0-9.-]{0,9}$/.test(p.symbol) && [p.quantity, p.availableQuantity, p.price, p.averageCost].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0))) {
        const book = new (BasketBook as any)({ state: saved.book });
        const session: TrackedDemo = { book, holdings: saved.holdings, buyingPower: Number.isFinite(saved.buyingPower) && saved.buyingPower >= 0 ? saved.buyingPower : buyingPower, costBasisVersion: saved.costBasisVersion === 1 ? 1 : 0 };
        if (session.costBasisVersion !== 1) {
          try {
            const restored = restoreDemoCosts(session.holdings, book);
            session.holdings = restored; session.costBasisVersion = 1;
            saveTrackedDemo(session);
          } catch { /* Preserve unmatched demo records; never guess or erase their history. */ }
        }
        return session;
      }
    }
  } catch { /* Invalid demo-only data can be regenerated without affecting live records. */ }
  return resetTrackedDemo(buyingPower);
}

export function resetTrackedDemo(buyingPower: number): TrackedDemo {
  const end = Date.now(), start = end - 48 * 86400_000;
  let clock = start;
  const book = new (BasketBook as any)({ now: () => clock });
  const holdings = positions.map(p => ({ ...p, price: p.price * 0.9 }));
  book.save({ expectedRevision: book.list().revision, basket: { id: "demo-core", name: "Core basket", accountNumber: DEMO_TRACKED_ACCOUNT, items: [{ symbol: "AAPL", weight: 35 }, { symbol: "MSFT", weight: 30 }, { symbol: "VOO", weight: 35 }] } });
  book.save({ expectedRevision: book.list().revision, basket: { id: "demo-growth", name: "Growth basket", accountNumber: DEMO_TRACKED_ACCOUNT, items: [{ symbol: "NVDA", weight: 60 }, { symbol: "AMD", weight: 40 }] } });
  for (const [basketId, symbol, quantity] of [["demo-core", "AAPL", 6], ["demo-core", "MSFT", 3], ["demo-core", "VOO", 2], ["demo-growth", "NVDA", 10], ["demo-growth", "AMD", 6]] as [string, string, number][]) {
    book.assign({ accountNumber: DEMO_TRACKED_ACCOUNT, basketId, symbol, quantity, expectedRevision: book.list().revision }, holdings);
  }
  for (let step = 0; step <= 16; step++) {
    clock = start + step * 3 * 86400_000;
    for (let i = 0; i < holdings.length; i++) holdings[i].price = positions[i].price * (0.9 + 0.1 * step / 16 + (step === 16 ? 0 : Math.sin(step * 0.9 + i) * 0.012));
    book.observe(DEMO_TRACKED_ACCOUNT, holdings);
  }
  const session: TrackedDemo = { book: new (BasketBook as any)({ state: book.exportState() }), holdings, buyingPower, costBasisVersion: 1 };
  saveTrackedDemo(session);
  return session;
}

export function saveTrackedDemo(session: TrackedDemo) {
  try { localStorage.setItem(STORE, JSON.stringify({ version: 1, costBasisVersion: session.costBasisVersion ?? 1, book: session.book.exportState(), holdings: session.holdings, buyingPower: session.buyingPower })); } catch { /* Demo persistence is optional. */ }
}
