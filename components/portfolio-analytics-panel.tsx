"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowDownLeft, ArrowUpRight, ChartNoAxesCombined, Check, CircleHelp, Layers3, LoaderCircle, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import type { AnalyticsData, AnalyticsInput, AnalyticsPoint, AnalyticsRange, CashFlowRecord } from '../lib/analytics-types';
import { ANALYTICS_DEMO_ACCOUNT, demoAnalytics, initialAnalyticsDemoState } from '../lib/analytics-demo';
import { loadTrackedDemo, type TrackedDemo } from '../lib/tracked-demo';
import { recordCashFlow, removeCashFlow } from '../lib/portfolio-analytics.mjs';
import './portfolio-analytics.css';

type Props = {
  mode: 'demo' | 'live'; connected: boolean; accountNumber: string;
  requestAnalytics: (input: AnalyticsInput, shouldSend?: () => boolean) => Promise<AnalyticsData>;
  requestCashFlow: (input: Record<string, unknown>) => Promise<unknown>;
};
const RANGES: AnalyticsRange[] = ['1W', '1M', '3M', '1Y', 'ALL'];
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const cash = (value: unknown) => finite(value) ? value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }) : 'Unavailable';
const pct = (value: unknown) => finite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(2)}%` : 'Unavailable';
const qty = (value: unknown) => finite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: 6 }) : '—';
const tone = (value: unknown) => finite(value) && value < 0 ? 'analytics-negative' : finite(value) && value > 0 ? 'analytics-positive' : '';
const date = (value: string | null | undefined, time = false) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', ...(time ? { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' as const } : {}) }) : 'Not yet recorded';
const localInputTime = (value: number) => { const d = new Date(value); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

function ResultsChart({ points, comparison, percent, label, comparisonLabel }: { points: AnalyticsPoint[]; comparison: AnalyticsPoint[]; percent: boolean; label: string; comparisonLabel: string }) {
  const [cursor, setCursor] = useState<number | null>(null);
  const id = useId().replaceAll(':', '');
  const clean = points.filter(point => finite(point.value) && Number.isFinite(Date.parse(point.at))).sort((a, b) => a.at.localeCompare(b.at));
  const first = clean[0], last = clean.at(-1);
  const overlay = percent && first && last ? comparison.filter(point => finite(point.value) && Date.parse(point.at) >= Date.parse(first.at) && Date.parse(point.at) <= Date.parse(last.at)) : [];
  const available = clean.length >= 2 && first && last && Date.parse(last.at) > Date.parse(first.at);
  const width = 760, height = 270, left = 18, right = 86, top = 18, bottom = 34;
  if (!available) return <div className="analytics-chart-empty"><ChartNoAxesCombined size={29} /><strong>{percent ? 'A return estimate needs complete records.' : clean.length === 1 ? 'Your first reading is recorded.' : 'Your chart starts with recorded values.'}</strong><p>{percent ? 'Choose value to see the recorded history. Account return also needs confirmation of all cash flows in the period.' : 'Refresh on another visit to add a second reading. Earlier history is not reconstructed from today’s holdings.'}</p></div>;
  const numbers = [...clean, ...overlay].map(point => point.value), minimum = Math.min(...numbers), maximum = Math.max(...numbers);
  const pad = Math.max((maximum - minimum) * .18, percent ? .25 : Math.max(1, maximum * .005));
  const low = minimum - pad, high = maximum + pad;
  const begin = Date.parse(first.at), duration = Date.parse(last.at) - begin;
  const x = (point: AnalyticsPoint) => left + (Date.parse(point.at) - begin) / duration * (width - left - right);
  const y = (point: AnalyticsPoint) => top + (high - point.value) / (high - low) * (height - top - bottom);
  const line = (values: AnalyticsPoint[]) => values.map(point => `${x(point)},${y(point)}`).join(' ');
  const index = cursor === null ? clean.length - 1 : Math.max(0, Math.min(clean.length - 1, cursor));
  const selected = clean[index];
  const chooseTime = (value: number) => { let nearest = 0; for (let i = 1; i < clean.length; i += 1) if (Math.abs(Date.parse(clean[i].at) - value) < Math.abs(Date.parse(clean[nearest].at) - value)) nearest = i; setCursor(nearest); };
  return <div className="analytics-chart">
    <div className="analytics-chart-current" aria-live="polite"><span>{label}</span><strong>{percent ? pct(selected.value) : cash(selected.value)}</strong><small>{date(selected.at, true)}</small></div>
    <svg className="analytics-plot" viewBox={`0 0 ${width} ${height}`} tabIndex={0} role="img" aria-label={`${label}. ${clean.length} recorded points. Use left and right arrows to inspect.`}
      onPointerMove={event => { const box = event.currentTarget.getBoundingClientRect(); const px = (event.clientX - box.left) / box.width * width; chooseTime(begin + Math.max(0, Math.min(1, (px - left) / (width - left - right))) * duration); }}
      onPointerLeave={() => setCursor(null)} onKeyDown={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); setCursor(event.key === 'Home' ? 0 : event.key === 'End' ? clean.length - 1 : Math.max(0, Math.min(clean.length - 1, index + (event.key === 'ArrowLeft' ? -1 : 1)))); } }}>
      <defs><linearGradient id={`analytics-fill-${id}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#65d8ff" stopOpacity=".18" /><stop offset="100%" stopColor="#65d8ff" stopOpacity="0" /></linearGradient></defs>
      {[0, 1, 2, 3].map(tick => { const value = high - (high - low) * tick / 3, yy = top + (height - top - bottom) * tick / 3; return <g key={tick}><line x1={left} x2={width - right} y1={yy} y2={yy} className="analytics-gridline" /><text x={width - right + 12} y={yy + 4} className="analytics-axis">{percent ? `${value.toFixed(1)}%` : value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })}</text></g>; })}
      <polygon points={`${left},${height - bottom} ${line(clean)} ${width - right},${height - bottom}`} fill={`url(#analytics-fill-${id})`} />
      <polyline points={line(clean)} className="analytics-main-line" />
      {overlay.length >= 2 && <polyline points={line(overlay)} className="analytics-benchmark-line" />}
      {cursor !== null && <line x1={x(selected)} x2={x(selected)} y1={top} y2={height - bottom} className="analytics-cursor" />}
      <circle cx={x(selected)} cy={y(selected)} r="4" fill="#65d8ff" stroke="#0a1528" strokeWidth="2" />
      <text x={left} y={height - 10} className="analytics-axis">{date(first.at)}</text><text x={width - right} y={height - 10} textAnchor="end" className="analytics-axis">{date(last.at)}</text>
    </svg>
    <div className="analytics-legend"><span><i />{label}</span>{overlay.length >= 2 && <span><i className="comparison" />{comparisonLabel} price change</span>}<small>Hover or use arrow keys</small></div>
  </div>;
}

