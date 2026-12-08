import { randomUUID } from 'node:crypto';
import { allocateBuy, allocateSell, allocateWeightedSell, money } from '../lib/basket-engine.ts';
import { collectPerformance, normalizeEquityQuote, PerformanceError, recordPortfolioObservation, restorePerformanceHistory } from '../lib/performance-service.mjs';
import { BasketBook, planBasketFunding } from '../lib/tracked-baskets.mjs';
import { collectAnalytics, restoreAnalyticsState, recordCashFlow, removeCashFlow } from '../lib/portfolio-analytics.mjs';

const TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL_FAILURES = new Set(['rejected', 'failed', 'voided', 'cancelled', 'locate_failed', 'pending_cancelled', 'partially_filled_rest_cancelled']);
const ACCEPTED_STATES = new Set(['new', 'queued', 'confirmed', 'unconfirmed', 'partially_filled', 'filled']);
const UNCERTAIN = new Set(['submitting', 'unknown']);
const OPEN_ORDER_STATES = new Set(['submitting', 'unknown', 'new', 'queued', 'confirmed', 'unconfirmed', 'partially_filled', 'pending_cancel']);
export class AppError extends Error {
  constructor(message, status = 400, details) { super(message); this.status = status; this.details = details; }
}
function payload(result) {
  const failed = value => value && typeof value === 'object' && (
    value.isError === true || value.success === false || value.ok === false ||
    (typeof value.status === 'string' && ['error', 'failed', 'failure', 'rejected'].includes(value.status.toLowerCase())) ||
    (Object.hasOwn(value, 'error') && value.error !== null && value.error !== undefined && value.error !== false && value.error !== '')
  );
  if (failed(result) || failed(result?.data)) throw new AppError('Robinhood reported an unsuccessful response. Check its order history before retrying any trade.', 502, result);
  if (!result || typeof result !== 'object' || !result.data || typeof result.data !== 'object') {
    throw new AppError('Robinhood returned an unexpected response. No new batch can be submitted until the response is resolved.', 502);
  }
  return result.data;
}
function finite(value, label, { negative = false } = {}) {
  const parsed = nullableMoney(value);
  if (parsed === null || (!negative && parsed < 0)) {
    throw new AppError(`Robinhood did not return a valid ${label}. Refresh your account.`, 502);
  }
  return parsed;
}
function nullableMoney(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value))) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}
function balanceFields(portfolio) {
  const currencyCode = value => typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : null;
  const portfolioCurrency = currencyCode(portfolio.currency);
  const powerCurrency = currencyCode(portfolio.buying_power?.display_currency);
  const currency = portfolioCurrency || powerCurrency;
  const matchingCurrency = powerCurrency && (!portfolioCurrency || portfolioCurrency === powerCurrency);
  return {
    buyingPower: matchingCurrency ? nullableMoney(portfolio.buying_power?.buying_power) : null,
    cashBuyingPower: matchingCurrency ? nullableMoney(portfolio.buying_power?.unleveraged_buying_power) : null,
    cashBalance: currency ? nullableMoney(portfolio.cash) : null,
    totalValue: currency ? nullableMoney(portfolio.total_value) : null,
    currency,
  };
}
function restoredStateError() {
  return new AppError('The saved broker state is invalid. Trading is disabled until the order journal is checked.', 503);
}
export function publicBatch(batch) {
  const copy = structuredClone(batch);
  delete copy.accountNumber;
  return copy;
}
function restoreBatches(initialBatches) {
  if (!Array.isArray(initialBatches)) throw restoredStateError();
  const batches = structuredClone(initialBatches), batchIds = new Set(), refs = new Set();
  for (const batch of batches) {
    if (!batch || typeof batch !== 'object' || !UUID.test(batch.batchId) || batchIds.has(batch.batchId) ||
        !Array.isArray(batch.orders) || batch.orders.length < 1 || batch.orders.length > 20) throw restoredStateError();
    if (batch.accountNumber !== undefined && (typeof batch.accountNumber !== 'string' || !batch.accountNumber || batch.accountNumber.length > 80 ||
        (batch.accountLast4 !== undefined && batch.accountNumber.slice(-4) !== batch.accountLast4))) throw restoredStateError();
    if (batch.basketId !== undefined && (typeof batch.basketId !== 'string' || !batch.basketId || batch.basketId.length > 100 || !batch.accountNumber)) throw restoredStateError();
    batchIds.add(batch.batchId);
    for (const row of batch.orders) {
      if (!row || typeof row !== 'object' || !TICKER.test(row.symbol) || !UUID.test(row.refId) || refs.has(row.refId) ||
          typeof row.state !== 'string' || !row.state || (row.side !== undefined && !['buy', 'sell'].includes(row.side))) throw restoredStateError();
      if (row.basketAccountingReconciled && (!row.basketReconciliationFill ||
          nullableMoney(row.basketReconciliationFill.quantity) === null || Number(row.basketReconciliationFill.quantity) < 0 ||
          (row.basketReconciliationFill.averagePrice !== null && (nullableMoney(row.basketReconciliationFill.averagePrice) === null || Number(row.basketReconciliationFill.averagePrice) <= 0)))) throw restoredStateError();
      refs.add(row.refId);
    }
  }
  return batches;
}
function restoreReviews(initialReviews, batches) {
  if (!Array.isArray(initialReviews)) throw restoredStateError();
  const reviews = new Map(), refs = new Set();
  const batchRefs = new Set(batches.flatMap(batch => batch.orders.map(row => row.refId)));
  const validNumber = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const orderKeys = new Set(['account_number', 'symbol', 'side', 'type', 'market_hours', 'time_in_force', 'dollar_amount', 'quantity', 'estimatedAmount', 'market_data_disclosure', 'order_checks', 'ref_id']);
  for (const review of structuredClone(initialReviews)) {
    if (!review || typeof review !== 'object' || !UUID.test(review.reviewId) || reviews.has(review.reviewId) ||
        typeof review.accountNumber !== 'string' || !review.accountNumber || review.accountNumber.length > 80 ||
        !['buy', 'sell'].includes(review.action) || typeof review.useMargin !== 'boolean' ||
        !validNumber(review.cashReserve ?? 0) || !validNumber(review.total) ||
        typeof review.expiresAt !== 'string' || !Number.isFinite(Date.parse(review.expiresAt)) ||
        !['reviewed', 'validating', 'submitting', 'submitted', 'invalidated', 'consumed', 'failed'].includes(review.state) ||
        !Array.isArray(review.orders) || review.orders.length < 1 || review.orders.length > 20) throw restoredStateError();
    review.cashReserve ??= 0;
    if (review.basketId !== undefined && (typeof review.basketId !== 'string' || !review.basketId || review.basketId.length > 100 || !Number.isSafeInteger(review.basketRevision) || review.basketRevision < 0)) throw restoredStateError();
    for (const row of review.orders) {
      if (!row || typeof row !== 'object' || Object.keys(row).some(key => !orderKeys.has(key)) ||
          row.account_number !== review.accountNumber || !TICKER.test(row.symbol) || row.side !== review.action ||
          row.type !== 'market' || row.market_hours !== 'regular_hours' || row.time_in_force !== 'gfd' ||
          !UUID.test(row.ref_id) || refs.has(row.ref_id) || !validNumber(row.estimatedAmount) || row.estimatedAmount <= 0 ||
          typeof row.market_data_disclosure !== 'string' || !row.market_data_disclosure ||
          !row.order_checks || typeof row.order_checks !== 'object' || Array.isArray(row.order_checks)) throw restoredStateError();
      const amount = row.side === 'buy' ? row.dollar_amount : row.quantity;
      if (typeof amount !== 'string' || !/^\d+(?:\.\d+)?$/.test(amount) || !Number.isFinite(Number(amount)) || Number(amount) <= 0 ||
          (row.side === 'buy' ? row.quantity !== undefined || Number(amount) !== row.estimatedAmount : row.dollar_amount !== undefined)) throw restoredStateError();
      refs.add(row.ref_id);
    }
    if (Math.abs(review.total - review.orders.reduce((sum, row) => sum + row.estimatedAmount, 0)) > 0.000001) throw restoredStateError();
    if (review.batchId !== undefined) {
      const batch = batches.find(row => row.batchId === review.batchId);
      if (!UUID.test(review.batchId) || !batch || batch.orders.length !== review.orders.length ||
          (batch.accountNumber !== undefined && batch.accountNumber !== review.accountNumber) ||
          batch.orders.some((row, index) => row.refId !== review.orders[index].ref_id || row.symbol !== review.orders[index].symbol || row.side !== review.orders[index].side)) throw restoredStateError();
      review.state = 'submitted'; // A recorded batch is consumed even when its response was lost.
    } else if (review.state !== 'reviewed' || review.orders.some(row => batchRefs.has(row.ref_id))) {
      review.state = 'invalidated'; // Never resume interrupted validation or a missing batch mapping.
    }
    reviews.set(review.reviewId, review);
  }
  return reviews;
}
function numberInput(value, label, max = 100_000_000) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) throw new AppError(`Enter a valid ${label}.`);
  return value;
}
function symbolsInput(symbols) {
  if (!Array.isArray(symbols) || symbols.length < 1 || symbols.length > 20 || symbols.some(s => typeof s !== 'string' || !TICKER.test(s)) || new Set(symbols).size !== symbols.length) {
    throw new AppError('Choose between 1 and 20 unique stock symbols.');
  }
  return symbols;
}
function itemsInput(items) {
  if (!Array.isArray(items)) throw new AppError('A basket is required.');
  symbolsInput(items.map(item => item?.symbol));
  return items.map(item => ({ symbol: item.symbol, weight: numberInput(item.weight, 'allocation percentage', 100) }));
}
function mask(value) { return `••••${String(value).slice(-4)}`; }
function accountSort(a, b) {
  const rank = x => x.is_default ? 0 : x.agentic_allowed ? 1 : x.brokerage_account_type?.startsWith('ira') ? 3 : 2;
  return rank(a) - rank(b) || a.account_number.localeCompare(b.account_number);
}
function accountLabel(a) { return `${a.nickname || a.brokerage_account_type || 'Account'} ${mask(a.account_number)}`; }
function cursorFrom(next) {
  if (!next) return null;
  try {
    const cursor = new URL(next).searchParams.get('cursor');
    if (!cursor) throw new Error('Missing cursor');
    return cursor;
  } catch { throw new AppError('Robinhood returned an invalid pagination cursor.', 502); }
}
function extractQuotes(rows, symbols, now) {
  const quotes = new Map(), conflicts = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !symbols.includes(row.symbol) || conflicts.has(row.symbol)) continue;
    if (quotes.has(row.symbol)) {
      quotes.set(row.symbol, { price: null, asOf: null });
      conflicts.add(row.symbol);
      continue;
    }
    const quote = normalizeEquityQuote(row.quote, row.symbol, now);
    quotes.set(row.symbol, { price: quote.price, asOf: quote.priceAsOf });
  }
  return quotes;
}
const SHARE_UNITS = 100_000_000;
// Per-order fill records kept before fully filled orders start being closed out.
const FILL_RECORD_TARGET = 1000;
function shareUnits(value) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * SHARE_UNITS) : 0;
}
/** Shares of one basket row still free to sell after its open sell orders.
 * Whole 1e-8 share units keep float noise such as 0.3 - 0.1 out of planning. */
