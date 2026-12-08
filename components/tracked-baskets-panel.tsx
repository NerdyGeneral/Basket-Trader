"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDownLeft, ArrowRight, ArrowUpRight, Check, ChevronRight, Download, FolderArchive, Layers3, LoaderCircle, Pencil, Plus, RefreshCw, ShieldCheck, SlidersHorizontal, Upload, Wallet, X } from "lucide-react";
import { allocateSell, allocateWeightedSell, money, normalizeWeights, type PlanResult } from "../lib/basket-engine";
import { planBasketFunding } from "../lib/tracked-baskets.mjs";
import { DEMO_TRACKED_ACCOUNT, applyTrackedDemoFill, loadTrackedDemo, resetTrackedDemo, saveTrackedDemo, type TrackedDemo } from "../lib/tracked-demo";
import "./tracked-baskets.css";

type Item = { symbol: string; weight: number; name?: string };
type SavedBasket = { id: string; name: string; items: Item[]; accountNumber: string | null; archivedAt: string | null; createdAt?: string; updatedAt?: string };
type Position = { symbol: string; quantity: number; availableQuantity: number; price: number | null; marketValue: number | null; trackingBasis?: number | null; unrealizedGain?: number | null; targetWeight?: number; currentWeight?: number | null; drift?: number | null };
type CashSaleDraft = { target?: string; weights?: Record<string, string> };
type BasketPlan = PlanResult & { unspent?: number };
type BasketSnapshot = SavedBasket & { holdings: Position[]; marketValue: number | null; unrealizedGain: number | null; realizedGain: number | null; trackingNotice?: string; pendingBuys?: Record<string, number>; netContributions: number; history?: { at: string; value: number }[] };
type BookList = { revision: number; baskets: SavedBasket[] };
type Snapshot = { revision: number; baskets: BasketSnapshot[]; unassigned: Position[]; exposure: { symbol: string; quantity: number; marketValue: number | null; baskets: { id: string; name: string; quantity: number }[] }[]; issues: { symbol: string; message: string; allocated: number; actual: number }[]; asOf: string; buyingPower?: number | null; cashBuyingPower?: number | null; accountValue?: number | null; accountLabel?: string };
type Request = <T>(path: string, body?: unknown, shouldSend?: () => boolean) => Promise<T>;
type Props = { mode: "demo" | "live"; connected: boolean; accountNumber: string; accountLabel: string; tradingAvailable: boolean; canSave: boolean; demoBuyingPower: number; localBaskets: { id: string; name: string; items: Item[] }[]; request: Request; onChooseAccount: () => void; onReview: (review: any) => void; onListCount?: (count: number) => void; onViewPerformance: () => void; onOpenTemplates: () => void };
const colours = ["#65d8ff", "#779eff", "#b09aff", "#54bbdf", "#9bbbed", "#a3dceb"];
const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const cash = (n: unknown) => valid(n) ? money(n) : "Unavailable";
const shares = (n: unknown) => valid(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 8 }) : "—";
const signed = (n: unknown) => valid(n) ? `${n > 0 ? "+" : n < 0 ? "−" : ""}${money(Math.abs(n))}` : "Unavailable";
const pct = (n: unknown) => valid(n) ? `${n.toFixed(1)}%` : "—";
const at = (value?: string) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString("en-US", { timeZone: "America/New_York", timeZoneName: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Not updated yet";
const mask = (value: string) => `••••${value.slice(-4)}`;
const uuid = () => crypto.randomUUID();
function defaultSaleWeights(positions: Position[]): Record<string, string> {
  const values = positions.map(position => valid(position.price) && position.price > 0 ? position.availableQuantity * position.price : 0);
  const largestValue = Math.max(0, ...values);
  const items = positions.map((position, index) => ({
    symbol: position.symbol,
    weight: largestValue > 0 ? values[index] / largestValue * 100 : Number(position.availableQuantity > 0),
  }));
  return Object.fromEntries(normalizeWeights(items).map(item => [item.symbol, String(item.weight)]));
}
function checkedImports(value: unknown): { name: string; items: Item[] }[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 30) throw new Error("The backup must contain between 1 and 30 baskets.");
  return value.map(row => {
    if (!row || typeof row !== "object" || typeof row.name !== "string" || !row.name.trim() || row.name.length > 60 || !Array.isArray(row.items) || row.items.length > 20) throw new Error("Each imported basket needs a name and up to 20 securities.");
    const seen = new Set<string>();
    const items = row.items.map((item: unknown) => {
      if (!item || typeof item !== "object") throw new Error("The backup contains an invalid allocation.");
      const candidate = item as Item;
      if (typeof candidate.symbol !== "string" || !/^[A-Z][A-Z0-9.-]{0,9}$/.test(candidate.symbol) || seen.has(candidate.symbol) || !valid(candidate.weight) || candidate.weight < 0 || candidate.weight > 100) throw new Error("Each ticker must be unique with a percentage from 0 to 100.");
      seen.add(candidate.symbol);
      return { symbol: candidate.symbol, weight: candidate.weight, ...(typeof candidate.name === "string" ? { name: candidate.name.slice(0, 80) } : {}) };
    });
    return { name: row.name.trim(), items };
  });
}
function exportFile(name: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
  const link = document.createElement("a"); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const old = document.activeElement as HTMLElement | null, overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden"; ref.current?.focus();
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key !== "Tab") return;
      const nodes = ref.current?.querySelectorAll<HTMLElement>('button:not([disabled]),input:not([disabled]),select:not([disabled]),a[href],[tabindex="0"]');
      if (!nodes?.length) return;
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", handler);
    return () => { document.body.style.overflow = overflow; document.removeEventListener("keydown", handler); old?.focus(); };
  }, [onClose]);
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose(); }}><div ref={ref} className="modal modal-wide tracked-dialog" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}><div className="modal-heading"><div><span className="eyebrow">BASKET STUDIO</span><h2>{title}</h2></div><button className="icon-button" aria-label="Close dialog" onClick={onClose}><X size={20} /></button></div>{children}</div></div>;
}

