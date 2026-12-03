const TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/;
const RANGES = new Set(['1D', '1W', '1M', '3M', '1Y', '5Y']);
const SLOT_MS = 15 * 60_000;
const RECENT_MS = 48 * 60 * 60_000;
const MAX_POINTS = 800;
const MAX_ACCOUNTS = 10;
const DAY_MS = 24 * 60 * 60_000;
const ACCOUNT_NOTICE = 'Account values are recorded when you refresh. Deposits, withdrawals, transfers, and market moves can change this line; it is not an investment-return chart. Recent samples are kept at 15-minute intervals, with older daily samples and up to 800 points per account.';
const STOCK_NOTICE = 'Regular-session, split-adjusted prices. Price change uses the first bar’s opening price and the last bar’s closing price. It excludes dividends and does not measure your personal investment return.';

export class PerformanceError extends Error {
  constructor(message, status = 400) { super(message); this.name = 'PerformanceError'; this.status = status; }
}

function record(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
function decimal(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value))) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}
function positive(value) { const n = decimal(value); return n !== null && n > 0 ? n : null; }
function finiteArithmetic(value) { return Number.isFinite(value) ? value : null; }
function timestamp(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}
function validAccount(value) { return typeof value === 'string' && value.length > 0 && value.length <= 80 && !/[\r\n\0]/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value); }
function valuePayload(response) {
  const failed = value => record(value) && (value.isError === true || value.success === false || value.ok === false || (typeof value.status === 'string' && ['error', 'failed', 'failure', 'rejected'].includes(value.status.toLowerCase())) || (Object.hasOwn(value, 'error') && value.error !== null && value.error !== undefined && value.error !== false && value.error !== ''));
  if (!record(response) || !record(response.data) || failed(response) || failed(response.data)) throw new PerformanceError('Robinhood did not return usable performance data.', 502);
  return response.data;
}

function compactPoints(points, now) {
  const buckets = new Map();
  for (const point of points) {
    if (!record(point)) continue;
    const at = timestamp(point.at), value = decimal(point.value);
    if (at === null || value === null || at > now || at < 0) continue;
    const normalized = { at: new Date(at).toISOString(), value };
    const key = now - at <= RECENT_MS ? `slot:${Math.floor(at / SLOT_MS)}` : `day:${normalized.at.slice(0, 10)}`;
    const previous = buckets.get(key);
    if (!previous || previous.at < normalized.at) buckets.set(key, normalized);
  }
  return [...buckets.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_POINTS);
}

/** Only observation records are normalized here; trade journals are untouched. */
export function restorePerformanceHistory(input = {}, now = Date.now()) {
  if (!record(input)) return {};
  const accounts = [];
  for (const [accountNumber, saved] of Object.entries(input)) {
    if (!validAccount(accountNumber) || !record(saved) || !Array.isArray(saved.points)) continue;
    const points = compactPoints(saved.points.slice(-20_000), now);
    if (!points.length) continue;
    const started = timestamp(saved.startedAt);
    accounts.push([accountNumber, {
      points,
      startedAt: started !== null && started <= Date.parse(points[0].at) && started >= 0 ? new Date(started).toISOString() : points[0].at,
      updatedAt: points.at(-1).at,
    }]);
  }
  accounts.sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt) || a[0].localeCompare(b[0]));
  return Object.fromEntries(accounts.slice(0, MAX_ACCOUNTS));
}

export function recordPortfolioObservation(history, accountNumber, portfolio, now = Date.now()) {
  if (!validAccount(accountNumber)) throw new PerformanceError('Select a Robinhood account before loading performance.');
  // A cash figure, buying-power figure, or current-holdings reconstruction must
  // never replace the broker's authoritative whole-account value.
  const value = portfolio?.currency === 'USD' ? decimal(portfolio.total_value) : null;
  if (value === null) return { history, changed: false };
  const previous = restorePerformanceHistory(history, now);
  const at = new Date(now).toISOString();
  const saved = previous[accountNumber];
  const points = compactPoints([...(saved?.points ?? []), { at, value }], now);
  // The latest value wins within a sample slot, including two reads at the exact
  // same timestamp. This is still one observation, never an invented interval.
  const last = points.at(-1);
  if (last && last.at === at) last.value = value;
  const next = { ...previous, [accountNumber]: { points, startedAt: saved?.startedAt ?? at, updatedAt: at } };
  return { history: restorePerformanceHistory(next, now), changed: true };
}