function availableAfterPendingSells(row, pending) {
  const reserved = pending.filter(order => order.side === 'sell' && order.symbol === row.symbol)
    .reduce((total, order) => total + Math.max(0, shareUnits(order.quantity) - shareUnits(order.filledQuantity)), 0);
  return Math.max(0, Math.min(shareUnits(row.availableQuantity), shareUnits(row.quantity) - reserved)) / SHARE_UNITS;
}
/** Unfilled dollars of open buy orders, by symbol, in whole cents. */
function pendingBuyAmounts(pending) {
  const amounts = {};
  for (const order of pending) {
    if (order.side !== 'buy' || !Number.isFinite(order.amount)) continue;
    const filled = Number(order.filledQuantity ?? 0) * Number(order.averagePrice ?? 0);
    const cents = Math.round((order.amount - (Number.isFinite(filled) ? filled : 0)) * 100);
    if (cents > 0) amounts[order.symbol] = ((amounts[order.symbol] ?? 0) * 100 + cents) / 100;
  }
  return amounts;
}
function refreshedOrderIssue(row, order) {
  if (!order || typeof order !== 'object' || order.id !== row.orderId || order.symbol !== row.symbol || order.side !== row.side) {
    return 'The broker did not return a matching order identity. Check Robinhood Activity before trading again.';
  }
  if (typeof order.state !== 'string' || !order.state) return 'The broker did not return a valid order state. Check Robinhood Activity.';
  const decimal = value => typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value));
  if (!decimal(order.cumulative_quantity)) return 'The broker did not return a valid filled-share quantity. Check Robinhood Activity.';
  const filled = Number(order.cumulative_quantity);
  if (order.average_price !== null && (!decimal(order.average_price) || Number(order.average_price) <= 0)) {
    return 'The broker did not return a valid average fill price. Check Robinhood Activity.';
  }
  if (filled > 0 && order.average_price === null) return 'The broker returned filled shares without an average fill price. Check Robinhood Activity.';
  if (['filled', 'partially_filled', 'partially_filled_rest_cancelled'].includes(order.state) && filled <= 0) {
    return 'The broker fill state does not match the filled-share quantity. Check Robinhood Activity.';
  }
  if (order.quantity !== undefined && order.quantity !== null) {
    if (!decimal(order.quantity) || Number(order.quantity) <= 0 || filled > Number(order.quantity) + 0.00000001) {
      return 'The broker returned inconsistent requested and filled share quantities. Check Robinhood Activity.';
    }
    if (order.state === 'filled' && Math.abs(filled - Number(order.quantity)) > 0.00000001) {
      return 'The broker marked an order filled before its full share quantity was accounted for. Check Robinhood Activity.';
    }
  }
  if (row.quantity !== undefined && filled > Number(row.quantity) + 0.00000001) {
    return 'The broker filled-share quantity exceeds the reviewed sale quantity. Check Robinhood Activity.';
  }
  return null;
}

/** Orders are created solely by submit() after an immutable reviewed plan.
 * Hosted callers must serialize all operations for one user with a durable lock.
 */
