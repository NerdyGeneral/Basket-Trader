import { normalizePriceHistory, priceWindow } from './performance-service.mjs';

const DAY = 86_400_000;
const RANGES = new Set(['1W', '1M', '3M', '1Y', 'ALL']);
const DAYS = { '1W': 7, '1M': 31, '3M': 93, '1Y': 366, ALL: Infinity };
const TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/;
const ID = /^[A-Za-z0-9_-]{8,100}$/;
const MAX_FLOWS = 300;
const MAX_ACCOUNTS = 10;
const MAX_AMOUNT = 100_000_000;

export class AnalyticsError extends Error {
  constructor(message, status = 400) { super(message); this.name = 'AnalyticsError'; this.status = status; }
}

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value))) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}
function accountKey(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 80 && !/[\x00-\x1F\x7F]/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
}
function epoch(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && time >= 0 ? time : null;
}
function safeStateError() { return new AnalyticsError('The saved cash-flow records could not be read. Restore a valid record before calculating returns.', 503); }

/** User-entered observations, not instructions to move money. No credentials.
 * @param {unknown} [input]
 */
export function restoreAnalyticsState(input = undefined) {
  if (input === undefined || input === null) return { version: 1, revision: 0, accounts: {} };
  if (!object(input) || input.version !== 1 || !Number.isSafeInteger(input.revision) || input.revision < 0 || !object(input.accounts)) throw safeStateError();
  const entries = Object.entries(input.accounts);
  if (entries.length > MAX_ACCOUNTS) throw safeStateError();
  const accounts = {};
  const ids = new Set();
  for (const [key, value] of entries) {
    if (!accountKey(key) || !Array.isArray(value) || value.length > MAX_FLOWS) throw safeStateError();
    const rows = value.map(row => {
      if (!object(row) || typeof row.id !== 'string' || !ID.test(row.id) || ids.has(row.id) ||
          !['deposit', 'withdrawal'].includes(row.type) || typeof row.amount !== 'number' || !Number.isFinite(row.amount) ||
          row.amount <= 0 || row.amount > MAX_AMOUNT || Math.abs(row.amount * 100 - Math.round(row.amount * 100)) > .00001 ||
          epoch(row.at) === null || typeof row.note !== 'string' || row.note.length > 160 || /[\x00-\x1F\x7F]/.test(row.note)) throw safeStateError();
      ids.add(row.id);
      return { id: row.id, type: row.type, amount: row.amount, at: new Date(epoch(row.at)).toISOString(), note: row.note };
    });
    accounts[key] = rows.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  }
  return { version: 1, revision: input.revision, accounts };
}

function requireRevision(state, revision) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new AnalyticsError('Refresh the cash-flow records before saving a change.', 409);
  if (revision !== state.revision) throw new AnalyticsError('Cash-flow records changed in another tab. Refresh before saving your change.', 409);
}