function balanceValues(portfolio) {
  const currency = typeof portfolio?.currency === 'string' && /^[A-Z]{3}$/.test(portfolio.currency) ? portfolio.currency : null;
  const usd = currency === 'USD';
  const powerMatches = usd && portfolio.buying_power?.display_currency === currency;
  return {
    currency,
    accountValue: usd ? decimal(portfolio.total_value) : null,
    buyingPower: powerMatches ? decimal(portfolio.buying_power.buying_power) : null,
    cashBuyingPower: powerMatches ? decimal(portfolio.buying_power.unleveraged_buying_power) : null,
  };
}

/** Match the instrument and use only timestamped, positive trades at or before
 * the server observation time. Older trades retain their actual quote time. */
export function normalizeEquityQuote(quote, symbol, now) {
  if (!record(quote) || quote.symbol !== symbol || quote.has_traded !== true || quote.state !== 'active') return { price: null, priceAsOf: null, dayChangePercent: null };
  const samples = [
    { price: positive(quote.last_trade_price), at: timestamp(quote.venue_last_trade_time) },
    { price: positive(quote.last_non_reg_trade_price), at: timestamp(quote.venue_last_non_reg_trade_time) },
  ].filter(sample => sample.price !== null && sample.at !== null && sample.at <= now);
  samples.sort((a, b) => b.at - a.at);
  const latest = samples[0];
  if (!latest) return { price: null, priceAsOf: null, dayChangePercent: null };
  const prior = positive(quote.adjusted_previous_close);
  return { price: latest.price, priceAsOf: new Date(latest.at).toISOString(), dayChangePercent: prior === null ? null : finiteArithmetic((latest.price / prior - 1) * 100) };
}

function heldRow(position, quote, now, ambiguous = false) {
  const quantity = ambiguous ? null : decimal(position.quantity);
  const type = ambiguous ? 'mixed' : typeof position.type === 'string' ? position.type : quantity !== null && quantity < 0 ? 'short' : 'long';
  const averageCost = ambiguous ? null : decimal(position.average_buy_price);
  const validAverage = averageCost !== null && averageCost >= 0 ? averageCost : null;
  const price = normalizeEquityQuote(quote, position.symbol, now);
  const marketValue = quantity !== null && price.price !== null ? finiteArithmetic(quantity * price.price) : null;
  // The broker's average-cost semantics for short/boxed positions are not
  // sufficient to infer a personal return. Keep the position, leave P&L blank.
  const knownLong = type === 'long' && quantity !== null && quantity > 0;
  const costBasis = knownLong && validAverage !== null ? finiteArithmetic(quantity * validAverage) : null;
  const unrealizedGain = costBasis !== null && marketValue !== null ? finiteArithmetic(marketValue - costBasis) : null;
  return {
    symbol: position.symbol, quantity, type, averageCost: validAverage,
    ...price, marketValue, costBasis, unrealizedGain,
    unrealizedGainPercent: unrealizedGain !== null && costBasis > 0 ? finiteArithmetic(unrealizedGain / costBasis * 100) : null,
  };
}

function summary(holdings, holdingsAvailable, omittedCount) {
  const totalCount = holdings.length + omittedCount;
  const pricedCount = holdings.filter(row => row.marketValue !== null).length;
  const valueComplete = holdingsAvailable && !omittedCount && pricedCount === holdings.length;
  const costComplete = holdingsAvailable && !omittedCount && holdings.every(row => row.costBasis !== null);
  const gainComplete = valueComplete && costComplete && holdings.every(row => row.unrealizedGain !== null);
  const sum = field => finiteArithmetic(holdings.reduce((total, row) => total + row[field], 0));
  const marketValue = valueComplete ? sum('marketValue') : null;
  const costBasis = costComplete ? sum('costBasis') : null;
  const unrealizedGain = gainComplete ? sum('unrealizedGain') : null;
  return {
    marketValue,
    costBasis, unrealizedGain,
    unrealizedGainPercent: unrealizedGain !== null && costBasis > 0 ? finiteArithmetic(unrealizedGain / costBasis * 100) : null,
    pricedCount, totalCount, complete: gainComplete && marketValue !== null && costBasis !== null && unrealizedGain !== null,
  };
}

function monthsBefore(now, months) {
  const value = new Date(now), day = value.getUTCDate();
  value.setUTCDate(1); value.setUTCMonth(value.getUTCMonth() - months);
  const last = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0)).getUTCDate();
  value.setUTCDate(Math.min(day, last));
  return value.getTime();
}