export function TrackedBasketsPanel(props: Props) {
  const { mode, connected, accountNumber, accountLabel, tradingAvailable, canSave, demoBuyingPower, localBaskets, request, onChooseAccount, onReview, onListCount, onViewPerformance, onOpenTemplates } = props;
  const [storedList, setList] = useState<BookList>({ revision: 0, baskets: [] }), [storedSnapshot, setSnapshot] = useState<Snapshot | null>(null), [selectedId, setSelectedId] = useState(""), [loadedScope, setLoadedScope] = useState("");
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(""), [error, setError] = useState(""), [message, setMessage] = useState(""), [fresh, setFresh] = useState(false);
  const [dialog, setDialog] = useState<"editor" | "assign" | "reconcile" | "import" | "archive" | null>(null), [dialogError, setDialogError] = useState("");
  const [editor, setEditor] = useState<{ id?: string; name: string; items: Item[]; accountNumber: string | null }>({ name: "", items: [], accountNumber: null });
  const [ticker, setTicker] = useState(""), [assignSymbol, setAssignSymbol] = useState(""), [assignQuantity, setAssignQuantity] = useState(""), [allocations, setAllocations] = useState<Record<string, Record<string, string>>>({}), [confirmedMatch, setConfirmedMatch] = useState(false);
  const [side, setSide] = useState<"buy" | "sell">("buy"), [allocationMode, setAllocationMode] = useState<"weights" | "underweight">("underweight"), [budget, setBudget] = useState("200"), [reserve, setReserve] = useState("0"), [sellPercent, setSellPercent] = useState("25"), [useMargin, setUseMargin] = useState(false);
  const [sellMode, setSellMode] = useState<"percent" | "cash">("percent");
  const [cashSaleDrafts, setCashSaleDrafts] = useState<Record<string, CashSaleDraft>>({});
  const [imported, setImported] = useState<{ name: string; items: Item[] }[] | null>(null), [showArchived, setShowArchived] = useState(false);
  const demoRef = useRef<TrackedDemo | null>(null), fileRef = useRef<HTMLInputElement>(null), epoch = useRef(0), lifecycle = useRef(0), scopeRef = useRef(""), intentRef = useRef("");
  const scope = `${mode}|${accountNumber}|${connected}`; scopeRef.current = scope;
  const list: BookList = loadedScope === scope ? storedList : { revision: 0, baskets: [] };
  const snapshot = loadedScope === scope ? storedSnapshot : null;
  const effectiveAccount = mode === "demo" ? DEMO_TRACKED_ACCOUNT : accountNumber;
  const visibleBaskets = list.baskets.filter(b => showArchived ? !!b.archivedAt : !b.archivedAt);
  const selected = visibleBaskets.find(b => b.id === selectedId) ?? visibleBaskets.find(b => b.accountNumber === effectiveAccount) ?? visibleBaskets[0];
  const current = snapshot?.baskets.find(b => b.id === selected?.id);
  const bound = !!selected && selected.accountNumber === effectiveAccount && !!effectiveAccount;
  const power = mode === "demo" ? demoRef.current?.buyingPower ?? demoBuyingPower : useMargin ? snapshot?.buyingPower : valid(snapshot?.buyingPower) && valid(snapshot?.cashBuyingPower) ? Math.min(snapshot.buyingPower, snapshot.cashBuyingPower) : null;
  const selectedPositions = current?.holdings ?? [];
  // Unfilled dollars of this basket's open buy orders; the server counts the same amounts.
  const pendingBuys = current?.pendingBuys;
  const parsedBudget = Number(budget), parsedReserve = Number(reserve), parsedSell = Number(sellPercent);
  const weightedSale = side === "sell" && sellMode === "cash";
  const cashSaleKey = JSON.stringify([mode, effectiveAccount, selected?.id]);
  const cashSaleDraft = cashSaleDrafts[cashSaleKey];
  const cashTarget = cashSaleDraft?.target ?? "";
  const parsedTarget = Number(cashTarget);
  const { salePositions, saleWeights, saleItems } = useMemo(() => {
    const salePositions = selectedPositions.filter(position => position.quantity > 0);
    const saleWeights = cashSaleDraft?.weights ?? (weightedSale ? defaultSaleWeights(salePositions) : {});
    const saleItems = salePositions.map(({ symbol }) => ({ symbol, weight: Number.parseFloat(saleWeights[symbol] ?? "0") }));
    return { salePositions, saleWeights, saleItems };
  }, [selectedPositions, cashSaleDraft?.weights, weightedSale]);
  const saleWeightTotal = saleItems.reduce((sum, item) => sum + item.weight, 0);
  const plan = useMemo<BasketPlan>(() => {
    const emptyPlan = { orders: [], warnings: [], budget: 0, total: 0, residual: 0 };
    if (!selected) return { ...emptyPlan, errors: ["Create a basket to start."] };
    try {
      if (weightedSale) {
        if (!salePositions.length) return { ...emptyPlan, errors: ["Assign shares to this basket before planning a sale."] };
        return allocateWeightedSell(saleItems, salePositions, parsedTarget);
      }
      if (side === "sell") return allocateSell(salePositions.map(p => ({ symbol: p.symbol, weight: selected.items.find(item => item.symbol === p.symbol)?.weight ?? 0 })), selectedPositions.map(p => ({ symbol: p.symbol, quantity: p.quantity, availableQuantity: p.availableQuantity, price: p.price ?? 0 })), parsedSell);
      return (planBasketFunding as any)({ items: selected.items, holdings: selectedPositions, budget: parsedBudget, mode: allocationMode, cashReserve: parsedReserve, buyingPower: power, pendingBuys: pendingBuys ?? {} });
    } catch (e) { return { ...emptyPlan, errors: [(e as Error).message] }; }
  }, [selected, selectedPositions, pendingBuys, side, parsedBudget, parsedReserve, parsedSell, allocationMode, power, weightedSale, saleItems, salePositions, parsedTarget]);
  const cashSaleOrders = weightedSale ? new Map(plan.orders.map(order => [order.symbol, order])) : null;
  const hasCashSaleEstimate = weightedSale && (plan.total > 0 || plan.residual > 0);
  const validation = [...(plan.errors ?? [])];
  if (!bound) validation.unshift("Link this basket to the selected account before assigning shares or preparing trades.");
  if (!fresh) validation.unshift(mode === "live" && !connected ? "Connect Robinhood to load live holdings." : "Update holdings before preparing a trade.");
  if (snapshot?.issues?.length) validation.unshift("Match the basket records to Robinhood before preparing another trade.");
  if (mode === "live" && !tradingAvailable) validation.unshift("Select an account with trading access to prepare an order.");
  if (side === "buy" && (!valid(power) || !valid(parsedBudget) || parsedBudget <= 0 || !valid(parsedReserve) || parsedReserve < 0 || parsedBudget + parsedReserve > power + 0.000001)) validation.push("The investment and cash reserve must fit within current buying power.");
  const activeBaskets = list.baskets.filter(b => !b.archivedAt);
  const pricedBasketValues = snapshot?.baskets.filter(b => !b.archivedAt).map(b => b.marketValue) ?? [];
  const trackedValue = pricedBasketValues.every(valid) ? pricedBasketValues.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;
  const unassignedValues = snapshot?.unassigned.map(p => p.marketValue) ?? [];
  const unassignedValue = unassignedValues.every(valid) ? unassignedValues.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;
  const close = useCallback(() => { if (!busy) { setDialog(null); setDialogError(""); } }, [busy]);

  function publishDemo() {
    const demo = demoRef.current!; saveTrackedDemo(demo);
    const nextList = demo.book.list(), nextSnapshot = demo.book.snapshot(DEMO_TRACKED_ACCOUNT, demo.holdings);
    setLoadedScope(scopeRef.current); setList(nextList); setSnapshot({ ...nextSnapshot, buyingPower: demo.buyingPower, cashBuyingPower: demo.buyingPower, accountLabel: "Demo account" }); setFresh(true);
    return nextSnapshot;
  }
  function publishLiveSnapshot(nextSnapshot: Snapshot) {
    setSnapshot(nextSnapshot);
    setList(previous => {
      const byId = new Map(nextSnapshot.baskets.map(basket => [basket.id, basket]));
      const knownIds = new Set(previous.baskets.map(basket => basket.id));
      return { revision: nextSnapshot.revision, baskets: [...previous.baskets.filter(basket => basket.accountNumber !== accountNumber || byId.has(basket.id)).map(basket => byId.get(basket.id) ?? basket), ...nextSnapshot.baskets.filter(basket => !knownIds.has(basket.id))] };
    });
    setFresh(true);
  }
  async function reload() {
    const requestId = ++epoch.current, ownScope = scopeRef.current, currentRequest = () => requestId === epoch.current && ownScope === scopeRef.current;
    setLoading(true); setError(""); setFresh(false);
    try {
      if (mode === "demo") { demoRef.current ??= loadTrackedDemo(demoBuyingPower); publishDemo(); return; }
      const next = await request<BookList>("baskets", undefined, currentRequest); if (!currentRequest()) return;
      setLoadedScope(ownScope); setList(next);
      if (connected && accountNumber) {
        const nextSnapshot = await request<Snapshot>("basket-snapshot", { accountNumber }, currentRequest); if (!currentRequest()) return;
        publishLiveSnapshot(nextSnapshot);
      }
    } catch (e) { if (currentRequest()) setError((e as Error).message); }
    finally { if (currentRequest()) setLoading(false); }
  }
  useEffect(() => { setSnapshot(null); setList({ revision: 0, baskets: [] }); setSelectedId(""); setDialog(null); setBusy(""); setFresh(false); void reload(); return () => { epoch.current++; lifecycle.current++; }; }, [scope, canSave]);
  useEffect(() => { onListCount?.(activeBaskets.length); }, [activeBaskets.length, onListCount]);
  useEffect(() => { if (selected) setSelectedId(selected.id); }, [selected?.id]);
  useEffect(() => { setDialogError(""); setMessage(""); }, [selectedId]);
  const revision = snapshot && fresh ? snapshot.revision : list.revision;
  intentRef.current = JSON.stringify({ scope, basketId: selected?.id, revision, side, budget, reserve, sellPercent, allocationMode, useMargin, sellMode, ...(weightedSale && { cashTarget, saleItems }) });

  function updateCashSaleDraft(patch: CashSaleDraft) {
    setCashSaleDrafts(drafts => ({ ...drafts, [cashSaleKey]: { ...drafts[cashSaleKey], ...patch } }));
  }

  function openEditor(basket?: SavedBasket) { setEditor(basket ? { id: basket.id, name: basket.name, items: basket.items.map(i => ({ ...i })), accountNumber: basket.accountNumber } : { name: "", items: [], accountNumber: effectiveAccount || null }); setTicker(""); setDialogError(""); setDialog("editor"); }
  function openAssign(symbol = "") { const chosen = symbol || current?.holdings[0]?.symbol || snapshot?.unassigned[0]?.symbol || ""; setAssignSymbol(chosen); const existing = current?.holdings.find(p => p.symbol === chosen); setAssignQuantity(String(existing?.quantity ?? 0)); setDialogError(""); setDialog("assign"); }
  function openReconcile() { setAllocations(Object.fromEntries((snapshot?.baskets ?? []).filter(b => !b.archivedAt).map(b => [b.id, Object.fromEntries(b.holdings.map(p => [p.symbol, String(p.quantity)]))]))); setConfirmedMatch(false); setDialogError(""); setDialog("reconcile"); }
  async function mutate(operation: string, body: Record<string, unknown>) {
    const ownScope = scopeRef.current, ownLifecycle = lifecycle.current, currentRequest = () => ownScope === scopeRef.current && ownLifecycle === lifecycle.current;
    const previousIds = new Set(list.baskets.map(b => b.id));
    let resultingList: BookList | null = null;
    setBusy(operation); setDialogError(""); setError("");
    try {
      if (mode === "demo") {
        const demo = demoRef.current!;
        if (operation === "assign") demo.book.assign({ ...body, expectedRevision: revision, accountNumber: DEMO_TRACKED_ACCOUNT }, demo.holdings);
        else if (operation === "reconcile") demo.book.reconcile({ ...body, expectedRevision: revision, accountNumber: DEMO_TRACKED_ACCOUNT }, demo.holdings);
        else if (operation === "import") demo.book.importTemplates({ ...body, expectedRevision: revision });
        else demo.book[operation]({ ...body, expectedRevision: revision });
        demo.book.observe(DEMO_TRACKED_ACCOUNT, demo.holdings); publishDemo(); resultingList = demo.book.list();
      } else {
        const path = operation === "assign" ? "basket-assign" : operation === "reconcile" ? "basket-reconcile" : "baskets";
        const result = await request<any>(path, { ...body, expectedRevision: revision, ...(path === "baskets" ? { operation } : { accountNumber }) }, currentRequest);
        if (!currentRequest()) return;
        if (path === "baskets") { setList(result); resultingList = result; } else publishLiveSnapshot(result);
        if (path === "baskets") await reload();
      }
      if (!currentRequest()) return;
      if (operation === "save" || operation === "import" || operation === "restore") {
        setShowArchived(false);
        const nextId = operation === "restore" ? body.basketId : (body.basket as SavedBasket | undefined)?.id ?? resultingList?.baskets.find(b => !previousIds.has(b.id))?.id;
        if (typeof nextId === "string") setSelectedId(nextId);
      }
      setDialog(null); setMessage(operation === "assign" || operation === "reconcile" ? "Basket records updated. No trade was placed." : operation === "archive" ? "Basket archived. It can be restored below." : operation === "restore" ? "Basket restored." : "Basket allocations saved.");
    } catch (e) { if (currentRequest()) { setDialogError((e as Error).message); setError((e as Error).message); } }
    finally { if (currentRequest()) setBusy(""); }
  }
  async function readImport(file?: File) {
    if (!file) return;
    try {
      if (file.size > 150_000) throw new Error("Choose an allocation backup smaller than 150 KB.");
      const value = JSON.parse(await file.text());
      setImported(checkedImports(value?.baskets)); setDialogError(""); setDialog("import");
    } catch (e) { setError((e as Error).message); }
    if (fileRef.current) fileRef.current.value = "";
  }
  async function prepareReview() {
    if (!selected || validation.length || !plan.orders?.length) return;
    const ownScope = scopeRef.current, ownBasketId = selected.id, ownLifecycle = lifecycle.current, ownIntent = intentRef.current;
    const currentScope = () => ownScope === scopeRef.current && ownLifecycle === lifecycle.current;
    const currentRequest = () => currentScope() && ownIntent === intentRef.current;
    setBusy("review"); setError("");
    try {
      if (mode === "demo") {
        const orderRows = plan.orders.map(row => ({ symbol: row.symbol, side: row.side, type: "market", market_hours: "regular_hours", dollar_amount: row.dollarAmount === undefined ? undefined : row.dollarAmount.toFixed(2), quantity: row.quantity === undefined ? undefined : String(row.quantity), estimatedAmount: row.estimatedAmount ?? row.dollarAmount, order_checks: {}, ref_id: uuid() }));
        const demo = demoRef.current!;
        const warnings = [...plan.warnings];
        if (weightedSale && plan.residual > 0) warnings.push(`Estimated proceeds are ${money(plan.residual)} below the cash target.`);
        warnings.push("Synthetic prices and fills. This practice run changes only the demo basket records.");
        onReview({ reviewId: uuid(), expiresAt: new Date(Date.now() + 3600000).toISOString(), orders: orderRows, total: plan.total, ...(weightedSale && { sellTarget: plan.budget }), warnings, demo: true, basketName: selected.name, accountLabel: "Demo account", onDemoCommit: () => {
          const filled: { symbol: string; filledQuantity: string; averagePrice: string }[] = [];
          for (const row of orderRows) {
            const price = demo.holdings.find(p => p.symbol === row.symbol)?.price ?? 100;
            const quantity = row.side === "buy" ? Math.floor(Number(row.dollar_amount) / price * 1e6) / 1e6 : Number(row.quantity);
            if (quantity <= 0) continue;
            filled.push(applyTrackedDemoFill(demo, { basketId: ownBasketId, refId: row.ref_id, symbol: row.symbol, side: row.side, quantity, at: new Date().toISOString() }));
          }
          demo.book.observe(DEMO_TRACKED_ACCOUNT, demo.holdings); saveTrackedDemo(demo);
          return filled;
        } });
      } else {
        const saleInput = weightedSale ? { sellTarget: parsedTarget, sellWeights: saleItems } : { sellPercent: parsedSell };
        const result = await request<any>("review", { accountNumber, basketId: selected.id, expectedBasketRevision: revision, items: selected.items, action: side, allocationMode, budget: side === "buy" ? parsedBudget : 0, cashReserve: side === "buy" ? parsedReserve : 0, ...(side === "sell" && saleInput), useMargin }, currentRequest);
        if (!currentRequest()) return;
        onReview({ ...result, demo: false, basketName: selected.name, accountLabel });
      }
    } catch (e) { if (currentRequest() && (e as { code?: string }).code !== "UNSEEN_BATCH") setError((e as Error).message); }
    finally { if (currentScope()) setBusy(""); }
  }

  const allocationSymbols = [...new Set([...(snapshot?.exposure.map(p => p.symbol) ?? []), ...(snapshot?.baskets.flatMap(b => b.holdings.map(p => p.symbol)) ?? [])])].sort();
  const assignSymbols = [...new Set([...(selected?.items.map(i => i.symbol) ?? []), ...(current?.holdings.map(p => p.symbol) ?? []), ...(snapshot?.unassigned.map(p => p.symbol) ?? [])])].sort();
  const selectedAssigned = current?.holdings.find(p => p.symbol === assignSymbol)?.quantity ?? 0;
  const availableToAssign = Math.max(0, snapshot?.unassigned.find(p => p.symbol === assignSymbol)?.quantity ?? 0) + selectedAssigned;
  return <section className="tracked-workspace" aria-label="Tracked baskets">
    <div className="tracked-toolbar"><div className="tracked-storage"><span className={`connection-dot ${mode === "demo" || canSave ? "connected" : ""}`} /><div><strong>{mode === "demo" ? "Demo basket records" : "Private saved baskets"}</strong><small>{mode === "demo" ? "Synthetic holdings · Separate from Robinhood" : "Saved to your account · Available across devices"}</small></div></div><div className="tracked-toolbar-actions"><button className="button button-white button-small" disabled={loading || !!busy} onClick={reload}><RefreshCw size={15} className={loading ? "spin" : ""} />Update</button><button className="button button-primary button-small" disabled={loading || !!busy || (mode === "live" && !canSave)} onClick={() => openEditor()}><Plus size={16} />New basket</button></div></div>
    {error && <div className="notice notice-error" role="alert"><span>{error}</span><button className="text-link" disabled={loading || !!busy} onClick={reload}>Reload saved records</button></div>}
    {message && <div className="tracked-message" role="status"><Check size={16} />{message}<button className="icon-button" aria-label="Dismiss message" onClick={() => setMessage("")}><X size={14} /></button></div>}
    {mode === "live" && (!connected || !accountNumber) && <div className="tracked-onboarding"><Wallet size={24} /><div><h3>{connected ? "Choose an account to see its baskets" : "Save your mix. Connect when you’re ready."}</h3><p>{connected ? "Baskets stay linked to one account. Its holdings and available buying power will appear here." : "You can save allocations now. Connect Robinhood to assign existing shares and prepare reviewed trades."}</p></div><button className="button button-white" onClick={onChooseAccount}>{connected ? "Choose account" : "Connect Robinhood"}<ArrowRight size={16} /></button></div>}
    <div className="tracked-overview"><div><span>Tracked basket value</span><strong>{snapshot ? cash(trackedValue) : "—"}</strong><small>{snapshot ? `${snapshot.baskets.filter(b => !b.archivedAt).length} baskets in this account` : "Select an account to load holdings"}</small></div><div><span>Unassigned holdings</span><strong>{snapshot ? cash(unassignedValue) : "—"}</strong><small>{snapshot ? `${snapshot.unassigned.filter(p => p.quantity > 0).length} securities outside baskets` : "Existing shares stay unassigned"}</small></div><div><span>Available to invest</span><strong>{snapshot ? cash(power) : "—"}</strong><small>{mode === "live" && useMargin ? "Includes available margin" : "Cash-only buying power"}</small></div><div><span>Holdings updated</span><strong className="tracked-time">{snapshot ? at(snapshot.asOf) : "Not yet"}</strong><small>{loading ? "Updating account records…" : fresh ? mode === "demo" ? "Illustrative data" : accountLabel : snapshot ? "Previous update · Refresh needed" : "No live data loaded"}</small></div></div>
    {!!snapshot?.issues.length && <div className="tracked-mismatch" role="alert"><SlidersHorizontal size={21} /><div><h3>Some holdings need your review</h3><p>Robinhood’s quantities differ from the basket records. Match the records before preparing another basket trade.</p>{snapshot.issues.map((issue, index) => <p key={`${issue.symbol}-${index}`}><strong>{issue.symbol}</strong> · {issue.message}</p>)}</div><button className="button button-white" disabled={!fresh || !!busy} onClick={openReconcile}>Match holdings</button></div>}
    <div className="tracked-layout"><aside className="tracked-list"><div className="tracked-list-heading"><h2>{showArchived ? "Archived" : "Your baskets"}</h2><button className="icon-button" aria-label={showArchived ? "Show active baskets" : "Show archived baskets"} onClick={() => setShowArchived(v => !v)}><FolderArchive size={17} /></button></div>{loading && !list.baskets.length ? <div className="tracked-loading"><LoaderCircle size={20} className="spin" />Loading baskets…</div> : !visibleBaskets.length ? <div className="tracked-empty-small"><Layers3 size={27} /><h3>{showArchived ? "No archived baskets" : "Make room for your first mix"}</h3><p>{showArchived ? "Baskets you archive can be restored here." : "Save a new allocation or import a template you already made."}</p>{!showArchived && <button className="text-link" disabled={!!busy || (mode === "live" && !canSave)} onClick={() => openEditor()}>Create a basket<Plus size={14} /></button>}</div> : visibleBaskets.map((b, index) => { const recorded = snapshot?.baskets.find(row => row.id === b.id); return <button key={b.id} className={`tracked-basket-card ${selected?.id === b.id ? "selected" : ""}`} onClick={() => setSelectedId(b.id)}><span className="tracked-basket-icon" style={{ color: colours[index % colours.length] }}><Layers3 size={20} /></span><span><strong>{b.name}</strong><small>{b.archivedAt ? "Archived" : b.accountNumber === DEMO_TRACKED_ACCOUNT ? "Demo account" : b.accountNumber ? `Account ${mask(b.accountNumber)}` : "Allocation template"}</small>{recorded && <b>{cash(recorded.marketValue)}</b>}</span><ChevronRight size={16} /></button>; })}<div className="tracked-library-actions"><button onClick={() => { setImported(localBaskets.map(({ name, items }) => ({ name, items }))); setDialogError(""); setDialog("import"); }} disabled={!localBaskets.length || loading || !!busy || (mode === "live" && !canSave)}><Upload size={15} />Import browser templates<span>{localBaskets.length}</span></button><button disabled={loading || !!busy || (mode === "live" && !canSave)} onClick={() => fileRef.current?.click()}><Upload size={15} />Import allocation backup</button><button disabled={!activeBaskets.length} onClick={() => exportFile("Basket-Studio-Allocations.json", { version: 2, baskets: activeBaskets.map(({ name, items }) => ({ name, items })) })}><Download size={15} />Export allocations</button><button onClick={onOpenTemplates}><Pencil size={15} />Open local templates</button>{mode === "demo" && <button disabled={!!busy} onClick={() => { demoRef.current = resetTrackedDemo(demoBuyingPower); publishDemo(); setMessage("Demo baskets reset to the sample scenario."); }}><RefreshCw size={15} />Reset demo baskets</button>}</div></aside>
    <div className="tracked-main">{selected ? <><section className="card tracked-detail"><div className="tracked-detail-heading"><div><span className="eyebrow">{selected.accountNumber ? "TRACKED BASKET" : "SAVED ALLOCATION"}</span><h2>{selected.name}</h2><p>{bound ? "Filled trades and assigned shares belong to this basket." : selected.accountNumber ? `Choose account ${mask(selected.accountNumber)} to load these holdings.` : "Link this allocation to an account to begin tracking shares."}</p></div><div className="tracked-detail-actions"><button className="button button-white button-small" disabled={!!busy || !!selected.archivedAt || (mode === "live" && !canSave)} onClick={() => openEditor(selected)}><Pencil size={14} />Edit mix</button>{selected.archivedAt ? <button className="button button-white button-small" disabled={!!busy || (mode === "live" && !canSave)} onClick={() => mutate("restore", { basketId: selected.id })}>Restore</button> : <button className="icon-button" aria-label={`Archive ${selected.name}`} disabled={!!busy || (mode === "live" && !canSave)} onClick={() => { setDialogError(""); setDialog("archive"); }}><FolderArchive size={17} /></button>}</div></div><div className="tracked-basket-stats"><div><span>Basket value</span><strong>{bound && current ? cash(current.marketValue) : "—"}</strong></div><div><span>Open gain / loss</span><strong className={valid(current?.unrealizedGain) && current.unrealizedGain < 0 ? "tracked-negative" : "tracked-positive"}>{bound && current ? signed(current.unrealizedGain) : "—"}</strong></div><div><span>Realized while tracked</span><strong>{bound && current ? signed(current.realizedGain) : "—"}</strong></div></div><div className="tracked-allocation-bar" role="img" aria-label={`Target mix: ${selected.items.map(i => `${i.symbol} ${i.weight}%`).join(", ") || "No securities"}`}>{selected.items.filter(i => i.weight > 0).map((item, index) => <span key={item.symbol} style={{ width: `${item.weight}%`, background: colours[index % colours.length] }} />)}</div><div className="tracked-table-scroll"><table className="tracked-holdings-table"><thead><tr><th>Holding</th><th>Shares</th><th>Value</th><th>Target</th><th>Current</th><th>Difference</th></tr></thead><tbody>{[...new Set([...selected.items.map(i => i.symbol), ...selectedPositions.map(p => p.symbol)])].map((symbol, index) => { const position = selectedPositions.find(p => p.symbol === symbol), target = selected.items.find(i => i.symbol === symbol)?.weight ?? 0, drift = position?.drift; return <tr key={symbol}><th><span className="tracked-security-dot" style={{ background: colours[index % colours.length] }} />{symbol}</th><td>{bound && current ? shares(position?.quantity ?? 0) : "—"}</td><td>{bound && current ? cash(position?.marketValue ?? (position ? null : 0)) : "—"}</td><td>{pct(target)}</td><td>{bound && current ? pct(position?.currentWeight) : "—"}</td><td><span className={`tracked-drift ${valid(drift) && Math.abs(drift) >= 5 ? "off-target" : ""}`}>{bound && valid(drift) ? `${drift > 0 ? "+" : ""}${drift.toFixed(1)} pp` : "—"}</span></td></tr>; })}</tbody></table>{!selected.items.length && <p className="tracked-table-empty">Add stocks or ETFs with Edit mix to set your target percentages.</p>}</div><div className="tracked-detail-footer"><p>{current?.trackingNotice || "Assigned shares start at their assignment value. Basket tracking does not select tax lots."}</p><button className="text-link" disabled={!bound || !fresh || !!busy || !!snapshot?.issues.length || !!selected.archivedAt} onClick={() => openAssign()}>Assign existing shares<Plus size={14} /></button></div></section>
    {!selected.archivedAt && <section className="card tracked-funding"><div className="tracked-section-heading"><div><span className="eyebrow">YOUR NEXT MOVE</span><h2>{side === "buy" ? "Add to this basket" : "Sell tracked shares"}</h2></div><div className="trade-tabs" role="tablist" aria-label="Tracked basket trade direction"><button role="tab" aria-selected={side === "buy"} className={side === "buy" ? "active" : ""} onClick={() => setSide("buy")}><ArrowDownLeft size={15} />Buy</button><button role="tab" aria-selected={side === "sell"} className={side === "sell" ? "active sell" : ""} onClick={() => setSide("sell")}><ArrowUpRight size={15} />Sell</button></div></div>{side === "buy" ? <><div className="tracked-strategies"><button aria-pressed={allocationMode === "underweight"} className={allocationMode === "underweight" ? "selected" : ""} onClick={() => setAllocationMode("underweight")}><SlidersHorizontal size={20} /><span><strong>Bring holdings toward target</strong><small>Direct new money toward underweight holdings.</small></span>{allocationMode === "underweight" && <Check size={16} />}</button><button aria-pressed={allocationMode === "weights"} className={allocationMode === "weights" ? "selected" : ""} onClick={() => setAllocationMode("weights")}><Layers3 size={20} /><span><strong>Buy by target percentages</strong><small>Split this purchase using your saved mix.</small></span>{allocationMode === "weights" && <Check size={16} />}</button></div><div className="tracked-money-inputs"><label>Amount to invest<div><span>$</span><input type="number" min="0" step=".01" value={budget} onChange={e => setBudget(e.target.value)} /></div></label><label>{useMargin ? "Leave buying power unallocated" : "Keep in cash"}<div><span>$</span><input type="number" min="0" step=".01" value={reserve} onChange={e => setReserve(e.target.value)} /></div></label></div><div className="tracked-budget-shortcuts"><span>Use available {useMargin ? "buying power" : "cash"} after reserve</span>{[25, 50, 100].map(percent => <button key={percent} type="button" disabled={!fresh || !valid(power) || !valid(parsedReserve) || parsedReserve < 0 || parsedReserve >= (power ?? 0)} onClick={() => setBudget((Math.floor(Math.max(0, (power ?? 0) - parsedReserve) * percent) / 100).toFixed(2))}>{percent}%</button>)}</div>{mode === "live" && <label className="checkbox-label tracked-margin"><input type="checkbox" checked={useMargin} onChange={e => setUseMargin(e.target.checked)} /><span>Include available margin buying power</span></label>}</> : <>
      <div className="tracked-strategies" role="group" aria-label="Sale method">
        <button type="button" aria-pressed={sellMode === "percent"} className={sellMode === "percent" ? "selected" : ""} onClick={() => setSellMode("percent")}>
          <Layers3 size={20} />
          <span><strong>Percent of holdings</strong><small>Sell the same percentage of each holding.</small></span>
          {sellMode === "percent" && <Check size={16} />}
        </button>
        <button type="button" aria-pressed={sellMode === "cash"} className={sellMode === "cash" ? "selected" : ""} onClick={() => setSellMode("cash")}>
          <Wallet size={20} />
          <span><strong>Cash target</strong><small>Split a dollar target across your holdings.</small></span>
          {sellMode === "cash" && <Check size={16} />}
        </button>
      </div>
      <div className="tracked-sale">
        {weightedSale ? (
          <label>Cash to raise<div><span aria-hidden="true">$</span><input type="number" min=".01" step=".01" value={cashTarget} onChange={event => updateCashSaleDraft({ target: event.target.value })} /></div></label>
        ) : (
          <label>Percent of this basket’s available shares<div><input type="number" min="0" max="100" step="1" value={sellPercent} onChange={event => setSellPercent(event.target.value)} /><span>%</span></div></label>
        )}
        <p>Uses shares assigned to this basket, subject to Robinhood’s current available quantity. Other baskets keep their assigned shares.</p>
      </div>
    </>}
    <div className="tracked-plan">
      <div className="tracked-plan-heading"><strong>{side === "buy" ? "Purchase preview" : "Sale preview"}</strong><span>{plan.orders.length} separate orders</span></div>
      {weightedSale && salePositions.length > 0 ? <>
        <p>Set each holding’s share of the cash target. Sale weights must total 100%.</p>
        <div className="tracked-sale-weight-scroll">
          <table className="tracked-sale-weights">
            <thead><tr><th scope="col">Holding</th><th scope="col">Sale weight</th><th scope="col">Est. shares</th><th scope="col">Est. proceeds</th></tr></thead>
            <tbody>{salePositions.map(position => {
              const { symbol, availableQuantity } = position;
              const order = cashSaleOrders?.get(symbol);
              return <tr key={symbol}>
                <th scope="row">{symbol}<small>{shares(availableQuantity)} available</small></th>
                <td><label className="tracked-sale-weight-input">
                  <input type="number" min="0" max="100" step=".01" aria-label={`${symbol} sale weight`} value={saleWeights[symbol] ?? "0"} onChange={event => updateCashSaleDraft({ weights: { ...saleWeights, [symbol]: event.target.value } })} />
                  <span aria-hidden="true">%</span>
                </label></td>
                <td>{hasCashSaleEstimate ? shares(order?.quantity ?? 0) : "—"}</td>
                <td>{hasCashSaleEstimate ? cash(order?.estimatedAmount ?? 0) : "—"}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        <div className="tracked-sale-weight-total"><span>Total sale weight</span><strong>{valid(saleWeightTotal) ? `${Number(saleWeightTotal.toFixed(4))}%` : "—"}</strong></div>
      </> : plan.orders.length > 0 && <div className="tracked-plan-rows">{plan.orders.map(row => <div key={row.symbol}><strong>{row.symbol}</strong><span>{row.side === "sell" ? `${shares(row.quantity)} shares` : "Buy"}</span><b>{cash(row.estimatedAmount ?? row.dollarAmount)}</b></div>)}</div>}
      <div className="tracked-plan-total"><span>{side === "buy" ? "Planned investment" : weightedSale ? "Estimated gross proceeds" : "Estimated sale proceeds"}</span><strong>{weightedSale && !hasCashSaleEstimate ? "—" : cash(plan.total)}</strong></div>
      {side === "buy" && valid(plan.unspent) && plan.unspent > 0 && <p>{cash(plan.unspent)} remains unspent after minimum-order rounding.</p>}
      {weightedSale && plan.residual > 0 && <div className="tracked-plan-shortfall"><span>Estimated shortfall</span><strong>{cash(plan.residual)}</strong></div>}
    </div>
    {validation.length > 0 && <div className="inline-validation" role="status">{validation[0]}</div>}
    {weightedSale ? plan.warnings.length > 0 && <ul className="tracked-sale-warnings">{plan.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
      : !validation.length && plan.warnings.length > 0 && <div className="inline-validation warning">{plan.warnings[0]}</div>}
    <div className="tracked-trade-actions"><p><ShieldCheck size={15} />{mode === "demo" ? "Simulation only. Synthetic prices and fills." : "Fresh broker checks and your confirmation come next."}</p><button className="button button-primary" disabled={!!busy || loading || validation.length > 0 || !plan.orders.length} onClick={prepareReview}>{busy === "review" ? <LoaderCircle size={17} className="spin" /> : <ArrowRight size={17} />}Review {mode === "demo" ? "demo " : ""}{side === "buy" ? "purchases" : "sales"}</button></div></section>}</> : <section className="card tracked-first-basket"><div className="empty-icon"><Layers3 size={36} /></div><h2>{showArchived ? "No archived basket selected." : "A place for every part of your portfolio."}</h2><p>{showArchived ? "Switch back to your active baskets to view your current allocations and holdings." : "Create a basket, set its target mix, then assign existing shares or review a new purchase. Your other holdings remain in Unassigned."}</p>{showArchived ? <button className="button button-white" onClick={() => setShowArchived(false)}>Show active baskets<ArrowRight size={17} /></button> : <button className="button button-primary" disabled={loading || !!busy || (mode === "live" && !canSave)} onClick={() => openEditor()}>Create your first basket<Plus size={17} /></button>}</section>}
    {!!snapshot && <section className="card tracked-unassigned"><div className="tracked-section-heading"><div><span className="eyebrow">OUTSIDE YOUR BASKETS</span><h2>Unassigned holdings</h2><p>These shares stay in your account until you choose where to track them.</p></div><button className="text-link" disabled={!fresh || !!busy} onClick={openReconcile}>Match holdings<SlidersHorizontal size={14} /></button></div>{snapshot.unassigned.filter(p => p.quantity > 0).length ? <div className="tracked-unassigned-list">{snapshot.unassigned.filter(p => p.quantity > 0).map(position => <div key={position.symbol}><span className="tracked-ticker">{position.symbol.slice(0,2)}</span><div><strong>{position.symbol}</strong><small>{shares(position.quantity)} shares unassigned</small></div><b>{cash(position.marketValue)}</b><button className="button button-white button-small" disabled={!bound || !fresh || !!busy || !!snapshot.issues.length || !!selected?.archivedAt} onClick={() => openAssign(position.symbol)}>Assign<Plus size={14} /></button></div>)}</div> : <p className="tracked-table-empty">All reported shares have a basket assignment.</p>}</section>}
    <div className="tracked-performance-link"><ChartMark /><div><h3>See the result of your mix.</h3><p>Open Portfolio for basket history, return estimates, and combined exposure.</p></div><button className="text-link" onClick={onViewPerformance}>View performance<ArrowRight size={15} /></button></div></div></div>
    <input className="sr-only" ref={fileRef} type="file" accept="application/json,.json" onChange={e => readImport(e.target.files?.[0])} />
    {dialog === "editor" && <Dialog title={editor.id ? "Edit your basket" : "Create a tracked basket"} onClose={close}><form onSubmit={e => { e.preventDefault(); void mutate("save", { basket: editor }); }}><label className="field-label" htmlFor="tracked-name">Basket name</label><input id="tracked-name" className="text-input" maxLength={60} required value={editor.name} onChange={e => setEditor(value => ({ ...value, name: e.target.value }))} /><label className="field-label" htmlFor="tracked-account">Account for this basket</label><select id="tracked-account" className="text-input" value={editor.accountNumber ?? ""} onChange={e => setEditor(value => ({ ...value, accountNumber: e.target.value || null }))}><option value="">Keep as an unlinked allocation</option>{effectiveAccount && <option value={effectiveAccount}>{mode === "demo" ? "Demo account" : accountLabel}</option>}{editor.accountNumber && editor.accountNumber !== effectiveAccount && <option value={editor.accountNumber}>Linked account {mask(editor.accountNumber)}</option>}</select><p className="input-note">Choose an account before assigning shares or placing basket trades. An account with existing tracked holdings cannot be changed.</p><div className="tracked-editor-heading"><strong>Target mix</strong><span>{editor.items.reduce((sum, i) => sum + Number(i.weight || 0), 0).toFixed(2)}% of 100%</span></div><div className="tracked-editor-rows">{editor.items.map((item, index) => <div key={item.symbol}><strong>{item.symbol}</strong><label><input aria-label={`${item.symbol} target percentage`} type="number" min="0" max="100" step=".01" value={item.weight} onChange={e => setEditor(value => ({ ...value, items: value.items.map((row, n) => n === index ? { ...row, weight: Number(e.target.value) } : row) }))} /><span>%</span></label><button type="button" className="icon-button" aria-label={`Remove ${item.symbol}`} onClick={() => setEditor(value => ({ ...value, items: value.items.filter((_, n) => n !== index) }))}><X size={16} /></button></div>)}</div><div className="tracked-add-symbol"><input className="text-input" aria-label="Stock or ETF ticker to add" placeholder="Ticker, e.g. VOO" maxLength={10} value={ticker} onChange={e => setTicker(e.target.value.toUpperCase())} /><button type="button" className="button button-white" onClick={() => { const value = ticker.trim().toUpperCase(); if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(value)) { setDialogError("Enter a valid stock or ETF ticker."); return; } if (editor.items.some(i => i.symbol === value) || editor.items.length >= 20) { setDialogError("Use up to 20 unique securities in a basket."); return; } setEditor(b => ({ ...b, items: [...b.items, { symbol: value, weight: 0 }] })); setTicker(""); setDialogError(""); }}><Plus size={16} />Add</button><button type="button" className="text-link" disabled={!editor.items.length} onClick={() => setEditor(value => ({ ...value, items: value.items.map((item, i) => ({ ...item, weight: (Math.floor(10000 / value.items.length) + (i < 10000 % value.items.length ? 1 : 0)) / 100 })) }))}>Equal weights</button></div><p className="input-note">You can save an unfinished mix. Target weights must total 100% before preparing purchases.</p>{dialogError && <p className="form-error" role="alert">{dialogError}</p>}<div className="modal-actions"><button type="button" className="button button-white" disabled={!!busy} onClick={close}>Cancel</button><button className="button button-primary" disabled={!!busy}>{busy ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}Save basket</button></div></form></Dialog>}
    {dialog === "assign" && selected && <Dialog title={`Assign shares to ${selected.name}`} onClose={close}><form onSubmit={e => { e.preventDefault(); void mutate("assign", { basketId: selected.id, symbol: assignSymbol, quantity: Number(assignQuantity) }); }}><p className="connection-copy">This changes your basket records. It does not buy, sell, or move shares at Robinhood.</p><label className="field-label" htmlFor="assigned-symbol">Holding</label><select className="text-input" id="assigned-symbol" value={assignSymbol} onChange={e => { setAssignSymbol(e.target.value); setAssignQuantity(String(current?.holdings.find(p => p.symbol === e.target.value)?.quantity ?? 0)); }}>{assignSymbols.map(symbol => <option key={symbol}>{symbol}</option>)}</select><label className="field-label" htmlFor="assigned-quantity">Total shares assigned to this basket</label><input className="text-input" id="assigned-quantity" type="number" min="0" max={availableToAssign} step=".00000001" required value={assignQuantity} onChange={e => setAssignQuantity(e.target.value)} /><p className="input-note">Currently assigned: {shares(selectedAssigned)} · Maximum available for this basket: {shares(availableToAssign)}. Enter 0 to return its shares to Unassigned.</p><p className="input-note">New assignments begin tracking at their current value, not their original purchase cost.</p>{dialogError && <p className="form-error" role="alert">{dialogError}</p>}<div className="modal-actions"><button type="button" className="button button-white" disabled={!!busy} onClick={close}>Cancel</button><button className="button button-primary" disabled={!!busy || !assignSymbol}>{busy ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}Save assignment</button></div></form></Dialog>}
    {dialog === "reconcile" && snapshot && <Dialog title="Match basket records to your holdings" onClose={close}><form onSubmit={e => { e.preventDefault(); if (!confirmedMatch) return; const replacement = Object.fromEntries(Object.entries(allocations).map(([id, rows]) => [id, Object.fromEntries(Object.entries(rows).map(([symbol, quantity]) => [symbol, Number(quantity)]))])); void mutate("reconcile", { allocations: replacement, confirm: true }); }}><p className="connection-copy">Review every basket’s assigned quantities below. The total cannot exceed the shares Robinhood reports. Unallocated shares will appear in Unassigned. This does not place trades.</p><div className="tracked-reconcile-scroll"><table className="tracked-reconcile-table"><thead><tr><th>Holding</th><th>{mode === "demo" ? "Demo account total" : "Robinhood total"}</th>{snapshot.baskets.filter(b => !b.archivedAt).map(b => <th key={b.id}>{b.name}</th>)}</tr></thead><tbody>{allocationSymbols.map(symbol => { const actual = snapshot.exposure.find(p => p.symbol === symbol)?.quantity ?? snapshot.issues.find(p => p.symbol === symbol)?.actual ?? 0; return <tr key={symbol}><th>{symbol}</th><td>{shares(actual)}</td>{snapshot.baskets.filter(b => !b.archivedAt).map(b => <td key={b.id}><input aria-label={`${b.name} ${symbol} assigned shares`} type="number" min="0" max={Math.max(0, actual)} step=".00000001" value={allocations[b.id]?.[symbol] ?? "0"} onChange={e => setAllocations(value => ({ ...value, [b.id]: { ...value[b.id], [symbol]: e.target.value } }))} /></td>)}</tr>; })}</tbody></table></div><p className="input-note">This restarts tracking for all baskets in this account at current prices. Their previous basket charts and realized totals are replaced. This correction does not reconstruct missing trade or tax history.</p><label className="checkbox-label"><input type="checkbox" checked={confirmedMatch} onChange={e => setConfirmedMatch(e.target.checked)} /><span>I checked these quantities and want to replace this account’s assignments and restart basket tracking.</span></label>{dialogError && <p className="form-error" role="alert">{dialogError}</p>}<div className="modal-actions"><button type="button" className="button button-white" disabled={!!busy} onClick={close}>Cancel</button><button className="button button-primary" disabled={!!busy || !confirmedMatch}>{busy ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}Confirm corrected records</button></div></form></Dialog>}
    {dialog === "import" && <Dialog title="Import saved allocations" onClose={close}><p className="connection-copy">Add {(imported ?? []).length} allocation templates to {mode === "demo" ? "the demo" : "your private saved baskets"}. Holdings, past trades, and tax lots are not inferred from a template.</p><div className="tracked-import-preview">{(imported ?? []).map((b, i) => <div key={i}><strong>{b.name || "Unnamed basket"}</strong><span>{Array.isArray(b.items) ? `${b.items.length} securities` : "Invalid mix"}</span></div>)}</div><p className="input-note">Imported allocations start unlinked. Choose an account with Edit mix before assigning holdings or trading. Your original browser templates remain available.</p>{dialogError && <p className="form-error" role="alert">{dialogError}</p>}<div className="modal-actions"><button className="button button-white" disabled={!!busy} onClick={close}>Cancel</button><button className="button button-primary" disabled={!!busy || !imported?.length} onClick={() => mutate("import", { baskets: imported ?? [] })}>{busy ? <LoaderCircle size={16} className="spin" /> : <Upload size={16} />}Import allocations</button></div></Dialog>}
    {dialog === "archive" && selected && <Dialog title={`Archive ${selected.name}?`} onClose={close}><p className="connection-copy">Archived baskets can be restored. A basket with tracked shares must first release those shares to Unassigned. Archiving does not place trades or cancel open orders.</p>{dialogError && <p className="form-error" role="alert">{dialogError}</p>}<div className="modal-actions"><button className="button button-white" disabled={!!busy} onClick={close}>Keep basket</button><button className="button button-primary" disabled={!!busy} onClick={() => mutate("archive", { basketId: selected.id })}>{busy ? <LoaderCircle size={16} className="spin" /> : <FolderArchive size={16} />}Archive basket</button></div></Dialog>}
  </section>;
}

function ChartMark() { return <svg width="44" height="36" viewBox="0 0 44 36" aria-hidden="true"><path d="M2 30H42M2 4V30" fill="none" stroke="#244668" /><path d="M5 24L13 20L20 23L28 12L35 15L41 5" fill="none" stroke="#65d8ff" strokeWidth="2" /><circle cx="41" cy="5" r="3" fill="#65d8ff" /></svg>; }
