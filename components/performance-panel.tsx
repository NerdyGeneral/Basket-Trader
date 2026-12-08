"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDownRight, ArrowUpRight, ChartNoAxesCombined, ChevronRight, CircleHelp, Clock3, Crosshair, Layers3, LoaderCircle, RefreshCw, Search, Wallet } from "lucide-react";
import { demoPerformance, type DemoPerformanceSnapshot, type PerformanceData, type PerformancePoint, type PerformanceRange } from "../lib/performance-demo";
import { loadTrackedDemo } from "../lib/tracked-demo";
import "./performance.css";

const MARKET_TIME_ZONE = "America/New_York";
const STOCK_RANGES: PerformanceRange[] = ["1D", "1W", "1M", "3M", "1Y", "5Y"];
const PORTFOLIO_RANGES = ["1W", "1M", "3M", "1Y", "ALL"] as const;
type PortfolioRange = typeof PORTFOLIO_RANGES[number];
const PERIOD_DAYS: Record<PortfolioRange, number> = { "1W": 7, "1M": 30, "3M": 90, "1Y": 365, "ALL": Infinity };
const NAMES: Record<string, string> = { AAPL: "Apple", AMD: "AMD", MSFT: "Microsoft", NVDA: "NVIDIA", VOO: "Vanguard S&P 500 ETF", AMZN: "Amazon", GOOGL: "Alphabet", GOOG: "Alphabet", META: "Meta Platforms", TSLA: "Tesla", VTI: "Vanguard Total Stock Market ETF", QQQ: "Invesco QQQ", SPY: "SPDR S&P 500 ETF", HOOD: "Robinhood Markets" };
const COLORS = ["#65d8ff", "#779eff", "#b09aff", "#54bbdf", "#9bbbed", "#9cd9e8"];
const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const cash = (value: number | null | undefined, digits = 2) => valid(value) ? value.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }) : "Unavailable";
const percent = (value: number | null | undefined, signed = true) => valid(value) ? (signed && value > 0 ? "+" : "") + value.toFixed(2) + "%" : "—";
const signedCash = (value: number | null | undefined) => valid(value) ? (value > 0 ? "+" : value < 0 ? "−" : "") + cash(Math.abs(value)) : "Unavailable";
const tone = (value: number | null | undefined) => valid(value) && value < 0 ? "negative" : valid(value) && value > 0 ? "positive" : "neutral";
const shares = (value: number | null | undefined) => valid(value) ? value.toLocaleString("en-US", { maximumFractionDigits: 6 }) : "—";
const dateTime = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString("en-US", { timeZone: MARKET_TIME_ZONE, timeZoneName: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "Time unavailable";
function axisDate(value: string, short: boolean, includeYear: boolean) {
  const date = new Date(value);
  return short ? date.toLocaleTimeString("en-US", { timeZone: MARKET_TIME_ZONE, hour: "numeric", minute: "2-digit" }) : date.toLocaleDateString("en-US", { timeZone: MARKET_TIME_ZONE, month: "short", day: "numeric", ...(includeYear ? { year: "2-digit" as const } : {}) });
}
function cleanPoints(points: PerformancePoint[] | undefined) {
  if (!Array.isArray(points)) return [];
  const times = new Map<number, PerformancePoint>();
  for (const point of points) if (point && valid(point.value) && typeof point.at === "string" && Number.isFinite(Date.parse(point.at))) times.set(Date.parse(point.at), point);
  return [...times.entries()].sort((a, b) => a[0] - b[0]).map(([, point]) => point);
}

function Change({ amount, percentage, label }: { amount?: number | null; percentage?: number | null; label?: string }) {
  const value = amount ?? percentage;
  return <span className={"performance-change " + tone(value)}>
    {valid(value) && (value < 0 ? <ArrowDownRight size={16} /> : <ArrowUpRight size={16} />)}
    {amount !== undefined && <strong>{signedCash(amount)}</strong>}
    {percentage !== undefined && <span>{amount !== undefined ? "(" + percent(percentage) + ")" : percent(percentage)}</span>}
    {label && <small>{label}</small>}
  </span>;
}

function LineChart({ points, label, display = "price", baseline, compact = false, emptyTitle, emptyCopy, intraday = false }: {
  points: PerformancePoint[]; label: string; display?: "price" | "percent"; baseline?: number | null;
  compact?: boolean; emptyTitle: string; emptyCopy: string; intraday?: boolean;
}) {
  const [active, setActive] = useState<number | null>(null);
  const chartId = useId().replace(/:/g, "");
  const svgRef = useRef<SVGSVGElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState(900);
  const clean = useMemo(() => cleanPoints(points), [points]);
  const percentAvailable = valid(baseline) && baseline > 0;
  const values = useMemo(() => display === "percent" && !percentAvailable ? [] : clean.map(point => ({ ...point, plotted: display === "percent" ? (point.value / baseline! - 1) * 100 : point.value })), [clean, display, baseline, percentAvailable]);
  const current = values[active === null ? values.length - 1 : Math.max(0, Math.min(active, values.length - 1))];
  useEffect(() => { setActive(null); }, [points, display]);
  const hasChart = values.length >= 2;
  useEffect(() => {
    const element = svgRef.current;
    if (!element) return;
    const measure = () => setMeasuredWidth(Math.max(280, element.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasChart]);
  if (values.length < 2) return <div className={"performance-chart-empty " + (compact ? "compact" : "")}>
    <div className="performance-empty-orbit"><ChartNoAxesCombined size={29} /></div>
    <strong>{display === "percent" && clean.length > 0 && !percentAvailable ? "Percentage history is unavailable." : emptyTitle}</strong><p>{display === "percent" && clean.length > 0 && !percentAvailable ? "Robinhood did not provide a valid opening price for this range. Switch to the dollar view to inspect the available prices." : emptyCopy}</p>
    {values[0] && <span className="performance-first-point">First reading: {cash(values[0].value)} · {dateTime(values[0].at)}</span>}
  </div>;
  const width = measuredWidth, height = compact ? 240 : 270, left = 10, right = measuredWidth < 500 ? 58 : 72, top = 22, bottom = 38;
  const plotWidth = width - left - right, plotHeight = height - top - bottom;
  const minimum = Math.min(...values.map(point => point.plotted)), maximum = Math.max(...values.map(point => point.plotted));
  const padding = Math.max((maximum - minimum) * .18, Math.abs(maximum) * .003, display === "percent" ? .1 : .01);
  const low = minimum - padding, high = maximum + padding;
  const from = Date.parse(values[0].at), to = Date.parse(values[values.length - 1].at);
  const axisIndices = [...new Set([0, Math.floor((values.length - 1) / 2), values.length - 1])];
  const timeAxis = intraday || to - from < 86400000;
  const yearAxis = new Date(from).toLocaleDateString("en-US", { timeZone: MARKET_TIME_ZONE, year: "numeric" }) !== new Date(to).toLocaleDateString("en-US", { timeZone: MARKET_TIME_ZONE, year: "numeric" });
  const x = (point: typeof values[number]) => left + (Date.parse(point.at) - from) / Math.max(1, to - from) * plotWidth;
  const y = (point: typeof values[number]) => top + (high - point.plotted) / (high - low) * plotHeight;
  const line = values.map(point => x(point).toFixed(2) + "," + y(point).toFixed(2)).join(" ");
  const fill = left + "," + (height - bottom) + " " + line + " " + x(values[values.length - 1]).toFixed(2) + "," + (height - bottom);
  const ticks = Array.from({ length: 4 }, (_, index) => high - (high - low) * index / 3);
  const activeIndex = active === null ? values.length - 1 : Math.max(0, Math.min(active, values.length - 1));
  const tickText = (value: number) => display === "percent" ? value.toFixed(1) + "%" : Math.abs(value) >= 10000 ? "$" + (value / 1000).toFixed(1) + "k" : "$" + value.toFixed(Math.abs(value) < 100 ? 2 : 0);
  const choosePoint = (target: number) => {
    let closest = 0;
    for (let i = 1; i < values.length; i++) if (Math.abs(Date.parse(values[i].at) - target) < Math.abs(Date.parse(values[closest].at) - target)) closest = i;
    setActive(closest);
  };
  return <div className={"performance-chart " + (compact ? "compact" : "")}>
    <div className="performance-chart-readout" aria-live="polite"><span><Crosshair size={13} />{active === null ? "LATEST POINT" : "SELECTED POINT"}</span><strong>{display === "percent" ? percent(current.plotted) : cash(current.value)}</strong><small>{dateTime(current.at)}</small></div>
    <svg ref={svgRef} viewBox={"0 0 " + width + " " + height} role="img" aria-label={label + ". " + values.length + " observations. Use left and right arrow keys to inspect points."} tabIndex={0}
      onPointerMove={event => { const bounds = event.currentTarget.getBoundingClientRect(), px = (event.clientX - bounds.left) / bounds.width * width; choosePoint(from + Math.max(0, Math.min(1, (px - left) / plotWidth)) * (to - from)); }}
      onPointerLeave={() => setActive(null)}
      onKeyDown={event => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) { event.preventDefault(); setActive(event.key === "Home" ? 0 : event.key === "End" ? values.length - 1 : Math.max(0, Math.min(values.length - 1, activeIndex + (event.key === "ArrowLeft" ? -1 : 1)))); } }}>
      <defs><linearGradient id={chartId} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="var(--accent)" stopOpacity=".2" /><stop offset="100%" stopColor="var(--accent)" stopOpacity=".01" /></linearGradient></defs>
      {ticks.map((tick, index) => { const yy = top + plotHeight * index / 3; return <g key={index}><line x1={left} x2={width - right} y1={yy} y2={yy} className="performance-grid-line" /><text x={width - right + 14} y={yy + 4} className="performance-axis-label">{tickText(tick)}</text></g>; })}
      {display === "percent" && low <= 0 && high >= 0 && <line x1={left} x2={width - right} y1={top + high / (high - low) * plotHeight} y2={top + high / (high - low) * plotHeight} className="performance-baseline" />}
      <polygon points={fill} fill={"url(#" + chartId + ")"} />
      <polyline points={line} className="performance-chart-line" />
      {active !== null && <line x1={x(current)} x2={x(current)} y1={top} y2={height - bottom} className="performance-crosshair" />}
      <circle cx={x(current)} cy={y(current)} r="5.5" className="performance-point-halo" />
      <circle cx={x(current)} cy={y(current)} r="2.8" className="performance-point" />
      {axisIndices.map((index, position) => <text key={index} x={x(values[index])} y={height - 9} textAnchor={position === 0 ? "start" : position === axisIndices.length - 1 ? "end" : "middle"} className="performance-axis-label">{axisDate(values[index].at, timeAxis, yearAxis)}</text>)}
    </svg>
    <div className="performance-chart-hint"><Crosshair size={12} />Hover or focus the chart and use arrow keys to inspect each point.</div>
  </div>;
}

type PanelProps = {
  mode: "demo" | "live"; connected: boolean; accountNumber: string; accountLabel: string;
  demoBuyingPower: number; accountControls?: ReactNode; onChooseAccount: () => void; onOpenBaskets: () => void;
  requestPerformance: (input: { accountNumber: string; range: PerformanceRange; symbol?: string }, shouldSend?: () => boolean) => Promise<PerformanceData>;
};

export function PerformancePanel({ mode, connected, accountNumber, accountLabel, demoBuyingPower, accountControls, onChooseAccount, onOpenBaskets, requestPerformance }: PanelProps) {
  const identity = mode + "|" + (mode === "live" ? accountNumber + "|" + connected : "sample");
  const [selection, setSelection] = useState({ identity: "", symbol: "", range: "1M" as PerformanceRange });
  const [portfolioRange, setPortfolioRange] = useState<PortfolioRange>("1M");
  const [display, setDisplay] = useState<"price" | "percent">("price");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"symbol" | "value" | "gain">("value");
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ identity: string; data: PerformanceData } | null>(null);
  const [demoSnapshot, setDemoSnapshot] = useState<DemoPerformanceSnapshot | null>(null);
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  const requestRef = useRef(0);
  const symbol = selection.identity === identity ? selection.symbol : "", range = selection.identity === identity ? selection.range : "1M";
  const demo = useMemo(() => mode === "demo" && demoSnapshot ? demoPerformance(symbol || "AAPL", range, demoBuyingPower, demoSnapshot) : null, [mode, symbol, range, demoBuyingPower, demoSnapshot]);
  const data = mode === "demo" ? demo : result?.identity === identity ? result.data : null;

  useEffect(() => {
    if (mode !== "demo") return;
    const session = loadTrackedDemo(demoBuyingPower);
    setDemoSnapshot({ holdings: session.holdings, buyingPower: session.buyingPower, asOf: new Date().toISOString() });
  }, [mode, demoBuyingPower]);

  useEffect(() => {
    const requestId = ++requestRef.current;
    setError("");
    if (mode === "demo" || !connected || !accountNumber) { setResult(null); setPending(false); return; }
    setPending(true);
    void requestPerformance({ accountNumber, range, ...(symbol ? { symbol } : {}) }, () => requestId === requestRef.current).then(next => {
      if (requestId !== requestRef.current) return;
      if (!next || !Array.isArray(next.holdings) || !next.portfolioHistory || !next.equitySummary) throw new Error("The account performance response could not be read.");
      setResult({ identity, data: next });
    }).catch(reason => { if (requestId === requestRef.current) setError(reason instanceof Error ? reason.message : "Performance could not be refreshed."); }).finally(() => { if (requestId === requestRef.current) setPending(false); });
    return () => { requestRef.current += 1; };
  }, [identity, mode, connected, accountNumber, symbol, range, revision, requestPerformance]);

  const holdings = data?.holdings ?? [];
  const holdingsKnown = !!data && data.holdingsAvailable !== false;
  const selectedSymbol = symbol || data?.stockHistory?.symbol || holdings[0]?.symbol || "";
  const selected = holdings.find(row => row.symbol === selectedSymbol);
  const stock = data?.stockHistory?.symbol === selectedSymbol && data.stockHistory.range === range ? data.stockHistory : null;
  const filtered = useMemo(() => [...holdings].filter(row => !query || row.symbol.toLowerCase().includes(query.toLowerCase()) || (NAMES[row.symbol] ?? "").toLowerCase().includes(query.toLowerCase())).sort((a, b) => sort === "symbol" ? a.symbol.localeCompare(b.symbol) : ((sort === "gain" ? b.unrealizedGain : b.marketValue) ?? -Infinity) - ((sort === "gain" ? a.unrealizedGain : a.marketValue) ?? -Infinity) || a.symbol.localeCompare(b.symbol)), [holdings, query, sort]);
  const portfolioPoints = useMemo(() => {
    const points = cleanPoints(data?.portfolioHistory.points), latest = points.length ? Date.parse(points[points.length - 1].at) : Date.now();
    return points.filter(point => Date.parse(point.at) >= latest - PERIOD_DAYS[portfolioRange] * 86400000);
  }, [data?.portfolioHistory.points, portfolioRange]);
  const valueChange = portfolioPoints.length >= 2 ? portfolioPoints[portfolioPoints.length - 1].value - portfolioPoints[0].value : null;
  const valuePercent = portfolioPoints.length >= 2 && portfolioPoints[0].value > 0 ? (portfolioPoints[portfolioPoints.length - 1].value / portfolioPoints[0].value - 1) * 100 : null;
  const equity = data?.equitySummary;
  const ready = mode === "demo" || connected && !!accountNumber;
  const selectSymbol = (next: string) => setSelection(previous => ({ identity, symbol: next, range: previous.identity === identity ? previous.range : range }));
  const setRange = (next: PerformanceRange) => setSelection(previous => ({ identity, symbol: previous.identity === identity && previous.symbol ? previous.symbol : selectedSymbol, range: next }));
  const reloadHoldings = () => { setSelection({ identity, symbol: "", range }); setRevision(value => value + 1); };

  return <section className="performance-panel" aria-label="Portfolio performance">
    {mode === "live" && accountControls}
    <div className="performance-toolbar"><div className="performance-source"><span className={"performance-source-dot " + (mode === "demo" ? "sample" : "")} /><span>{mode === "demo" ? "DEMO / ILLUSTRATIVE DATA" : ready ? accountLabel : "NO ACCOUNT SELECTED"}</span>{data && <small><Clock3 size={12} />{mode === "demo" ? "Sample snapshot" : "Retrieved"} {dateTime(data.asOf)}</small>}</div><div className="performance-toolbar-actions"><button className="button button-white button-small" onClick={onOpenBaskets}><Layers3 size={14} />My baskets<ChevronRight size={14} /></button>{mode === "live" && <button className="button button-white button-small" onClick={reloadHoldings} disabled={!ready || pending}><RefreshCw size={14} className={pending ? "spin" : ""} />{pending ? "Refreshing…" : "Refresh performance"}</button>}</div></div>
    {error && <div className="notice notice-error performance-error" role="alert"><span>{data ? "The refresh failed. The last retrieved values remain below. " : ""}{error}</span><button className="text-link" onClick={reloadHoldings} disabled={pending}>Try again<RefreshCw size={14} /></button></div>}
    {!ready ? <div className="performance-connect-empty"><div className="performance-empty-orbit"><ChartNoAxesCombined size={34} /></div><span className="eyebrow">YOUR PORTFOLIO, ON SCREEN</span><h2>{connected ? "Choose an account to see your holdings." : "Connect Robinhood to see your portfolio."}</h2><p>View account value, each stock’s unrealized gain or loss, and historical stock prices from your selected account.</p><button className="button button-primary" onClick={onChooseAccount}>{connected ? "Choose an account" : "Connect Robinhood"}<ArrowUpRight size={16} /></button></div> : <>
      <div className="performance-metrics">
        <section className="performance-metric"><div><span>Account value</span><Wallet size={16} /></div><strong>{pending && !data ? "Loading…" : cash(data?.accountValue)}</strong><small>Investments and cash in this account</small></section>
        <section className="performance-metric"><div><span>Open stock positions P&amp;L</span><ChartNoAxesCombined size={16} /></div><strong className={tone(equity?.unrealizedGain)}>{pending && !data ? "Loading…" : signedCash(equity?.unrealizedGain)}</strong><small><b className={tone(equity?.unrealizedGainPercent)}>{percent(equity?.unrealizedGainPercent)}</b> {equity?.complete ? "against current cost basis" : equity ? equity.pricedCount + " of " + equity.totalCount + " positions priced · total incomplete" : "Unrealized gains and losses"}</small></section>
        <section className="performance-metric"><div><span>Cash-only buying power</span><Crosshair size={16} /></div><strong>{pending && !data ? "Loading…" : cash(data?.cashBuyingPower)}</strong><small>Available without additional margin</small></section>
        <section className="performance-metric"><div><span>Stocks &amp; ETFs held</span><Layers3 size={16} /></div><strong>{pending && !data ? "…" : data && data.holdingsAvailable !== false ? holdings.length : "—"}<em>positions</em></strong><small>Across your selected account</small></section>
      </div>
      <section className="performance-card portfolio-chart-card">
        <div className="performance-card-heading"><div><span className="performance-kicker">ACCOUNT MONITOR</span><h2>Portfolio value over time</h2><div className="performance-heading-meta">{portfolioPoints.length >= 2 && <Change amount={valueChange} percentage={valuePercent} label="recorded value change" />}{portfolioPoints.length < 2 && <span className="performance-history-badge">History starts with your first reading</span>}</div></div><div className="performance-range-group" aria-label="Account value time range">{PORTFOLIO_RANGES.map(item => <button key={item} aria-pressed={portfolioRange === item} className={portfolioRange === item ? "active" : ""} onClick={() => setPortfolioRange(item)}>{item}</button>)}</div></div>
        <LineChart points={portfolioPoints} label="Recorded portfolio account value" emptyTitle={pending && !data ? "Loading account value…" : !data || data.accountAvailable === false ? "Account value could not be loaded." : portfolioPoints.length === 1 ? "Your first reading is saved." : "Your account history starts here."} emptyCopy={pending && !data ? "Retrieving the selected account’s current values." : !data || data.accountAvailable === false ? "Refresh performance to try retrieving your account value again." : "Refresh on another visit to add a reading. The chart grows as Basket Studio records your account value."} />
        <div className="performance-chart-footnote"><CircleHelp size={14} /><p>{mode === "demo" ? data?.portfolioHistory.notice : "This chart records account value when you refresh. Deposits and withdrawals change its value; it is not a cash-flow-adjusted investment return. Earlier Robinhood account history is not supplied by this connection."}</p><span>{portfolioPoints.length} readings</span></div>
      </section>
      <div className="performance-detail-grid">
        <section className="performance-card holdings-card">
          <div className="performance-card-heading"><div><span className="performance-kicker">POSITION DETAIL</span><h2>Your stocks &amp; ETFs <span className="performance-count">{holdingsKnown ? holdings.length : "—"}</span></h2><p>Select a position to inspect its price history.</p></div></div>
          <div className="performance-holdings-tools"><label className="performance-search"><Search size={15} /><input aria-label="Find a holding" placeholder="Find a holding…" value={query} onChange={event => setQuery(event.target.value)} /></label><select aria-label="Sort holdings" value={sort} onChange={event => setSort(event.target.value as typeof sort)}><option value="value">By value</option><option value="gain">By gain / loss</option><option value="symbol">A–Z</option></select></div>
          <div className="performance-holdings-scroll" tabIndex={0} role="region" aria-label="Holdings table. Scroll horizontally to inspect all columns."><table className="performance-holdings-table"><thead><tr><th>Security</th><th>Value</th><th>Unrealized P&amp;L</th><th>Day price</th></tr></thead><tbody>{filtered.map((row, index) => <tr key={row.symbol} className={row.symbol === selectedSymbol ? "selected" : ""}><td><button aria-label={"View " + row.symbol + " price chart"} aria-pressed={row.symbol === selectedSymbol} onClick={() => selectSymbol(row.symbol)}><span className="performance-security-mark" style={{ "--security-color": COLORS[index % COLORS.length] } as React.CSSProperties}>{row.symbol.slice(0, 1)}</span><span><strong>{row.symbol}</strong><small>{shares(row.quantity)} shares</small></span><ChevronRight className="performance-row-chevron" size={13} /></button></td><td><strong>{cash(row.marketValue)}</strong><small>{cash(row.price)} / share</small></td><td className={tone(row.unrealizedGain)}><strong>{signedCash(row.unrealizedGain)}</strong><small>{percent(row.unrealizedGainPercent)}</small></td><td className={tone(row.dayChangePercent)}>{percent(row.dayChangePercent)}</td></tr>)}</tbody></table></div>
          {!filtered.length && <div className="performance-no-holdings"><Search size={22} /><strong>{pending && !data ? "Loading your holdings…" : !holdingsKnown ? "Holdings could not be loaded" : query ? "No matching holdings" : "No open stock or ETF positions"}</strong><p>{!holdingsKnown ? "Refresh performance to try retrieving your positions again." : query ? "Try another ticker or company name." : "Stocks and ETFs you hold in this account will appear here."}</p></div>}
          <div className="performance-position-note"><CircleHelp size={14} /><p>Unrealized P&amp;L compares your current position value with its cost basis. Day price shows the stock’s market move, not your personal daily return. Realized gains, dividends, fees and other asset classes are not included.</p></div>
        </section>
        <section className="performance-card stock-chart-card">
          <div className="performance-stock-heading"><div><span className="performance-kicker">PRICE HISTORY</span><div className="performance-stock-name"><h2>{selectedSymbol || "Select a holding"}</h2>{selectedSymbol && <span>{NAMES[selectedSymbol] ?? "Stock / ETF"}</span>}</div></div>{selected && <span className="performance-owned-tag">{shares(selected.quantity)} shares held</span>}</div>
          <div className="performance-stock-quote"><div className="performance-stock-price"><small>{stock?.available && valid(stock.endPrice) ? "LAST CHART CLOSE" : "LATEST QUOTE"}</small><strong>{cash(stock?.endPrice ?? selected?.price)}</strong></div>{stock?.available && <Change amount={stock.change} percentage={stock.changePercent} label="range price change" />}{pending && <span className="performance-chart-loading"><LoaderCircle size={13} className="spin" />Loading chart</span>}</div>
          <div className="performance-stock-controls"><div className="performance-range-group" aria-label="Stock price time range">{STOCK_RANGES.map(item => <button key={item} aria-pressed={range === item} className={range === item ? "active" : ""} onClick={() => setRange(item)} disabled={!selectedSymbol}>{item}</button>)}</div><div className="performance-display-switch" aria-label="Chart display"><button aria-label="Show dollar prices" aria-pressed={display === "price"} className={display === "price" ? "active" : ""} onClick={() => setDisplay("price")}>$</button><button aria-label="Show percentage change" aria-pressed={display === "percent"} className={display === "percent" ? "active" : ""} onClick={() => setDisplay("percent")}>%</button></div></div>
          <LineChart points={stock?.points ?? []} label={(selectedSymbol || "Selected stock") + " historical price"} display={display} baseline={stock?.startPrice} compact intraday={range === "1D"}
            emptyTitle={pending ? "Loading price history…" : stock?.available && cleanPoints(stock.points).length === 1 ? "One price reading is available." : selectedSymbol ? "Price history is unavailable." : "Choose a stock to see its chart."}
            emptyCopy={pending ? "Retrieving historical prices for this position." : stock?.available && cleanPoints(stock.points).length === 1 ? "A second reading is needed to draw a line. Try a longer range or refresh when more prices are available." : selectedSymbol ? stock?.notice || "Robinhood did not return usable history for this range. Try another range or refresh the account." : "Select a position from your holdings to view its price history."} />
          {stock && <p className="performance-stock-notice">{stock.notice || "Split-adjusted stock prices. Price change is separate from your holding’s gain or loss."}</p>}
          {selected && <div className="performance-selected-stats"><div><span>Average cost</span><strong>{cash(selected.averageCost)}</strong></div><div><span>Position value</span><strong>{cash(selected.marketValue)}</strong></div><div><span>Your unrealized P&amp;L</span><strong className={tone(selected.unrealizedGain)}>{signedCash(selected.unrealizedGain)}</strong><small className={tone(selected.unrealizedGainPercent)}>{percent(selected.unrealizedGainPercent)}</small></div><div><span>Quote time</span><strong className="performance-quote-time">{dateTime(selected.priceAsOf)}</strong></div></div>}
        </section>
      </div>
      {data?.warnings && data.warnings.length > 0 && <div className="performance-data-notices"><CircleHelp size={16} /><div><strong>Data notes</strong>{data.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</div></div>}
      <div className="performance-bottom-note"><span><span className="performance-source-dot" />{mode === "demo" ? "ILLUSTRATIVE DATA / NO LIVE ACCOUNT" : "ROBINHOOD / REFRESH TO UPDATE"}</span><p>These charts show the selected account. My baskets tracks assigned shares within it; local templates only store allocations. Basket assignments do not select broker tax lots.</p></div>
    </>}
  </section>;
}