export function PortfolioAnalyticsPanel({ mode, connected, accountNumber, requestAnalytics, requestCashFlow }: Props) {
  const [range, setRange] = useState<AnalyticsRange>('1M'), [benchmark, setBenchmark] = useState('SPY'), [scope, setScope] = useState('account'), [display, setDisplay] = useState<'value' | 'return'>('value');
  const [confirmed, setConfirmed] = useState(false), [revision, setRevision] = useState(0), [pending, setPending] = useState(false), [error, setError] = useState('');
  const [confirmationWindow, setConfirmationWindow] = useState<{ startAt: string; endAt: string } | null>(null);
  const [confirmationRevision, setConfirmationRevision] = useState<number | null>(null);
  const [saved, setSaved] = useState<{ identity: string; data: AnalyticsData } | null>(null), [demoState, setDemoState] = useState(initialAnalyticsDemoState);
  const [demoSession, setDemoSession] = useState<TrackedDemo | null>(null), [demoNow, setDemoNow] = useState(0);
  const [flowOpen, setFlowOpen] = useState(false), [flowType, setFlowType] = useState<'deposit' | 'withdrawal'>('deposit'), [flowAmount, setFlowAmount] = useState(''), [flowAt, setFlowAt] = useState(''), [flowNote, setFlowNote] = useState(''), [saving, setSaving] = useState(false), [flowError, setFlowError] = useState(''), [removing, setRemoving] = useState<string | null>(null);
  const request = useRef(0), mutation = useRef(0), pendingFlow = useRef<{ signature: string; id: string } | null>(null), formId = useId().replaceAll(':', '');
  const context = `${mode}|${accountNumber}|${connected}`, activeContext = useRef(context);
  activeContext.current = context;
  const identity = `${context}|${range}|${benchmark}|${confirmed}|${confirmed ? confirmationWindow?.startAt : ''}|${confirmed ? confirmationWindow?.endAt : ''}|${confirmed ? confirmationRevision : ''}`;
  const ready = mode === 'demo' || connected && !!accountNumber;
  const demo = useMemo(() => mode === 'demo' && demoSession && demoNow ? demoAnalytics(range, benchmark || null, demoState, demoSession, demoNow) : null, [mode, range, benchmark, demoState, demoSession, demoNow]);
  const data = mode === 'demo' ? demo : saved?.identity === identity ? saved.data : null;
  const setPeriod = (value: AnalyticsRange) => { setRange(value); setConfirmed(false); };
  const refresh = () => { setConfirmed(false); setRevision(value => value + 1); };

  useEffect(() => { mutation.current += 1; setSaving(false); setConfirmed(false); setConfirmationWindow(null); setScope('account'); setFlowOpen(false); setRemoving(null); setFlowError(''); pendingFlow.current = null; }, [mode, accountNumber, connected]);
  useEffect(() => { if (mode === 'demo') { setDemoSession(loadTrackedDemo(1000)); setDemoNow(Date.now()); } }, [mode, revision]);
  useEffect(() => () => { mutation.current += 1; }, []);
  useEffect(() => {
    const sequence = ++request.current;
    setError('');
    if (mode === 'demo' || !connected || !accountNumber) { setPending(false); setSaved(null); return; }
    setPending(true);
    void requestAnalytics({ accountNumber, range, benchmark: benchmark || null, flowsConfirmed: confirmed, ...(confirmed && confirmationWindow && confirmationRevision !== null ? { confirmationWindow, confirmationRevision } : {}) }, () => sequence === request.current && activeContext.current === context).then(value => {
      if (sequence !== request.current) return;
      if (!value || !value.account || !Array.isArray(value.account.points) || !Array.isArray(value.baskets) || !Array.isArray(value.exposure)) throw new Error('The results response could not be read.');
      setSaved({ identity, data: value });
    }).catch(reason => { if (sequence === request.current) setError(reason instanceof Error ? reason.message : 'Results could not be refreshed.'); }).finally(() => { if (sequence === request.current) setPending(false); });
    return () => { request.current += 1; };
  }, [mode, connected, accountNumber, range, benchmark, confirmed, confirmationWindow, confirmationRevision, revision, requestAnalytics, identity, context]);

  const selected = data?.baskets.find(basket => basket.id === scope);
  const chosenScope = selected ? selected.id : 'account';
  const performance = selected?.performance ?? data?.account.performance;
  const chartPoints = display === 'return' ? selected?.returnPoints ?? data?.account.returnPoints ?? [] : selected?.points ?? data?.account.points ?? [];
  const title = selected?.name ?? 'Whole account';
  const canRecord = ready && !!data && !pending && !saving;
  const exposure = useMemo(() => [...(data?.exposure ?? [])].sort((a, b) => (b.marketValue ?? -Infinity) - (a.marketValue ?? -Infinity)), [data?.exposure]);
  const benchmarkPoints = useMemo(() => {
    if (!data?.benchmark.available || !performance?.startAt || !performance?.endAt) return [];
    const points = data.benchmark.points.filter(point => Date.parse(point.at) >= Date.parse(performance.startAt!) && Date.parse(point.at) <= Date.parse(performance.endAt!));
    const baseline = 1 + (points[0]?.value ?? -100) / 100;
    return points.length >= 2 && baseline > 0 ? points.map(point => ({ at: point.at, value: ((1 + point.value / 100) / baseline - 1) * 100 })) : [];
  }, [data?.benchmark, performance?.startAt, performance?.endAt]);

  const startRecord = () => { setFlowOpen(true); setFlowError(''); setFlowAt(localInputTime(Date.now() - (mode === 'demo' ? 5 * 86_400_000 : 0))); };
  const saveFlow = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    if (!data || saving) return;
    setFlowError('');
    const amount = Number(flowAmount), timestamp = new Date(flowAt).getTime();
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(timestamp)) { setFlowError('Enter a positive dollar amount and the completed transfer time.'); return; }
    const values = { type: flowType, amount, at: new Date(timestamp).toISOString(), note: flowNote };
    const signature = JSON.stringify(values);
    if (pendingFlow.current?.signature !== signature) pendingFlow.current = { signature, id: globalThis.crypto.randomUUID() };
    const input = { accountNumber: mode === 'demo' ? ANALYTICS_DEMO_ACCOUNT : accountNumber, ...values, id: pendingFlow.current.id, expectedRevision: data.flowRevision };
    const sequence = ++mutation.current, startedIn = context;
    setSaving(true);
    try {
      if (mode === 'demo') setDemoState(recordCashFlow(demoState, input, Date.now()));
      else await requestCashFlow(input);
      if (sequence !== mutation.current || activeContext.current !== startedIn) return;
      pendingFlow.current = null; setFlowOpen(false); setFlowAmount(''); setFlowNote(''); setConfirmed(false); setRevision(value => value + 1);
    } catch (reason) { if (sequence === mutation.current && activeContext.current === startedIn) setFlowError(reason instanceof Error ? reason.message : 'The record could not be saved.'); }
    finally { if (sequence === mutation.current && activeContext.current === startedIn) setSaving(false); }
  }, [accountNumber, context, data, demoState, flowAmount, flowAt, flowNote, flowType, mode, requestCashFlow, saving]);
  const removeFlow = async (row: CashFlowRecord) => {
    if (!data || saving) return;
    setSaving(true); setFlowError('');
    const input = { accountNumber: mode === 'demo' ? ANALYTICS_DEMO_ACCOUNT : accountNumber, operation: 'remove', id: row.id, expectedRevision: data.flowRevision, confirm: true };
    const sequence = ++mutation.current, startedIn = context;
    try {
      if (mode === 'demo') setDemoState(removeCashFlow(demoState, input));
      else await requestCashFlow(input);
      if (sequence !== mutation.current || activeContext.current !== startedIn) return;
      setRemoving(null); setConfirmed(false); setRevision(value => value + 1);
    } catch (reason) { if (sequence === mutation.current && activeContext.current === startedIn) setFlowError(reason instanceof Error ? reason.message : 'The record could not be removed.'); }
    finally { if (sequence === mutation.current && activeContext.current === startedIn) setSaving(false); }
  };

  if (!ready) return <section className="portfolio-analytics analytics-unconnected"><Layers3 size={21} /><div><h2>Basket results &amp; exposure</h2><p>Select a connected account to see tracked basket results, recorded cash flows, and combined stock exposure.</p></div></section>;
  return <section className="portfolio-analytics" aria-label="Basket and account results" aria-busy={pending}>
    <div className="analytics-section-heading"><div><span className="analytics-eyebrow">RESULTS / ALLOCATION / HISTORY</span><h2>Understand your returns</h2><p>{mode === 'demo' ? 'Explore your saved demo baskets with illustrative account history and benchmark prices.' : 'Separate added money from investment results and see what each basket holds.'}</p></div>{mode === 'live' && <button className="button button-white button-small" disabled={pending || saving} onClick={refresh}><RefreshCw size={15} className={pending ? 'spin' : ''} />{pending ? 'Updating…' : 'Update results'}</button>}</div>
    {mode === 'demo' && <div className="analytics-demo-note">DEMO DATA · No brokerage transactions are used or sent.</div>}
    {error && <div className="analytics-notice analytics-error" role="alert">{error}</div>}
    {data?.warnings.map((warning, index) => <div className="analytics-notice" key={index}><CircleHelp size={16} /><span>{warning}</span></div>)}
    <div className="analytics-controls"><label>Show<select value={chosenScope} onChange={event => setScope(event.target.value)} disabled={!data}><option value="account">Whole account</option>{data?.baskets.map(basket => <option key={basket.id} value={basket.id}>{basket.name}</option>)}</select></label><div className="analytics-ranges" aria-label="Results time range">{RANGES.map(value => <button key={value} aria-pressed={range === value} className={range === value ? 'active' : ''} onClick={() => setPeriod(value)}>{value === 'ALL' ? 'All' : value}</button>)}</div></div>
    <div className="analytics-metrics"><div><span>{selected ? 'Basket value' : 'Recorded account value'}</span><strong>{pending && !data ? 'Loading…' : cash(selected ? selected.marketValue : data?.account.points.at(-1)?.value)}</strong><small>{selected ? 'Attributed shares at current prices' : 'Last reading in the displayed period'}</small></div><div><span>Investment gain / loss</span><strong className={tone(performance?.investmentGain)}>{cash(performance?.investmentGain)}</strong><small>{selected ? 'Within this tracking period' : 'After recorded deposits and withdrawals'}</small></div><div><span>Return estimate</span><strong className={tone(performance?.returnPercent)}>{pct(performance?.returnPercent)}</strong><small>Modified Dietz · not annualized</small></div><div><span>{selected ? 'Tracked realized gain' : 'Broker realized result'}</span><strong className={tone(selected ? selected.realizedGain : data?.realized.total)}>{cash(selected ? selected.realizedGain : data?.realized.available ? data.realized.total : null)}</strong><small>{selected ? 'Current tracking segment · not a tax calculation' : data?.realized.available ? 'Completed trades in the requested period' : 'Depends on connection data availability'}</small></div></div>
    <div className="analytics-chart-card">
      <div className="analytics-chart-header"><div><span className="analytics-eyebrow">{selected ? 'TRACKED BASKET' : 'RECORDED ACCOUNT'}</span><h3>{title}</h3><p>{date(performance?.startAt)} – {date(performance?.endAt)}</p></div><div className="analytics-chart-options"><div className="analytics-switch" aria-label="Results chart metric"><button className={display === 'value' ? 'active' : ''} aria-pressed={display === 'value'} onClick={() => setDisplay('value')}>Value</button><button className={display === 'return' ? 'active' : ''} aria-pressed={display === 'return'} onClick={() => setDisplay('return')}>Return %</button></div><label>Compare prices<select value={benchmark} onChange={event => { setBenchmark(event.target.value); setConfirmed(false); }}><option value="">No benchmark</option><option value="SPY">SPY</option><option value="VTI">VTI</option><option value="QQQ">QQQ</option></select></label></div></div>
      {!selected && mode === 'live' && <label className="analytics-flow-confirm"><input type="checkbox" checked={confirmed} disabled={!data || data.account.points.length < 2 || saving} onChange={event => { if (event.target.checked && data?.window.startAt && data.window.endAt) { setConfirmationWindow({ startAt: data.window.startAt, endAt: data.window.endAt }); setConfirmationRevision(data.flowRevision); } setConfirmed(event.target.checked); }} /><span>I have recorded every deposit, withdrawal, and asset transfer between these account readings. <small>{date(data?.window.startAt, true)} – {date(data?.window.endAt, true)}. Include transfers made outside Basket Studio, valued when they entered or left the account.</small></span></label>}
      <ResultsChart points={chartPoints} comparison={benchmarkPoints} percent={display === 'return'} label={display === 'return' ? `${title} return estimate` : `${title} value`} comparisonLabel={benchmark} />
      <div className="analytics-method-note"><CircleHelp size={15} /><p>{selected ? selected.trackingNotice : display === 'return' ? 'This estimate uses recorded account values and time-weighted cash flows. It is only as complete as the records you confirm. It is not an annualized return or a tax calculation.' : 'Account value includes money added and withdrawn. Switch to Return % after recording and confirming all cash flows to see an investment-return estimate.'}{performance && !performance.available && <span> {performance.reason}</span>}</p></div>
      {benchmark && <div className="analytics-benchmark-summary"><div><span>{benchmark} price change</span><strong className={tone(benchmarkPoints.at(-1)?.value)}>{benchmarkPoints.length >= 2 ? pct(benchmarkPoints.at(-1)?.value) : 'Unavailable'}</strong><small>{benchmarkPoints.length >= 2 ? `${date(benchmarkPoints[0].at)} – ${date(benchmarkPoints.at(-1)?.at)}` : 'Two price bars within this chart are needed'}</small></div><p>{data?.benchmark.notice ?? 'Prices load with the selected period.'}{display === 'value' && ' Select Return % to overlay the benchmark when a return estimate is available.'}</p></div>}
    </div>
    <div className="analytics-detail-grid">
      <section className="analytics-card"><div className="analytics-card-heading"><div><span className="analytics-eyebrow">ACROSS YOUR BASKETS</span><h3>Combined stock exposure</h3><p>Weights within the reported stock and ETF holdings, excluding cash and other assets.</p></div><Layers3 size={19} /></div>
        {exposure.length ? <div className="analytics-exposure-list">{exposure.map(row => { const assigned = row.baskets.reduce((total, basket) => total + (basket.quantity ?? 0), 0), unassigned = finite(row.quantity) ? Math.max(0, row.quantity - assigned) : null; return <div className="analytics-exposure-row" key={row.symbol}><div><strong>{row.symbol}</strong><span>{cash(row.marketValue)}</span><b>{finite(row.weight) ? `${row.weight.toFixed(1)}%` : '—'}</b></div><div className="analytics-exposure-bar"><span style={{ width: `${Math.min(100, Math.max(0, row.weight ?? 0))}%` }} /></div><p>{row.baskets.map(basket => `${basket.name}: ${qty(basket.quantity)}`).join(' · ')}{unassigned !== null && unassigned > .0000001 ? `${row.baskets.length ? ' · ' : ''}Unassigned: ${qty(unassigned)}` : ''}{!row.baskets.length && !unassigned ? 'No basket assignment' : ''}</p></div>; })}</div> : <div className="analytics-small-empty"><Layers3 size={24} /><p>{pending ? 'Loading reported holdings…' : 'Stock exposure appears once account holdings are available.'}</p></div>}
        {data && !data.exposureComplete && exposure.length > 0 && <p className="analytics-footnote">Some prices are unavailable, so total weights are not shown.</p>}
      </section>
      <section className="analytics-card"><div className="analytics-card-heading"><div><span className="analytics-eyebrow">COMPLETED TRADES</span><h3>Realized account results</h3><p>{data?.realized.notice ?? 'Available broker results will appear here.'}</p></div><Check size={19} /></div><div className="analytics-realized-total"><span>Broker-reported total</span><strong className={tone(data?.realized.total)}>{data?.realized.available ? cash(data.realized.total) : 'Unavailable'}</strong></div>
        {!!data?.realized.rows.length && <div className="analytics-table-scroll" tabIndex={0} role="region" aria-label="Completed trade results"><table className="analytics-table"><thead><tr><th>Security</th><th>Completed</th><th>Realized result</th></tr></thead><tbody>{data.realized.rows.map(row => <tr key={row.id}><td>{row.symbol}</td><td>{date(row.at)}</td><td className={tone(row.realizedGain)}>{cash(row.realizedGain)}</td></tr>)}</tbody></table></div>}
        <p className="analytics-footnote">Realized results and gains on current holdings describe different parts of performance. They are not added together into an account return without the necessary records.</p>
      </section>
    </div>
    <section className="analytics-card analytics-flows"><div className="analytics-card-heading"><div><span className="analytics-eyebrow">YOUR PERFORMANCE RECORDS</span><h3>Deposits &amp; withdrawals</h3><p>Record completed money or asset transfers so they are not counted as investment gains. Recording a flow does not transfer money.</p></div><button className="button button-white button-small" onClick={startRecord} disabled={!canRecord || flowOpen}><Plus size={15} />Record a flow</button></div>
      {flowOpen && <form className="analytics-flow-form" onSubmit={saveFlow}><div className="analytics-flow-fields"><label htmlFor={`${formId}-type`}>Direction<select id={`${formId}-type`} value={flowType} onChange={event => setFlowType(event.target.value as 'deposit' | 'withdrawal')} disabled={saving}><option value="deposit">Money added</option><option value="withdrawal">Money removed</option></select></label><label htmlFor={`${formId}-amount`}>Amount ($)<input id={`${formId}-amount`} inputMode="decimal" type="number" min="0.01" max="100000000" step="0.01" required value={flowAmount} onChange={event => setFlowAmount(event.target.value)} disabled={saving} placeholder="0.00" /></label><label htmlFor={`${formId}-time`}>Completed time (your local time)<input id={`${formId}-time`} type="datetime-local" required value={flowAt} onChange={event => setFlowAt(event.target.value)} disabled={saving} /></label><label htmlFor={`${formId}-note`}>Note (optional)<input id={`${formId}-note`} maxLength={160} value={flowNote} onChange={event => setFlowNote(event.target.value)} disabled={saving} placeholder="e.g. Monthly contribution" /></label></div><p>For transferred investments, record their value when transferred. Do not enter purchases, sales, dividends, or fees as external cash flows.</p><div className="analytics-form-actions"><button className="button button-white button-small" type="button" disabled={saving} onClick={() => { setFlowOpen(false); setFlowError(''); }}><X size={14} />Cancel</button><button className="button button-primary button-small" type="submit" disabled={saving}>{saving ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />}Save record</button></div></form>}
      {flowError && <p className="analytics-error analytics-inline-error" role="alert">{flowError}</p>}
      {data?.account.flows.length ? <div className="analytics-table-scroll" tabIndex={0} role="region" aria-label="Recorded deposits and withdrawals"><table className="analytics-table analytics-flow-table"><thead><tr><th>Completed</th><th>Direction</th><th>Amount</th><th>Note</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>{[...data.account.flows].reverse().map(row => <tr key={row.id}><td>{date(row.at, true)}{!row.inPeriod && <small>Outside selected readings</small>}</td><td><span className="analytics-flow-direction">{row.type === 'deposit' ? <ArrowDownLeft size={15} /> : <ArrowUpRight size={15} />}{row.type === 'deposit' ? 'Added' : 'Removed'}</span></td><td>{cash(row.amount)}</td><td>{row.note || '—'}</td><td>{removing === row.id ? <div className="analytics-remove-confirm"><span>Remove this record?</span><button type="button" disabled={saving} onClick={() => void removeFlow(row)}>Remove</button><button type="button" disabled={saving} onClick={() => setRemoving(null)}>Keep</button></div> : <button type="button" className="analytics-delete" aria-label={`Remove ${row.type} record from ${date(row.at)}`} disabled={saving || pending} onClick={() => setRemoving(row.id)}><Trash2 size={14} /></button>}</td></tr>)}</tbody></table></div> : <p className="analytics-empty-flows">{pending ? 'Loading recorded cash flows…' : 'No cash flows recorded for this account. If none occurred between the readings, confirm that above to calculate the return estimate.'}</p>}
      <p className="analytics-footnote">These are your records for performance calculations. Changing or removing a record does not change any brokerage transaction. Existing account history is not automatically imported.</p>
    </section>
  </section>;
}