export function recordCashFlow(inputState, input, now = Date.now()) {
  const state = restoreAnalyticsState(inputState);
  if (!object(input) || !accountKey(input.accountNumber)) throw new AnalyticsError('Choose an account for this cash-flow record.');
  if (typeof input.id !== 'string' || !ID.test(input.id)) throw new AnalyticsError('A unique record reference is required. Try saving this record again.');
  if (!['deposit', 'withdrawal'].includes(input.type)) throw new AnalyticsError('Choose a deposit or withdrawal.');
  if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount <= 0 || input.amount > MAX_AMOUNT || Math.abs(input.amount * 100 - Math.round(input.amount * 100)) > .00001) throw new AnalyticsError('Enter a positive amount in dollars and cents.');
  const at = epoch(input.at);
  if (at === null || at > now) throw new AnalyticsError('Use the actual completed transfer time. Future transfers cannot be recorded.');
  const note = input.note ?? '';
  if (typeof note !== 'string' || note.length > 160 || /[\x00-\x1F\x7F]/.test(note)) throw new AnalyticsError('Keep the note to 160 plain-text characters.');
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new AnalyticsError('Refresh the cash-flow records before saving a change.', 409);
  const row = { id: input.id, type: input.type, amount: Math.round(input.amount * 100) / 100, at: new Date(at).toISOString(), note: note.trim() };
  const previous = Object.entries(state.accounts).flatMap(([key, rows]) => rows.map(flow => ({ key, flow }))).find(item => item.flow.id === row.id);
  if (previous) {
    if (previous.key === input.accountNumber && JSON.stringify(previous.flow) === JSON.stringify(row)) return state;
    throw new AnalyticsError('That record reference already belongs to a different cash flow. Refresh and create a new record.', 409);
  }
  requireRevision(state, input.expectedRevision);
  if (!Object.hasOwn(state.accounts, input.accountNumber) && Object.keys(state.accounts).length >= MAX_ACCOUNTS) throw new AnalyticsError('Cash-flow records already cover the maximum number of accounts.', 422);
  const rows = state.accounts[input.accountNumber] ?? [];
  if (rows.length >= MAX_FLOWS) throw new AnalyticsError('This account has reached its cash-flow record limit. Export your records before removing older entries.', 422);
  state.accounts[input.accountNumber] = [...rows, row].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  state.revision += 1;
  return state;
}

export function removeCashFlow(inputState, input) {
  const state = restoreAnalyticsState(inputState);
  if (!object(input) || !accountKey(input.accountNumber) || typeof input.id !== 'string' || !ID.test(input.id) || input.confirm !== true) throw new AnalyticsError('Confirm the exact cash-flow record to remove.');
  requireRevision(state, input.expectedRevision);
  const rows = state.accounts[input.accountNumber] ?? [];
  if (!rows.some(row => row.id === input.id)) throw new AnalyticsError('This cash-flow record was not found in the selected account.', 404);
  state.accounts[input.accountNumber] = rows.filter(row => row.id !== input.id);
  state.revision += 1;
  return state;
}

/** Equal timestamps are ambiguous unless values agree. Never interpolate gaps. */
export function cleanObservations(input, now = Date.now()) {
  if (!Array.isArray(input)) return [];
  const values = new Map(), conflicts = new Set();
  for (const row of input.slice(-5000)) {
    const time = epoch(row?.at), value = number(row?.value);
    if (time === null || time > now || value === null || conflicts.has(time)) continue;
    const previous = values.get(time);
    if (previous && previous.value !== value) { values.delete(time); conflicts.add(time); continue; }
    values.set(time, { at: new Date(time).toISOString(), value });
  }
  return [...values.values()].sort((a, b) => a.at.localeCompare(b.at));
}

function signedFlows(input) {
  if (!Array.isArray(input)) return null;
  const ids = new Set(), result = [];
  for (const row of input) {
    const at = epoch(row?.at), amount = number(row?.amount);
    if (at === null || amount === null || (row?.id && ids.has(row.id))) return null;
    if (row?.id) ids.add(row.id);
    result.push({ at: new Date(at).toISOString(), amount: row.type === 'withdrawal' ? -Math.abs(amount) : row.type === 'deposit' ? Math.abs(amount) : amount });
  }
  return result;
}