export function priceWindow(range, now = Date.now()) {
  if (!RANGES.has(range)) throw new PerformanceError('Choose a supported chart range.');
  const start = range === '1D' ? now - 8 * DAY_MS : range === '1W' ? now - 7 * DAY_MS : monthsBefore(now, { '1M': 1, '3M': 3, '1Y': 12, '5Y': 60 }[range]);
  return { start_time: new Date(start).toISOString(), end_time: new Date(now).toISOString(), interval: range === '1D' ? '5minute' : range === '1W' ? 'hour' : range === '5Y' ? 'week' : 'day', bounds: 'regular', adjustment_type: 'split' };
}

function nyTradingDate(at) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
}

export function normalizePriceHistory(data, symbol, range, window) {
  const unavailable = { symbol, range, interval: window.interval, kind: 'split_adjusted_price', points: [], startPrice: null, endPrice: null, change: null, changePercent: null, notice: STOCK_NOTICE, available: false };
  const rows = Array.isArray(data?.results) ? data.results.filter(row => row?.symbol === symbol) : [];
  if (rows.length !== 1 || !Array.isArray(rows[0].bars) || rows[0].bounds !== 'regular' || rows[0].interval !== window.interval) return { ...unavailable, notice: 'Robinhood did not return matching regular-session price history. Try refreshing the chart.' };
  const minimum = Date.parse(window.start_time), maximum = Date.parse(window.end_time);
  const byTime = new Map(), conflicts = new Set();
  let omitted = false;
  for (const bar of rows[0].bars) {
    if (!record(bar) || bar.interpolated === true || (bar.session && bar.session !== 'reg')) continue;
    const at = timestamp(bar.begins_at), open = positive(bar.open_price), close = positive(bar.close_price);
    if (at === null || at < minimum || at > maximum || open === null || close === null) { omitted = true; continue; }
    const normalized = { at: new Date(at).toISOString(), open, close };
    if (conflicts.has(at)) continue;
    const previous = byTime.get(at);
    if (previous && (previous.open !== open || previous.close !== close)) { byTime.delete(at); conflicts.add(at); omitted = true; continue; }
    byTime.set(at, normalized);
  }
  let bars = [...byTime.values()].sort((a, b) => a.at.localeCompare(b.at));
  if (range === '1D' && bars.length) {
    const day = nyTradingDate(bars.at(-1).at);
    bars = bars.filter(bar => nyTradingDate(bar.at) === day);
  }
  if (!bars.length) return { ...unavailable, notice: 'No regular-session price bars are available for this range.' };
  const startPrice = bars[0].open, endPrice = bars.at(-1).close;
  return {
    symbol, range, interval: rows[0].interval, kind: 'split_adjusted_price', available: true,
    points: bars.map(bar => ({ at: bar.at, value: bar.close })),
    startPrice, endPrice, change: finiteArithmetic(endPrice - startPrice), changePercent: finiteArithmetic((endPrice / startPrice - 1) * 100),
    notice: `${STOCK_NOTICE}${range === '1D' ? ' Shows the latest available regular trading session.' : ''}${omitted ? ' Inconsistent or invalid bars were omitted.' : ''}`,
  };
}