export class BrokerService {
  /** requireSeenBatch: every review must name the newest batch its page has
   * shown, so a result the user never saw cannot be followed by a repeat.
   * basketStateBytes: storage limit for basket records (default 500,000). */
  constructor({ mcp, persist = async () => {}, persistState, initialBatches = [], initialReviews = [], initialPerformanceHistory = {}, initialBasketBook, initialAnalyticsState, now = () => Date.now(), requireSeenBatch = false, basketStateBytes, fillRecordTarget = FILL_RECORD_TARGET }) {
    if (typeof persist !== 'function' || (persistState !== undefined && typeof persistState !== 'function')) throw new TypeError('Persistence hooks must be functions.');
    this.mcp = mcp;
    this.persist = persist;
    this.persistState = persistState;
    this.now = now;
    this.requireSeenBatch = requireSeenBatch === true;
    if (!Number.isSafeInteger(fillRecordTarget) || fillRecordTarget < 0 || fillRecordTarget > 1900) throw new TypeError('The fill record target must be between 0 and 1900.');
    this.fillRecordTarget = fillRecordTarget;
    this.newBook = state => new BasketBook({ state, now, id: randomUUID, ...(basketStateBytes === undefined ? {} : { maxStateBytes: basketStateBytes }) });
    this.book = this.newBook(initialBasketBook);
    this.analyticsState = restoreAnalyticsState(initialAnalyticsState);
    this.performanceHistory = restorePerformanceHistory(initialPerformanceHistory, this.now());
    this.batches = restoreBatches(initialBatches);
    this.reviews = restoreReviews(initialReviews, this.batches);
    this.busy = false;
    this.shuttingDown = false;
    for (const batch of this.batches) {
      let interrupted = false;
      for (const order of batch.orders) if (order.state === 'submitting') {
        order.state = 'unknown'; order.error = 'The app stopped while this order was being submitted. Check Robinhood before trading again.';
        interrupted = true;
      }
      if (interrupted) { batch.stopped = true; batch.reconciledByUser = false; }
      if (batch.orders.some(o => UNCERTAIN.has(o.state))) batch.needsReconciliation = !batch.reconciledByUser;
    }
  }
  exportState() { return structuredClone({ version: 1, reviews: [...this.reviews.values()], batches: this.batches, performanceHistory: this.performanceHistory, basketBook: this.book.exportState(), analyticsState: this.analyticsState }); }
  beginShutdown() { this.shuttingDown = true; }
  requireRunning() {
    if (!this.shuttingDown) return;
    const error = new AppError('The local server is shutting down. No further orders will be sent.', 503);
    error.code = 'LOCAL_SHUTDOWN';
    throw error;
  }
  basketList() { return this.book.list(); }
  bookError(error) {
    if (error instanceof AppError) return error;
    if (error && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) return new AppError(error.message, error.status);
    return error;
  }
  pendingOrders(accountNumber, basketId) {
    return this.batches.filter(batch => batch.accountNumber === accountNumber && (basketId === undefined || batch.basketId === basketId))
      .flatMap(batch => batch.orders.filter(row => OPEN_ORDER_STATES.has(row.state) && !(UNCERTAIN.has(row.state) && batch.reconciledByUser)).map(row => ({ ...row, batchId: batch.batchId, basketId: batch.basketId })));
  }
  requireNoPendingOwnershipChange(accountNumber) {
    if (this.busy || (accountNumber && this.pendingOrders(accountNumber).length)) throw new AppError('Update Activity and wait for pending or uncertain orders before changing basket ownership. No order was changed.', 409);
  }
  requireBasketFillCapacity(orderCount) {
    const recorded = this.book.exportState().fills;
    const pending = this.batches.filter(batch => batch.basketId).flatMap(batch => batch.orders)
      .filter(row => OPEN_ORDER_STATES.has(row.state) && !Object.hasOwn(recorded, row.refId)).length;
    try {
      this.closeFilledOrderRecords(orderCount + pending);
      try { this.book.assertFillCapacity(orderCount + pending); }
      catch (error) {
        // Short on space rather than on record count: close every eligible order, then check again.
        if (!this.closeFilledOrderRecords(orderCount + pending, 0)) throw error;
        this.book.assertFillCapacity(orderCount + pending);
      }
    } catch (error) { throw this.bookError(error); }
  }
  /** The book keeps one cumulative fill record per order so a repeated status
   * read never counts twice. A fully filled order cannot report another fill,
   * so once many records exist the oldest such orders are closed at their final
   * fill and their records released. A closed order keeps that fill as its
   * baseline: an identical later report is ignored and a different one stops
   * trading for reconciliation, exactly as after Match holdings. Marking the
   * order and releasing its record happen together, before anything is saved. */
  closeFilledOrderRecords(expected = 0, target = this.fillRecordTarget) {
    const records = this.book.fillRecords();
    let excess = records.length + expected - target;
    if (excess <= 0) return 0;
    const rows = new Map();
    for (const batch of this.batches) if (batch.basketId && !batch.accountingIssue) for (const row of batch.orders) rows.set(row.refId, row);
    const closed = [];
    for (const record of records) {
      if (excess <= 0) break;
      const row = rows.get(record.refId);
      if (!row || row.accountingError) continue;
      if (!row.basketAccountingReconciled) {
        const price = nullableMoney(row.averagePrice), filled = shareUnits(row.filledQuantity);
        if (row.state !== 'filled' || nullableMoney(row.filledQuantity) === null || filled <= 0 || filled !== shareUnits(record.quantity) || price === null || price <= 0) continue;
        row.basketAccountingReconciled = true;
        row.basketReconciliationFill = { quantity: row.filledQuantity, averagePrice: row.averagePrice };
      }
      closed.push(record.refId); excess -= 1;
    }
    return closed.length ? this.book.releaseFills(closed).released : 0;
  }
  async editBaskets(input) {
    if (this.busy) throw new AppError('Wait for the active batch before editing baskets.', 409);
    const previous = this.book.exportState();
    try {
      const existing = this.book.list().baskets.find(row => row.id === (input.basketId ?? input.basket?.id));
      if (existing?.accountNumber) this.requireNoPendingOwnershipChange(existing.accountNumber);
      let result;
      switch (input.operation) {
        case 'save': result = this.book.save(input); break;
        case 'archive': result = this.book.archive(input); break;
        case 'restore': result = this.book.restore(input); break;
        case 'import': result = this.book.importTemplates(input); break;
        default: throw new AppError('Choose a supported basket change.');
      }
      await this.saveJournal();
      return result;
    } catch (error) { this.book = this.newBook(previous); throw this.bookError(error); }
  }
  async loadBasketAccount(accountNumber, { checkedAccount } = {}) {
    const account = checkedAccount ?? await this.selectAccount(accountNumber);
    const [portfolioResult, positions] = await Promise.all([
      this.mcp.callTool('get_portfolio', { account_number: accountNumber }), this.positions(accountNumber),
    ]);
    const portfolio = payload(portfolioResult);
    const seen = new Set(), holdings = [];
    for (const position of positions) {
      const quantity = nullableMoney(position?.quantity);
      if (quantity === 0) continue;
      if (!position || !TICKER.test(position.symbol ?? '') || quantity === null || seen.has(position.symbol)) throw new AppError('Holdings could not be matched unambiguously. Refresh before assigning shares or reviewing a tracked basket.', 502);
      seen.add(position.symbol);
      if (quantity < 0 || (position.type && !['long', 'equity', 'stock'].includes(position.type))) continue;
      const available = nullableMoney(position.shares_available_for_sells);
      if (available === null || available < 0 || available > quantity + 0.00000001) throw new AppError('Sellable holdings could not be verified. Refresh before changing a tracked basket.', 502);
      holdings.push({ symbol: position.symbol, quantity, availableQuantity: available, price: null, averageCost: nullableMoney(position.average_buy_price) });
    }
    const symbols = [...new Set([...holdings.map(row => row.symbol), ...this.book.list().baskets.filter(row => row.accountNumber === accountNumber && !row.archivedAt).flatMap(row => row.items.map(item => item.symbol))])].sort();
    if (symbols.length > 600) throw new AppError('This account has too many symbols for a complete basket update. No ownership records were changed.', 422);
    const quotes = new Map(), warnings = [];
    for (let offset = 0; offset < symbols.length; offset += 20) {
      const chunk = symbols.slice(offset, offset + 20);
      try {
        const data = payload(await this.mcp.callTool('get_equity_quotes', { symbols: chunk }));
        if (!Array.isArray(data.results)) throw new Error('Missing quotes');
        for (const [symbol, quote] of extractQuotes(data.results, chunk, this.now())) quotes.set(symbol, quote);
      } catch { warnings.push('Some prices could not be refreshed. Unpriced holdings remain unavailable.'); }
    }
    for (const row of holdings) row.price = quotes.get(row.symbol)?.price ?? null;
    for (const symbol of symbols) if (!seen.has(symbol)) holdings.push({ symbol, quantity: 0, availableQuantity: 0, price: quotes.get(symbol)?.price ?? null, averageCost: null });
    await this.recordPerformanceObservation(accountNumber, portfolio);
    return { account, portfolio, holdings, warnings: [...new Set(warnings)] };
  }
  basketAccountResult(accountNumber, data) {
    const result = this.book.snapshot(accountNumber, data.holdings);
    for (const basket of result.baskets) {
      const pending = this.pendingOrders(accountNumber, basket.id);
      for (const row of basket.holdings) row.availableQuantity = availableAfterPendingSells(row, pending);
      basket.pendingOrders = pending.length;
      basket.pendingBuys = pendingBuyAmounts(pending);
    }
    return { ...result, ...balanceFields(data.portfolio), accountValue: balanceFields(data.portfolio).totalValue, accountLabel: accountLabel(data.account), warnings: data.warnings, pendingOrders: this.pendingOrders(accountNumber).length };
  }
  async basketSnapshot({ accountNumber }) {
    const data = await this.loadBasketAccount(accountNumber);
    try {
      const observed = this.book.observe(accountNumber, data.holdings);
      if (observed.changed) await this.saveJournal();
      return this.basketAccountResult(accountNumber, data);
    } catch (error) { throw this.bookError(error); }
  }
  async assignBasket(input) {
    this.requireNoPendingOwnershipChange(input.accountNumber);
    const data = await this.loadBasketAccount(input.accountNumber), previous = this.book.exportState();
    this.requireNoPendingOwnershipChange(input.accountNumber);
    try {
      this.book.assign(input, data.holdings);
      this.book.observe(input.accountNumber, data.holdings);
      await this.saveJournal();
      return this.basketAccountResult(input.accountNumber, data);
    } catch (error) { this.book = this.newBook(previous); throw this.bookError(error); }
  }
  async reconcileBaskets(input) {
    if (input.confirm !== true) throw new AppError('Review the proposed ownership quantities and confirm reconciliation.');
    this.requireNoPendingOwnershipChange(input.accountNumber);
    const data = await this.loadBasketAccount(input.accountNumber), previous = this.book.exportState(), previousBatches = structuredClone(this.batches);
    this.requireNoPendingOwnershipChange(input.accountNumber);
    try {
      this.book.reconcile(input, data.holdings);
      this.book.observe(input.accountNumber, data.holdings);
      for (const batch of this.batches.filter(row => row.accountNumber === input.accountNumber && row.basketId)) {
        for (const order of batch.orders) if (order.accountingError || (batch.reconciledByUser && UNCERTAIN.has(order.state))) {
          order.basketAccountingReconciled = true;
          order.basketReconciliationFill = { quantity: order.filledQuantity ?? '0', averagePrice: order.averagePrice ?? null };
          delete order.accountingError;
        }
        batch.accountingIssue = false;
        batch.needsReconciliation = !batch.reconciledByUser && batch.orders.some(row => UNCERTAIN.has(row.state));
        batch.accountingReconciledAt = new Date(this.now()).toISOString();
      }
      await this.saveJournal();
      return this.basketAccountResult(input.accountNumber, data);
    } catch (error) { this.book = this.newBook(previous); this.batches = previousBatches; throw this.bookError(error); }
  }
  async analytics(input) {
    try {
      return await collectAnalytics({ mcp: this.mcp, now: this.now, getAccount: number => this.selectAccount(number), getHistory: () => this.performanceHistory, getBasketSnapshot: number => this.basketSnapshot({ accountNumber: number }), analyticsState: this.analyticsState }, input);
    } catch (error) { throw this.bookError(error); }
  }
  async cashFlow(input) {
    if (this.busy) throw new AppError('Wait for the active batch before recording a cash flow.', 409);
    await this.selectAccount(input.accountNumber);
    const previous = this.analyticsState;
    try {
      this.analyticsState = input.operation === 'remove' ? removeCashFlow(this.analyticsState, input) : recordCashFlow(this.analyticsState, input, this.now());
      await this.saveJournal();
      return { revision: this.analyticsState.revision, flows: this.analyticsState.accounts[input.accountNumber] ?? [] };
    } catch (error) { this.analyticsState = previous; throw this.bookError(error); }
  }
  applyBasketFill(batch, outcome, order) {
    if (!batch.basketId) return;
    try {
      if (outcome.basketAccountingReconciled) {
        const baseline = outcome.basketReconciliationFill;
        if (Number(order.cumulative_quantity) === Number(baseline?.quantity) &&
            (order.average_price === null ? baseline?.averagePrice === null : Number(order.average_price) === Number(baseline?.averagePrice))) return;
        throw new Error('A previously reconciled order has a different reported fill.');
      }
      if (!Number(order.cumulative_quantity)) return;
      this.book.applyFill({ accountNumber: batch.accountNumber, basketId: batch.basketId, refId: outcome.refId, symbol: outcome.symbol, side: outcome.side, quantity: order.cumulative_quantity, averagePrice: order.average_price, at: new Date(this.now()).toISOString() });
    } catch (error) {
      outcome.accountingError = 'The reported fill could not be applied to the basket. Check Robinhood Activity and reconcile holdings before trading again.';
      batch.accountingIssue = true; batch.needsReconciliation = true; batch.stopped = true;
    }
  }
  trackedTradingHoldings(review, positions, excludeRefId) {
    const seen = new Set(), holdings = [];
    for (const position of positions) {
      const quantity = nullableMoney(position?.quantity);
      if (quantity === 0) continue;
      if (!position || !TICKER.test(position.symbol ?? '') || quantity === null || seen.has(position.symbol)) throw new AppError('Holdings could not be verified for this tracked basket.', 502);
      seen.add(position.symbol);
      if (quantity < 0) continue;
      const available = nullableMoney(position.shares_available_for_sells);
      if (available === null || available < 0 || available > quantity + 0.00000001) throw new AppError('Available shares could not be verified for this tracked basket.', 502);
      holdings.push({ symbol: position.symbol, quantity, availableQuantity: available, price: null });
    }
    const current = this.book.snapshot(review.accountNumber, holdings);
    if (current.issues.length) throw new AppError('Tracked holdings changed outside the app. Reconcile them before placing orders.', 409);
    const basket = current.baskets.find(row => row.id === review.basketId && !row.archivedAt);
    if (!basket) throw new AppError('This tracked basket is unavailable. Prepare a fresh review.', 409);
    const pending = this.pendingOrders(review.accountNumber, review.basketId).filter(row => row.refId !== excludeRefId);
    return basket.holdings.map(row => ({ ...row, availableQuantity: availableAfterPendingSells(row, pending) }));
  }
  async recordPerformanceObservation(accountNumber, portfolio) {
    const result = recordPortfolioObservation(this.performanceHistory, accountNumber, portfolio, this.now());
    if (result.changed) { this.performanceHistory = result.history; await this.saveJournal(); }
  }
  async performance(input) {
    try {
      return await collectPerformance({
        mcp: this.mcp, now: this.now,
        getAccount: accountNumber => this.selectAccount(accountNumber),
        getPositions: accountNumber => this.positions(accountNumber),
        getHistory: () => this.performanceHistory,
        recordObservation: (accountNumber, portfolio) => this.recordPerformanceObservation(accountNumber, portfolio),
      }, input);
    } catch (error) {
      if (error instanceof PerformanceError) throw new AppError(error.message, error.status);
      throw error;
    }
  }
  requireConnected() { if (!this.mcp.connected()) throw new AppError('Connect to Robinhood first.', 401); }
  async accounts() {
    this.requireConnected();
    const data = payload(await this.mcp.callTool('get_accounts', {}));
    if (!Array.isArray(data.accounts)) throw new AppError('Robinhood did not return an account list.', 502);
    return data.accounts.filter(a => a && typeof a.account_number === 'string').sort(accountSort);
  }
  async selectAccount(accountNumber, forTrading = false) {
    if (typeof accountNumber !== 'string' || !accountNumber || accountNumber.length > 80) throw new AppError('Select a Robinhood account before continuing.');
    const account = (await this.accounts()).find(a => a.account_number === accountNumber);
    if (!account) throw new AppError('The selected account is not available to this connection.', 403);
    if (forTrading && (account.agentic_allowed !== true || account.deactivated || account.permanently_deactivated || account.state !== 'active')) {
      throw new AppError('This account is not available for trading through this connection. Choose an active account marked as accessible.', 403);
    }
    return account;
  }
  async positions(accountNumber) {
    const positions = [], seen = new Set(); let cursor;
    for (let page = 0; page < 10; page++) {
      const data = payload(await this.mcp.callTool('get_equity_positions', { account_number: accountNumber, ...(cursor ? { cursor } : {}) }));
      if (!Array.isArray(data.positions)) throw new AppError('Robinhood did not return a complete holdings list.', 502);
      positions.push(...data.positions.filter(Boolean));
      const next = cursorFrom(data.next);
      if (!next) return positions;
      if (seen.has(next)) throw new AppError('The holdings list could not be completed. Refresh your account.', 502);
      seen.add(next); cursor = next;
    }
    throw new AppError('This account has too many holdings to verify completely in one request. No order was submitted.', 422);
  }
  async balances({ accountNumber }, { checkedAccount } = {}) {
    const account = checkedAccount || await this.selectAccount(accountNumber);
    const portfolio = payload(await this.mcp.callTool('get_portfolio', { account_number: accountNumber }));
    await this.recordPerformanceObservation(accountNumber, portfolio);
    return { ...balanceFields(portfolio), asOf: new Date(this.now()).toISOString(), accountLabel: accountLabel(account) };
  }
  async snapshot({ accountNumber, symbols }, { checkedAccount } = {}) {
    symbolsInput(symbols);
    const account = checkedAccount || await this.selectAccount(accountNumber);
    const [portfolioResult, positions, quotesResult] = await Promise.all([
      this.mcp.callTool('get_portfolio', { account_number: accountNumber }),
      this.positions(accountNumber),
      this.mcp.callTool('get_equity_quotes', { symbols }),
    ]);
    const portfolio = payload(portfolioResult), quoteData = payload(quotesResult);
    await this.recordPerformanceObservation(accountNumber, portfolio);
    const quoteMap = extractQuotes(quoteData.results, symbols, this.now());
    const holdings = positions.filter(p => symbols.includes(p.symbol)).map(p => ({
      symbol: p.symbol,
      quantity: finite(p.quantity, 'held shares', { negative: true }),
      availableQuantity: Math.max(0, finite(p.shares_available_for_sells, 'sellable shares', { negative: true })),
      price: quoteMap.get(p.symbol)?.price ?? null,
      quoteAsOf: quoteMap.get(p.symbol)?.asOf ?? null,
    }));
    return { ...balanceFields(portfolio), holdings, asOf: new Date(this.now()).toISOString(), accountLabel: accountLabel(account), quotes: Object.fromEntries(quoteMap) };
  }
  async ensureTradable(account, orders) {
    const symbols = orders.map(o => o.symbol);
    for (let i = 0; i < symbols.length; i += 10) {
      const data = payload(await this.mcp.callTool('get_equity_tradability', { account_number: account.account_number, symbols: symbols.slice(i, i + 10) }));
      for (const order of orders.filter(o => symbols.slice(i, i + 10).includes(o.symbol))) {
        const t = data.results?.find(row => row.symbol === order.symbol);
        const perType = t?.account_type_tradabilities?.find(row => row.account_type === account.brokerage_account_type)?.account_type_tradability;
        if (!t || t.tradeable !== true || t.state !== 'active' || perType === 'untradable' || (perType === 'position_closing_only' && order.side === 'buy')) throw new AppError(`${order.symbol} is not available for this trade in the selected account.`, 422);
        if (t.internal_halt_sessions?.includes('regular_hours')) throw new AppError(`${order.symbol} has a regular-hours trading restriction: ${t.internal_halt_details || t.internal_halt_reason || 'trading halt'}`, 422);
        const needsFractional = order.side === 'buy' || !Number.isInteger(order.quantity);
        if (needsFractional && t.fractional_tradability !== 'tradable') throw new AppError(`${order.symbol} does not currently support this fractional or dollar-based order. Remove it from this basket to continue.`, 422);
      }
    }
  }
  /** The page states the newest batch it has shown. A batch whose response was
   * lost, or that finished after a reload, must be seen before another review. */
  requireLatestBatchSeen(lastBatchId) {
    if (!this.requireSeenBatch && lastBatchId === undefined) return;
    if ((lastBatchId ?? null) === (this.batches.at(-1)?.batchId ?? null)) return;
    const error = new AppError('A batch was submitted that this page has not shown yet. Check its results in Order activity before preparing another batch. No order was sent.', 409);
    error.code = 'UNSEEN_BATCH';
    throw error;
  }
  assertReconciled() {
    if (this.batches.some(b => b.needsReconciliation || b.accountingIssue)) throw new AppError('An earlier batch has an uncertain outcome or a basket accounting difference. Check Activity and reconcile tracked holdings before preparing another batch.', 409);
  }
  async review(input) {
    this.requireConnected(); this.assertReconciled();
    if (this.busy) throw new AppError('A batch is being submitted. Wait for its results.', 409);
    this.requireLatestBatchSeen(input.lastBatchId);
    let tracked;
    if (input.basketId !== undefined) {
      const saved = this.book.list();
      if (typeof input.basketId !== 'string' || input.expectedBasketRevision !== saved.revision) throw new AppError('The saved baskets changed. Update your baskets and prepare a new review.', 409);
      tracked = saved.baskets.find(row => row.id === input.basketId && !row.archivedAt);
      if (!tracked || !tracked.accountNumber || tracked.accountNumber !== input.accountNumber) throw new AppError('Choose the account assigned to this tracked basket.', 409);
    }
    const allocationMode = input.allocationMode ?? 'weights';
    if (!['weights', 'underweight'].includes(allocationMode) || (!tracked && allocationMode !== 'weights')) throw new AppError('Choose a supported allocation mode for this basket.');
    if (!['buy', 'sell'].includes(input.action)) throw new AppError('Choose Buy or Sell.');
    if (typeof input.useMargin !== 'boolean') throw new AppError('Choose whether to include available margin.');
    const cashTargetSale = input.sellTarget !== undefined || input.sellWeights !== undefined;
    if (cashTargetSale && (input.action !== 'sell' || !tracked || input.sellPercent !== undefined)) {
      throw new AppError('Choose Cash target or Percent of shares for a sale from My baskets.');
    }
    let items = cashTargetSale ? itemsInput(input.sellWeights) : tracked && input.action === 'sell' ? [] : itemsInput(tracked ? tracked.items : input.items);
    if (cashTargetSale) numberInput(input.sellTarget, 'sale cash target');
    else if (input.action === 'buy') numberInput(input.budget, 'basket budget');
    else numberInput(input.sellPercent, 'sale percentage', 100);
    const cashReserve = input.action === 'buy' ? numberInput(input.cashReserve ?? 0, 'unallocated buying-power amount') : 0;
    const account = await this.selectAccount(input.accountNumber, true);
    const trackedInAccount = this.book.list().baskets.some(row => row.accountNumber === input.accountNumber);
    let snapshot, trackedSnapshot;
    if (tracked || trackedInAccount) {
      const data = await this.loadBasketAccount(input.accountNumber, { checkedAccount: account });
      const full = this.basketAccountResult(input.accountNumber, data);
      if (full.issues.length) throw new AppError('Tracked shares differ from Robinhood holdings. Reconcile the quantities in My baskets before trading.', 409);
      snapshot = { ...full, holdings: data.holdings };
      trackedSnapshot = full.baskets.find(row => row.id === tracked?.id);
      if (tracked && (full.revision !== input.expectedBasketRevision || !trackedSnapshot)) throw new AppError('The saved baskets changed. Update your baskets and prepare a new review.', 409);
      if (tracked && input.action === 'sell') {
        const held = trackedSnapshot.holdings.filter(row => row.quantity > 0);
        if (cashTargetSale) {
          const heldSymbols = new Set(held.map(row => row.symbol));
          if (items.some(item => !heldSymbols.has(item.symbol))) throw new AppError('Sale weights can only include shares assigned to this basket.', 422);
        } else items = itemsInput(held.map(row => ({ symbol: row.symbol, weight: row.targetWeight ?? 0 })));
      }
      if (!tracked && input.action === 'sell' && full.baskets.some(row => row.holdings.some(holding => holding.quantity > 0 && items.some(item => item.symbol === holding.symbol)))) throw new AppError('Some shares in this sale belong to tracked baskets. Sell from My baskets, or explicitly unassign those shares first.', 409);
    } else snapshot = await this.snapshot({ accountNumber: input.accountNumber, symbols: items.map(i => i.symbol) }, { checkedAccount: account });
    if (input.action === 'buy' && (snapshot.currency !== 'USD' || !Number.isFinite(snapshot.buyingPower) || !Number.isFinite(snapshot.cashBuyingPower))) {
      throw new AppError('Current USD buying power and cash-only buying power are unavailable. Refresh your account before preparing a purchase.', 422);
    }
    const funds = input.useMargin ? snapshot.buyingPower : Math.min(snapshot.buyingPower, snapshot.cashBuyingPower);
    if (input.action === 'buy' && (snapshot.cashBuyingPower < 0 || input.budget + cashReserve > funds + 0.000001)) throw new AppError('The basket and reserved amount exceed the currently available buying power for your selected cash/margin setting. Refresh and reduce the budget.', 422);
    // Open buy orders from this basket (or, for a template, from earlier template batches).
    const openBuys = input.action === 'buy' ? pendingBuyAmounts(this.pendingOrders(input.accountNumber, tracked?.id).filter(row => row.basketId === tracked?.id)) : {};
    let plan;
    try {
      if (cashTargetSale) plan = allocateWeightedSell(items, trackedSnapshot.holdings, input.sellTarget);
      else if (input.action === 'sell') plan = allocateSell(items, tracked ? trackedSnapshot.holdings : snapshot.holdings, input.sellPercent);
      else if (tracked) plan = planBasketFunding({ items, holdings: trackedSnapshot.holdings, budget: input.budget, mode: allocationMode, cashReserve, buyingPower: funds, pendingBuys: openBuys });
      else plan = allocateBuy(items, input.budget);
    } catch (error) { throw this.bookError(error); }
    if (plan.errors.length) throw new AppError(plan.errors.join(' '), 422);
    if (!plan.orders.length) throw new AppError('This basket contains no eligible orders of at least $1.', 422);
    const repeated = plan.orders.filter(row => openBuys[row.symbol] > 0).map(row => row.symbol);
    if (repeated.length) plan.warnings.push(`${repeated.join(', ')} already ${repeated.length === 1 ? 'has an open buy order' : 'have open buy orders'} from an earlier batch ($${repeated.reduce((sum, symbol) => sum + openBuys[symbol], 0).toFixed(2)} not yet filled). This review adds new orders; it does not replace them.`);
    if (tracked) this.requireBasketFillCapacity(plan.orders.length);
    await this.ensureTradable(account, plan.orders);
    const orders = [];
    // Sequential reviews bound broker load and never mutate the account.
    for (const row of plan.orders) {
      const args = { account_number: input.accountNumber, symbol: row.symbol, side: row.side, type: 'market', market_hours: 'regular_hours', time_in_force: 'gfd', ...(row.side === 'buy' ? { dollar_amount: row.dollarAmount.toFixed(2) } : { quantity: row.quantity.toFixed(6).replace(/\.?0+$/, '') }) };
      const reviewed = payload(await this.mcp.callTool('review_equity_order', args));
      if (reviewed.symbol !== args.symbol || reviewed.side !== args.side || reviewed.type !== 'market') throw new AppError('The broker review did not match the requested order. No order was submitted.', 502);
      if (!reviewed.quote_data || reviewed.quote_data.symbol !== row.symbol || reviewed.quote_data.has_traded !== true || reviewed.quote_data.state !== 'active' || !reviewed.market_data_disclosure) throw new AppError(`A matching broker quote and disclosure are unavailable for ${row.symbol}. Try reviewing again later.`, 422);
      if (!reviewed.order_checks || typeof reviewed.order_checks !== 'object' || Array.isArray(reviewed.order_checks)) throw new AppError(`The pre-trade checks for ${row.symbol} are unavailable.`, 502);
      if (row.side === 'buy' && (typeof reviewed.dollar_amount !== 'string' || Number(reviewed.dollar_amount) !== row.dollarAmount)) throw new AppError(`The reviewed dollar amount for ${row.symbol} changed. Prepare a fresh review.`, 502);
      if (row.side === 'sell' && (typeof reviewed.quantity !== 'string' || Number(reviewed.quantity) !== row.quantity)) throw new AppError(`The reviewed share quantity for ${row.symbol} changed. Prepare a fresh review.`, 502);
      const executionPrice = Number(row.side === 'buy' ? reviewed.quote_data.ask_price : reviewed.quote_data.bid_price) || Number(reviewed.quote_data.last_trade_price);
      if (!Number.isFinite(executionPrice) || executionPrice <= 0) throw new AppError(`The quote for ${row.symbol} is unavailable.`, 422);
      orders.push({ ...args, estimatedAmount: row.side === 'buy' ? row.dollarAmount : row.quantity * executionPrice, market_data_disclosure: reviewed.market_data_disclosure, order_checks: reviewed.order_checks, ref_id: randomUUID() });
    }
    const reviewId = randomUUID();
    const total = orders.reduce((sum, row) => sum + row.estimatedAmount, 0);
    const warnings = [...plan.warnings];
    if (cashTargetSale) {
      const shortfallCents = Math.round(plan.budget * 100) - Math.round(total * 100);
      if (shortfallCents > 0) warnings.push(`Estimated proceeds are ${money(shortfallCents / 100)} below the cash target.`);
    }
    if (input.action === 'sell') warnings.push(tracked ? 'This sale uses available shares assigned to this basket. Basket ownership does not select broker tax lots.' : 'Sales use available shares of these symbols in the selected account, including shares bought outside this template.');
    if (cashReserve > 0) warnings.push(`Leave at least $${cashReserve.toFixed(2)} of selected buying power unallocated, checked before each order.`);
    warnings.push('Market prices can change. Orders are submitted separately and can have different outcomes. Fees may apply.');
    const review = {
      reviewId, accountNumber: input.accountNumber, accountLabel: accountLabel(account),
      ...(tracked ? { basketId: tracked.id, basketName: tracked.name, basketRevision: input.expectedBasketRevision, allocationMode } : {}),
      useMargin: input.useMargin, cashReserve, action: input.action, expiresAt: new Date(this.now() + 180_000).toISOString(),
      orders, total, warnings, state: 'reviewed',
    };
    for (const [id, old] of this.reviews) if (Date.parse(old.expiresAt) < this.now() && !old.batchId) this.reviews.delete(id);
    if ([...this.reviews.values()].filter(row => row.state === 'reviewed' && !row.batchId).length >= 100) throw new AppError('Too many open reviews. Wait for older reviews to expire before preparing another basket.', 429);
    this.reviews.set(reviewId, review);
    try { await this.saveJournal(); }
    catch (error) { this.reviews.delete(reviewId); throw error; }
    return { reviewId, expiresAt: review.expiresAt, orders: orders.map(({ account_number, ...row }) => row), total, warnings, accountLabel: review.accountLabel, ...(tracked ? { basketId: tracked.id, basketName: tracked.name } : {}), ...(cashTargetSale ? { sellTarget: plan.budget } : {}) };
  }
  async saveJournal() {
    if (this.persistState) await this.persistState(this.exportState());
    else await this.persist(this.batches);
  }
  async submit({ reviewId, confirm }) {
    this.requireRunning();
    if (confirm !== true || typeof reviewId !== 'string' || !UUID.test(reviewId)) throw new AppError('Review this basket and explicitly confirm its orders.');
    const review = this.reviews.get(reviewId);
    if (!review) throw new AppError('This review is unavailable. Prepare a new review before trading.', 409);
    if (review.batchId) {
      const batch = this.batches.find(b => b.batchId === review.batchId);
      if (!batch) throw restoredStateError();
      return publicBatch(batch);
    }
    if (review.state !== 'reviewed' || this.busy) throw new AppError('A batch is already being submitted. Check Activity before trying again.', 409);
    if (Date.parse(review.expiresAt) <= this.now()) {
      review.state = 'invalidated'; await this.saveJournal();
      throw new AppError('This review has expired. Review the basket again for fresh quotes.', 409);
    }
    this.requireConnected(); this.assertReconciled();
    if (review.basketId && this.book.list().revision !== review.basketRevision) throw new AppError('The basket ownership or allocation changed after this review. Prepare a fresh review before submitting.', 409);
    if (review.basketId) this.requireBasketFillCapacity(review.orders.length);
    this.busy = true; review.state = 'validating';
    try {
      await this.saveJournal();
      await this.selectAccount(review.accountNumber, true);
      if (review.basketId && review.action === 'buy') this.trackedTradingHoldings(review, await this.positions(review.accountNumber));
      if (review.action === 'buy') {
        const data = payload(await this.mcp.callTool('get_portfolio', { account_number: review.accountNumber }));
        if (data.buying_power?.display_currency !== 'USD') throw new AppError('USD buying power could not be verified. No order was submitted.', 422);
        const buyingPower = finite(data.buying_power?.buying_power, 'buying power', { negative: true });
        const cash = finite(data.buying_power?.unleveraged_buying_power, 'cash-only buying power', { negative: true });
        if (cash < 0 || review.total + review.cashReserve > (review.useMargin ? buyingPower : Math.min(buyingPower, cash)) + 0.000001) throw new AppError('Buying power changed after review, or the reserved amount can no longer be preserved. Prepare a new basket review. No order was submitted.', 409);
      } else {
        const positions = await this.positions(review.accountNumber);
        const trackedHoldings = review.basketId ? this.trackedTradingHoldings(review, positions) : null;
        for (const row of review.orders) {
          const available = trackedHoldings ? trackedHoldings.find(p => p.symbol === row.symbol)?.availableQuantity : Number(positions.find(p => p.symbol === row.symbol)?.shares_available_for_sells);
          if (!Number.isFinite(available) || Number(row.quantity) > available) throw new AppError(`Sellable shares changed for ${row.symbol}. Prepare a new review. No order was submitted.`, 409);
        }
      }
      if (Date.parse(review.expiresAt) <= this.now()) throw new AppError('This review expired during account checks. Prepare a new review.', 409);
      this.requireRunning();
      const batch = { batchId: randomUUID(), createdAt: new Date(this.now()).toISOString(), accountNumber: review.accountNumber, accountLabel: review.accountLabel, accountLast4: review.accountNumber.slice(-4), ...(review.basketId ? { basketId: review.basketId, name: review.basketName } : {}), stopped: false, needsReconciliation: false, orders: review.orders.map(row => ({ symbol: row.symbol, side: row.side, state: 'not_sent', amount: row.estimatedAmount, ...(row.quantity ? { quantity: row.quantity } : {}), refId: row.ref_id })) };
      this.batches.push(batch); review.batchId = batch.batchId;
      // Persist BEFORE any network write. If disk persistence fails, no order is placed.
      await this.saveJournal();
      for (let i = 0; i < review.orders.length; i++) {
        const row = review.orders[i], outcome = batch.orders[i];
        const stoppedLocally = () => {
          if (!this.shuttingDown) return false;
          batch.stopped = true;
          batch.stopReason = 'The local server was stopped. Remaining orders were not sent; orders already submitted may remain active.';
          return true;
        };
        if (stoppedLocally()) break;
        // Expiry gates only the start of dispatch. Once the first order is sent,
        // the confirmed batch continues so the clock cannot split it; every later
        // order still gets the fresh funds and holdings checks below.
        if (i === 0 && Date.parse(review.expiresAt) <= this.now()) {
          batch.stopped = true;
          batch.stopReason = 'The review expired before the first order was sent. No orders were sent.';
          break;
        }
        // Account activity outside this app can change cash and sellable shares
        // between children. These are read-only checks before recording dispatch.
        try {
          if (row.side === 'buy') {
            const data = payload(await this.mcp.callTool('get_portfolio', { account_number: review.accountNumber }));
            if (data.buying_power?.display_currency !== 'USD') throw new AppError('USD buying power could not be verified.');
            const buyingPower = finite(data.buying_power?.buying_power, 'buying power', { negative: true });
            const cash = finite(data.buying_power?.unleveraged_buying_power, 'cash-only buying power', { negative: true });
            const available = review.useMargin ? buyingPower : Math.min(buyingPower, cash);
            if (cash < 0 || Number(row.dollar_amount) + review.cashReserve > available + 0.000001) throw new AppError(`Buying power changed before ${row.symbol}. The selected budget no longer covers this order and the reserved amount.`);
          } else {
            const positions = await this.positions(review.accountNumber);
            const available = review.basketId ? this.trackedTradingHoldings(review, positions, row.ref_id).find(p => p.symbol === row.symbol)?.availableQuantity : Number(positions.find(p => p.symbol === row.symbol)?.shares_available_for_sells);
            if (!Number.isFinite(available) || Number(row.quantity) > available) throw new AppError(`Sellable shares changed before ${row.symbol}. The reviewed quantity is no longer available.`);
          }
          this.assertReconciled(); // An earlier in-flight status refresh may have exposed new ambiguity during these awaits.
        } catch (error) {
          batch.stopped = true;
          batch.stopReason = `Verification stopped before ${row.symbol} was sent. This and the remaining orders were not sent; earlier orders may remain active.`;
          outcome.error = error.message || 'Fresh account data could not be verified.';
          if (error.details !== undefined) outcome.brokerDetails = error.details;
          break;
        }
        if (i === 0 && Date.parse(review.expiresAt) <= this.now()) {
          batch.stopped = true;
          batch.stopReason = 'The review expired during fresh account verification. No orders were sent.';
          break;
        }
        if (stoppedLocally()) break;
        outcome.state = 'submitting';
        await this.saveJournal();
        // A stop can arrive while the pre-dispatch journal is being flushed.
        // Restore not_sent here instead of recording a rejected broker order.
        if (stoppedLocally()) { outcome.state = 'not_sent'; break; }
        // The durable write is an await boundary: an approval can expire while
        // the disk is slow. Never start dispatch after the approval deadline.
        if (i === 0 && Date.parse(review.expiresAt) <= this.now()) {
          outcome.state = 'not_sent';
          batch.stopped = true;
          batch.stopReason = 'The review expired while saving the pre-dispatch journal. No orders were sent.';
          break;
        }
        try {
          const { estimatedAmount, market_data_disclosure, order_checks, ...args } = row;
          const result = payload(await this.mcp.callTool('place_equity_order', args));
          const order = result.order;
          if (!order || typeof order.id !== 'string' || typeof order.state !== 'string' || order.symbol !== row.symbol || order.side !== row.side) {
            const error = new Error('Robinhood did not return a verifiable order result. Check its Activity before submitting anything again.'); error.uncertain = true; throw error;
          }
          outcome.orderId = order.id; // Keep verified identity for a later read-only status check, even if fill fields are inconsistent.
          const issue = refreshedOrderIssue({ ...outcome, orderId: order.id }, order);
          if (issue) { const error = new Error(issue); error.uncertain = true; throw error; }
          outcome.orderId = order.id; outcome.state = order.state;
          outcome.filledQuantity = order.cumulative_quantity; outcome.averagePrice = order.average_price;
          this.applyBasketFill(batch, outcome, order);
          if (order.reject_reason) outcome.error = order.reject_reason;
          if (TERMINAL_FAILURES.has(order.state)) batch.stopped = true;
          else if (!ACCEPTED_STATES.has(order.state)) {
            outcome.brokerState = order.state; outcome.state = 'unknown';
            outcome.error = `Robinhood returned an unfamiliar order state (${order.state}). Check this order before trading again.`;
            batch.stopped = true; batch.needsReconciliation = true;
          }
        } catch (error) {
          outcome.state = error.code === 'LOCAL_SHUTDOWN' && error.uncertain === false ? 'not_sent' : error.uncertain === false ? 'rejected' : 'unknown';
          if (outcome.state === 'not_sent') batch.stopReason = 'The local server was stopped. Remaining orders were not sent; orders already submitted may remain active.';
          outcome.error = error.message || 'The order result is unknown. Check Robinhood before trying again.';
          if (error.details !== undefined) outcome.brokerDetails = error.details;
          batch.stopped = true; batch.needsReconciliation = outcome.state === 'unknown';
        }
        await this.saveJournal();
        if (batch.stopped) break;
      }
      review.state = 'submitted';
      batch.message = batch.needsReconciliation ? 'A result is uncertain. Check these orders in Robinhood; do not resubmit the basket.' : batch.stopReason || (batch.stopped ? 'The batch stopped after an order failed or was cancelled. Orders already submitted may remain active. Remaining orders were not sent.' : 'Orders submitted individually. Check each order state; submission does not mean filled.');
      await this.saveJournal();
      return publicBatch(batch);
    } catch (error) {
      if (!review.batchId) review.state = 'invalidated';
      else {
        review.state = 'submitted';
        const batch = this.batches.find(b => b.batchId === review.batchId);
        batch.stopped = true;
        for (const order of batch.orders) if (order.state === 'submitting') order.state = 'unknown';
        batch.needsReconciliation = !!batch.accountingIssue || batch.orders.some(o => o.state === 'unknown');
        batch.message = 'The batch stopped. Review its recorded results and Robinhood Activity before another submission.';
      }
      await this.saveJournal();
      throw error;
    } finally { this.busy = false; }
  }
  history() { return { batches: [...this.batches].reverse().map(publicBatch), latestBatchId: this.batches.at(-1)?.batchId ?? null }; }
  async refresh({ batchId, accountNumber }) {
    if (this.busy) throw new AppError('Wait for the active batch to finish submitting.', 409);
    const batch = this.batches.find(b => b.batchId === batchId);
    if (!batch) throw new AppError('Batch not found.', 404);
    const linkedAccounts = new Set([...this.reviews.values()].filter(review => review.batchId === batchId).map(review => review.accountNumber));
    const boundAccount = batch.accountNumber || (linkedAccounts.size === 1 ? [...linkedAccounts][0] : null);
    if (!boundAccount) throw new AppError('This older batch has no verified account binding. Check its order status in Robinhood; automatic refresh is unavailable.', 409);
    // Full account identity is private server state. Last four digits are display-only.
    const account = await this.selectAccount(accountNumber);
    if (account.account_number !== boundAccount) throw new AppError('Select the account used for this batch.', 409);
    batch.accountNumber = boundAccount;
    for (const row of batch.orders) {
      if (!row.orderId) continue;
      const data = payload(await this.mcp.callTool('get_equity_orders', { account_number: accountNumber, order_id: row.orderId }));
      if (!Array.isArray(data.orders)) throw new AppError('Robinhood did not return a valid order-status list. No order was retried.', 502);
      const order = data.orders?.find(o => o?.id === row.orderId);
      const issue = refreshedOrderIssue(row, order);
      if (issue) {
        row.state = 'unknown'; row.error = issue;
        batch.reconciledByUser = false;
        continue;
      }
      row.filledQuantity = order.cumulative_quantity; row.averagePrice = order.average_price;
      if (!ACCEPTED_STATES.has(order.state) && !TERMINAL_FAILURES.has(order.state)) {
        row.brokerState = order.state; row.state = 'unknown';
        row.error = `Robinhood returned an unfamiliar order state (${order.state}). Check this order before trading again.`;
        batch.reconciledByUser = false;
      } else {
        row.state = order.state;
        delete row.brokerState;
        if (order.reject_reason) row.error = order.reject_reason;
        else delete row.error;
      }
      this.applyBasketFill(batch, row, order);
    }
    batch.needsReconciliation = !!batch.accountingIssue || (!batch.reconciledByUser && batch.orders.some(o => UNCERTAIN.has(o.state)));
    if (batch.needsReconciliation) batch.message = 'A refreshed order result is uncertain. Check these orders in Robinhood before preparing another batch. No orders were retried.';
    batch.refreshedAt = new Date(this.now()).toISOString();
    await this.saveJournal(); return publicBatch(batch);
  }
  async acknowledge({ batchId, confirm }) {
    if (confirm !== true || this.busy) throw new AppError('Confirm that you checked the order outcomes in Robinhood.', 409);
    const batch = this.batches.find(b => b.batchId === batchId);
    if (!batch) throw new AppError('Batch not found.', 404);
    batch.reconciledByUser = true; batch.needsReconciliation = !!batch.accountingIssue;
    batch.message = batch.accountingIssue ? 'The broker check is acknowledged. Reconcile the assigned quantities in My baskets to resolve the basket accounting difference.' : 'You confirmed that you checked this batch in Robinhood. Unknown order results remain recorded; no orders were retried.';
    await this.saveJournal(); return publicBatch(batch);
  }
}