/** Modified Dietz estimate over observed endpoints; never annualized. */
export function calculateObservedReturn(points, flows, { confirmedComplete = false, now = Date.now() } = {}) {
  const samples = cleanObservations(points, now);
  const base = { available: false, returnPercent: null, investmentGain: null, netFlows: null, weightedCapital: null, startAt: samples[0]?.at ?? null, endAt: samples.at(-1)?.at ?? null, method: 'modified_dietz_estimate', reason: '' };
  if (samples.length < 2) return { ...base, reason: 'At least two account-value readings at different times are needed.' };
  if (confirmedComplete !== true) return { ...base, reason: 'Confirm that all deposits, withdrawals, and transfers in this period have been recorded.' };
  const normalized = signedFlows(flows);
  if (!normalized) return { ...base, reason: 'One or more cash-flow records are incomplete or duplicated.' };
  const start = Date.parse(samples[0].at), end = Date.parse(samples.at(-1).at), startValue = samples[0].value, endValue = samples.at(-1).value;
  const period = normalized.filter(flow => Date.parse(flow.at) > start && Date.parse(flow.at) <= end);
  const netFlows = period.reduce((sum, flow) => sum + flow.amount, 0);
  const weightedCapital = startValue + period.reduce((sum, flow) => sum + flow.amount * ((end - Date.parse(flow.at)) / (end - start)), 0);
  const investmentGain = endValue - startValue - netFlows;
  if (![netFlows, weightedCapital, investmentGain].every(Number.isFinite)) return { ...base, reason: 'The recorded values are too large to calculate a reliable return.' };
  if (weightedCapital <= 0) return { ...base, investmentGain, netFlows, weightedCapital, reason: 'The period has no positive time-weighted invested capital for this estimate.' };
  const returnPercent = investmentGain / weightedCapital * 100;
  if (!Number.isFinite(returnPercent)) return { ...base, reason: 'A finite return could not be calculated for this period.' };
  return { ...base, available: true, investmentGain, netFlows, weightedCapital, returnPercent, reason: 'Estimated from observed values and the timing of recorded cash flows; not annualized.' };
}

function returnSeries(points, flows, complete, now) {
  if (!complete || points.length < 2) return [];
  const result = [{ at: points[0].at, value: 0 }];
  for (let index = 1; index < points.length; index += 1) {
    const value = calculateObservedReturn([points[0], points[index]], flows, { confirmedComplete: true, now });
    if (value.available) result.push({ at: points[index].at, value: value.returnPercent });
  }
  return result;
}

function unavailableRealized(notice = 'Realized account results are not available in this Robinhood connection.') {
  return { available: false, total: null, rows: [], currency: null, notice, startAt: null, endAt: null };
}
function unavailableBenchmark(symbol, notice = 'No matching benchmark price history is available for this observation period.') {
  return { symbol: symbol ?? null, available: false, points: [], changePercent: null, startAt: null, endAt: null, notice };
}