/** Provider reads plus this app's own observations only. Never places an order. */
export async function collectPerformance({ mcp, getAccount, getPositions, getHistory, recordObservation, now = Date.now }, input = {}) {
  if (!record(input)) throw new PerformanceError('Select an account before loading performance.');
  const range = input.range ?? '1M';
  if (!RANGES.has(range)) throw new PerformanceError('Choose a supported chart range.');
  if (input.symbol !== undefined && (typeof input.symbol !== 'string' || !TICKER.test(input.symbol))) throw new PerformanceError('Choose a held stock to view its chart.');
  const account = await getAccount(input.accountNumber);
  const warnings = new Set();
  const reads = await Promise.allSettled([
    mcp.callTool('get_portfolio', { account_number: input.accountNumber }).then(valuePayload),
    getPositions(input.accountNumber),
  ]);
  const portfolio = reads[0].status === 'fulfilled' ? reads[0].value : null;
  const positions = reads[1].status === 'fulfilled' && Array.isArray(reads[1].value) ? reads[1].value : null;
  if (!portfolio) warnings.add('Account value could not be refreshed. Previously recorded observations are still shown.');
  else if (portfolio.currency !== 'USD') warnings.add('USD account values were not available. No account-value observation was recorded.');
  if (!positions) warnings.add('Holdings could not be refreshed. Try refreshing before assessing stock performance.');
  if (portfolio) await recordObservation(input.accountNumber, portfolio);
  const grouped = new Map(); let omittedCount = 0;
  for (const position of positions ?? []) {
    if (!record(position) || typeof position.symbol !== 'string' || !TICKER.test(position.symbol)) { omittedCount++; continue; }
    if (decimal(position.quantity) === 0) continue;
    const group = grouped.get(position.symbol) ?? []; group.push(position); grouped.set(position.symbol, group);
  }
  const symbols = [...grouped.keys()].sort();
  if (input.symbol && positions && !grouped.has(input.symbol)) throw new PerformanceError('The selected symbol is not a current holding in this account.', 422);
  if (omittedCount) warnings.add('Some holdings did not include a valid symbol. Equity totals are unavailable until all holdings can be read.');
  const quotes = new Map(), quoteConflicts = new Set();
  const quoteFingerprint = q => JSON.stringify([q?.symbol, q?.state, q?.has_traded, q?.last_trade_price, q?.venue_last_trade_time, q?.last_non_reg_trade_price, q?.venue_last_non_reg_trade_time, q?.adjusted_previous_close]);
  for (let offset = 0; offset < symbols.length; offset += 20) {
    const chunk = symbols.slice(offset, offset + 20);
    try {
      const result = valuePayload(await mcp.callTool('get_equity_quotes', { symbols: chunk }));
      if (!Array.isArray(result.results)) throw new PerformanceError('Quotes unavailable.', 502);
      for (const row of result.results) {
        if (!row || !chunk.includes(row.symbol) || quoteConflicts.has(row.symbol)) continue;
        if (quotes.has(row.symbol) && quoteFingerprint(quotes.get(row.symbol)) !== quoteFingerprint(row.quote)) {
          quotes.delete(row.symbol); quoteConflicts.add(row.symbol);
          warnings.add('Robinhood returned conflicting quotes for a holding. Its value and gain/loss remain unavailable.');
        } else quotes.set(row.symbol, row.quote);
      }
    } catch {
      warnings.add('Some stock quotes could not be refreshed. Their values and gain/loss are shown as unavailable.');
    }
  }
  const observedAt = now();
  const holdings = symbols.map(symbol => heldRow(grouped.get(symbol)[0], quotes.get(symbol), observedAt, grouped.get(symbol).length !== 1));
  if (holdings.some(row => row.price === null)) warnings.add('One or more holdings have no usable quote. Their market values and gain/loss are unavailable.');
  if (holdings.some(row => row.costBasis === null)) warnings.add('Unrealized gain/loss requires a reported average cost for a long position. Missing cost basis, short, or mixed positions remain unavailable.');
  const selectedSymbol = input.symbol && grouped.has(input.symbol) ? input.symbol : symbols[0];
  let stockHistory = null;
  if (selectedSymbol) {
    const window = priceWindow(range, observedAt);
    try {
      if (typeof mcp.getToolSchema === 'function' && !mcp.getToolSchema('get_equity_historicals')) throw new PerformanceError('Historical price data is not available in this Robinhood connection.', 503);
      const history = valuePayload(await mcp.callTool('get_equity_historicals', { symbols: [selectedSymbol], ...window }));
      stockHistory = normalizePriceHistory(history, selectedSymbol, range, window);
      if (!stockHistory.available) warnings.add(stockHistory.notice);
    } catch {
      stockHistory = { symbol: selectedSymbol, range, interval: window.interval, kind: 'split_adjusted_price', points: [], startPrice: null, endPrice: null, change: null, changePercent: null, notice: 'Price history is unavailable for this connection or symbol. Reconnect or refresh to try again.', available: false };
      warnings.add('Stock price history could not be refreshed. Your account values and holding metrics remain available.');
    }
  }
  const saved = getHistory()[input.accountNumber];
  const name = typeof account.nickname === 'string' && account.nickname ? account.nickname : typeof account.brokerage_account_type === 'string' ? account.brokerage_account_type : 'Account';
  return {
    accountLabel: `${name} ••••${account.account_number.slice(-4)}`,
    ...balanceValues(portfolio),
    asOf: new Date(now()).toISOString(), accountAvailable: portfolio !== null, holdingsAvailable: positions !== null,
    holdings, equitySummary: summary(holdings, positions !== null, omittedCount),
    portfolioHistory: { kind: 'account_value_observations', points: structuredClone(saved?.points ?? []), startedAt: saved?.startedAt ?? null, notice: ACCOUNT_NOTICE },
    stockHistory, warnings: [...warnings],
  };
}