export function buildAnalytics({ accountNumber, accountLabel = 'Selected account', history, basketSnapshot, analyticsState, range = '1M', flowsConfirmed = false, realized = null, benchmark = null, now = Date.now() }) {
  if (!accountKey(accountNumber) || !RANGES.has(range)) throw new AnalyticsError('Choose a valid account and performance range.');
  const state = restoreAnalyticsState(analyticsState), all = cleanObservations(history?.points ?? history ?? [], now);
  const end = all.length ? Date.parse(all.at(-1).at) : now;
  const minimum = end - DAYS[range] * DAY;
  const points = all.filter(point => Date.parse(point.at) >= minimum);
  const accountFlows = state.accounts[accountNumber] ?? [];
  const performance = calculateObservedReturn(points, accountFlows, { confirmedComplete: flowsConfirmed, now });
  const flowRows = accountFlows.map(row => ({ ...row, inPeriod: !!performance.startAt && Date.parse(row.at) > Date.parse(performance.startAt) && Date.parse(row.at) <= Date.parse(performance.endAt) }));
  const baskets = (Array.isArray(basketSnapshot?.baskets) ? basketSnapshot.baskets : []).filter(basket => !basket.accountNumber || basket.accountNumber === accountNumber).map(basket => {
    const started = epoch(basket.trackingStartedAt);
    const observations = cleanObservations(basket.history, now).filter(point => Date.parse(point.at) >= minimum && Date.parse(point.at) <= end && (started === null || Date.parse(point.at) >= started));
    const complete = basket.flowsComplete === true;
    const basketPerformance = calculateObservedReturn(observations, basket.flows ?? [], { confirmedComplete: complete, now });
    if (!complete && observations.length >= 2) basketPerformance.reason = 'This basket has an incomplete flow record. Its value chart is available, but a return estimate is not.';
    return {
      id: basket.id, name: basket.name, marketValue: number(basket.marketValue), unrealizedGain: number(basket.unrealizedGain), realizedGain: number(basket.realizedGain),
      points: observations, returnPoints: returnSeries(observations, basket.flows ?? [], complete, now),
      trackingStartedAt: basket.trackingStartedAt ?? observations[0]?.at ?? null,
      trackingNotice: `${basket.trackingNotice ?? 'Tracked stock value and attributed fills. Basket records do not identify broker tax lots.'} Return is estimated from the available tracking segment. Fill timing is when the app records the broker fill; a delayed refresh can affect the estimate. Dividends and fees are not included.`,
      performance: basketPerformance,
    };
  });
  const exposure = (Array.isArray(basketSnapshot?.exposure) ? basketSnapshot.exposure : []).filter(row => TICKER.test(row?.symbol ?? '')).map(row => ({
    symbol: row.symbol, quantity: number(row.quantity), marketValue: number(row.marketValue),
    baskets: (Array.isArray(row.baskets) ? row.baskets : []).map(basket => ({ id: basket.id, name: basket.name, quantity: number(basket.quantity) })),
  }));
  const summedExposure = exposure.length > 0 && exposure.every(row => row.marketValue !== null && row.marketValue >= 0) ? exposure.reduce((sum, row) => sum + row.marketValue, 0) : null;
  const completeExposure = summedExposure !== null && Number.isFinite(summedExposure);
  const exposureValue = completeExposure ? summedExposure : null;
  for (const row of exposure) row.weight = exposureValue !== null && exposureValue > 0 ? row.marketValue / exposureValue * 100 : null;
  return {
    asOf: new Date(now).toISOString(), accountLabel, range,
    window: { startAt: performance.startAt, endAt: performance.endAt }, flowRevision: state.revision,
    account: { points, returnPoints: returnSeries(points, accountFlows, flowsConfirmed === true, now), flows: flowRows, performance, flowsConfirmed: flowsConfirmed === true },
    baskets, exposure, exposureValue, exposureComplete: completeExposure,
    realized: realized ?? unavailableRealized(), benchmark: benchmark ?? unavailableBenchmark(null),
    warnings: [...(Array.isArray(basketSnapshot?.issues) && basketSnapshot.issues.length ? ['Some basket quantities differ from Robinhood. Reconcile them before relying on basket results.'] : [])],
  };
}

function payload(response) {
  const failure = value => object(value) && (value.isError === true || value.success === false || value.ok === false || (value.error !== undefined && value.error !== null && value.error !== false && value.error !== ''));
  if (!object(response) || failure(response) || !object(response.data) || failure(response.data)) throw new AnalyticsError('The provider did not return usable analytics.', 502);
  return response.data;
}

function readSchema(mcp, name) {
  try { const schema = mcp.getToolSchema?.(name); return object(schema) ? schema : null; } catch { return null; }
}

function dateArguments(schema, accountNumber, startAt, endAt) {
  const properties = schema?.properties;
  if (!object(properties) || !Object.hasOwn(properties, 'account_number') || !startAt || !endAt) return null;
  const args = { account_number: accountNumber };
  const startName = ['start_time', 'start_date'].find(key => Object.hasOwn(properties, key));
  const endName = ['end_time', 'end_date'].find(key => Object.hasOwn(properties, key));
  if (!startName || !endName) return null; // Never fetch an unbounded all-time report.
  args[startName] = startName.endsWith('_date') ? startAt.slice(0, 10) : startAt;
  args[endName] = endName.endsWith('_date') ? endAt.slice(0, 10) : endAt;
  if (Object.hasOwn(properties, 'page_size') && properties.page_size?.type === 'integer') args.page_size = Math.min(50, properties.page_size.maximum ?? 50);
  if (Object.hasOwn(properties, 'limit') && properties.limit?.type === 'integer') args.limit = Math.min(50, properties.limit.maximum ?? 50);
  if ((schema.required ?? []).some(key => !Object.hasOwn(args, key))) return null;
  return args;
}

function normalizedRealized(data, startAt, endAt, accountNumber) {
  if (data?.account_number !== undefined && data.account_number !== accountNumber) return unavailableRealized('Robinhood returned realized results for a different account.');
  const currency = data?.currency ?? data?.display_currency;
  const total = number(data?.total_realized_pnl ?? data?.realized_pnl);
  if (currency !== 'USD' || total === null) return unavailableRealized('Robinhood returned a realized-results format that this version cannot interpret reliably.');
  return { available: true, total, currency, rows: [], startAt, endAt, notice: 'Broker-reported realized result for the requested period. It is separate from open holding gains and the account return estimate.' };
}

function normalizedTrades(data, startAt, endAt, accountNumber) {
  if (data?.account_number !== undefined && data.account_number !== accountNumber) return [];
  const candidates = data?.trades ?? data?.results;
  if (!Array.isArray(candidates)) return [];
  const seen = new Set();
  return candidates.slice(0, 50).flatMap(row => {
    const at = epoch(row?.executed_at ?? row?.closed_at), pnl = number(row?.realized_pnl);
    const currency = row?.currency ?? data?.currency ?? data?.display_currency;
    const id = row?.id ?? row?.trade_id;
    if (typeof id !== 'string' || id.length > 100 || seen.has(id) || !TICKER.test(row?.symbol ?? '') || at === null || at < Date.parse(startAt) || at > Date.parse(endAt) || pnl === null || currency !== 'USD' || (row?.account_number !== undefined && row.account_number !== accountNumber)) return [];
    seen.add(id);
    return [{ id, symbol: row.symbol, at: new Date(at).toISOString(), realizedGain: pnl }];
  });
}

/** Only bounded read tools, selected from the authenticated provider catalog. */
export async function collectAnalytics({ mcp, getAccount, getHistory, getBasketSnapshot, analyticsState, now = Date.now }, input = {}) {
  if (!object(input) || !accountKey(input.accountNumber) || !RANGES.has(input.range ?? '1M') ||
      (input.benchmark !== undefined && input.benchmark !== null && (typeof input.benchmark !== 'string' || !TICKER.test(input.benchmark))) ||
      (input.flowsConfirmed !== undefined && typeof input.flowsConfirmed !== 'boolean')) throw new AnalyticsError('Choose a valid account, period, and benchmark.');
  const confirmedWindow = input.confirmationWindow;
  if (input.flowsConfirmed === true && (!object(confirmedWindow) || epoch(confirmedWindow.startAt) === null || epoch(confirmedWindow.endAt) === null || Date.parse(confirmedWindow.startAt) >= Date.parse(confirmedWindow.endAt))) throw new AnalyticsError('Confirm the displayed start and end dates before calculating an account return.');
  if (input.flowsConfirmed === true && (!Number.isSafeInteger(input.confirmationRevision) || input.confirmationRevision !== restoreAnalyticsState(analyticsState).revision)) throw new AnalyticsError('The cash-flow records changed. Refresh results and confirm the current records again.', 409);
  const account = await getAccount(input.accountNumber);
  const snapshot = await getBasketSnapshot(input.accountNumber);
  const time = now();
  const observedHistory = getHistory()?.[input.accountNumber];
  let history = observedHistory;
  if (input.flowsConfirmed === true) {
    const start = Date.parse(confirmedWindow.startAt), end = Date.parse(confirmedWindow.endAt);
    const readings = cleanObservations(observedHistory?.points ?? observedHistory ?? [], time);
    if (!readings.some(point => Date.parse(point.at) === start) || !readings.some(point => Date.parse(point.at) === end) || start < end - DAYS[input.range ?? '1M'] * DAY) throw new AnalyticsError('The displayed readings changed. Refresh results, review the dates, and confirm the cash-flow records again.', 409);
    history = readings.filter(point => Date.parse(point.at) >= start && Date.parse(point.at) <= end);
  }
  const name = typeof account.nickname === 'string' && account.nickname ? account.nickname : typeof account.brokerage_account_type === 'string' ? account.brokerage_account_type : 'Account';
  const result = buildAnalytics({ accountNumber: input.accountNumber, accountLabel: `${name} ••••${input.accountNumber.slice(-4)}`, history, basketSnapshot: snapshot, analyticsState, range: input.range ?? '1M', flowsConfirmed: input.flowsConfirmed === true, now: time });
  const startAt = result.window.startAt, endAt = result.window.endAt;
  const jobs = [];
  const realizedSchema = readSchema(mcp, 'get_realized_pnl'), tradesSchema = readSchema(mcp, 'get_pnl_trade_history');
  const realizedArgs = dateArguments(realizedSchema, input.accountNumber, startAt, endAt);
  const tradeArgs = dateArguments(tradesSchema, input.accountNumber, startAt, endAt);
  if (realizedArgs) jobs.push(mcp.callTool('get_realized_pnl', realizedArgs).then(payload).then(data => { result.realized = normalizedRealized(data, startAt, endAt, input.accountNumber); }).catch(() => { result.realized = unavailableRealized('Realized results could not be refreshed. Your recorded charts remain available.'); }));
  if (tradeArgs) jobs.push(mcp.callTool('get_pnl_trade_history', tradeArgs).then(payload).then(data => ({ rows: normalizedTrades(data, startAt, endAt, input.accountNumber), partial: !!data.next })).catch(() => null));
  const benchmarkSymbol = input.benchmark ?? null;
  if (benchmarkSymbol) {
    result.benchmark = unavailableBenchmark(benchmarkSymbol);
    const schema = readSchema(mcp, 'get_equity_historicals');
    if (schema && startAt && endAt && Date.parse(endAt) > Date.parse(startAt)) {
      const window = priceWindow(input.range === 'ALL' ? '5Y' : input.range ?? '1M', Date.parse(endAt));
      window.start_time = new Date(Math.max(Date.parse(window.start_time), Date.parse(startAt))).toISOString();
      const args = { symbols: [benchmarkSymbol], ...window };
      if (!(schema.required ?? []).some(key => !Object.hasOwn(args, key))) jobs.push(mcp.callTool('get_equity_historicals', args).then(payload).then(data => {
        const normalized = normalizePriceHistory(data, benchmarkSymbol, input.range === 'ALL' ? '5Y' : input.range ?? '1M', window);
        if (!normalized.available || normalized.points.length < 2) return;
        const first = normalized.points[0].value;
        const points = normalized.points.map(point => ({ at: point.at, value: (point.value / first - 1) * 100 }));
        result.benchmark = { symbol: benchmarkSymbol, available: true, points, changePercent: points.at(-1).value, startAt: points[0].at, endAt: points.at(-1).at, notice: 'Split-adjusted closing-price change, excluding dividends. Price bars may cover fewer timestamps than account observations; no excess-return calculation is made.' };
      }).catch(() => { result.benchmark = unavailableBenchmark(benchmarkSymbol, 'Benchmark prices could not be refreshed. Your account and basket results remain available.'); }));
    }
  }
  const jobsResult = await Promise.all(jobs);
  const tradeResult = jobsResult.find(value => value && Array.isArray(value.rows));
  if (tradeResult) {
    result.realized.rows = tradeResult.rows;
    if (tradeResult.partial) result.realized.notice += ' Only the first page of trade details is shown; the list is not summed into a total.';
  }
  return result;
}
