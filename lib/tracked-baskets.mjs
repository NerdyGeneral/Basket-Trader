// Shared by the private server and the clearly labeled browser demo. No broker
// requests are made here. A basket is app-level attribution, never a tax lot.
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const SHARE_SCALE = 100_000_000n;
const MAX_QUANTITY = 10_000_000;
const MAX_AMOUNT = 1_000_000_000_000;
const DEFAULT_MAX_STATE_BYTES = 500_000;
// Kept free below the limit so fills and ownership edits always have room.
const STATE_HEADROOM = 100_000;
const RECENT_MS = 48 * 60 * 60_000;
const MIN_POINTS = 24;
const MIN_AUDIT = 20;
const MAX_POINTS = 400;
const MAX_FLOWS = 800;
const MAX_AUDIT = 120;
const SLOT_MS = 15 * 60_000;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const clone = value => structuredClone(value);
const stateBytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const safeKey = (value, max = 100) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) && !RESERVED.has(value);
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const numeric = value => typeof value === 'number' ? value : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;

export class BasketBookError extends Error {
  constructor(message, status = 400) { super(message); this.name = 'BasketBookError'; this.status = status; }
}
function fail(message, status = 400) { throw new BasketBookError(message, status); }
function accountKey(value) { if (!safeKey(value, 80)) fail('Choose a valid brokerage account.'); return value; }
function basketKey(value) { if (!safeKey(value)) fail('Choose a valid basket.'); return value; }
function symbolKey(value) { if (typeof value !== 'string' || !SYMBOL.test(value)) fail('Use an uppercase stock or ETF symbol.'); return value; }
function amount(value, label, allowNegative = false) {
  if (!finite(value) || Math.abs(value) > MAX_AMOUNT || (!allowNegative && value < 0)) fail(`The ${label} must be a valid finite amount.`);
  return value;
}
function ratio(value) {
  const text = String(value).toLowerCase();
  const [mantissa, exp = '0'] = text.split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const exponent = Number(exp) - fraction.length;
  if (!/^\d+$/.test(whole + fraction) || !Number.isInteger(exponent) || Math.abs(exponent) > 400) fail('The decimal value cannot be represented safely.');
  const numerator = BigInt(whole + fraction);
  return exponent >= 0 ? [numerator * 10n ** BigInt(exponent), 1n] : [numerator, 10n ** BigInt(-exponent)];
}
function units(value, label = 'share quantity') {
  const n = numeric(value);
  if (!Number.isFinite(n) || n < 0 || n > MAX_QUANTITY) fail(`The ${label} must be between 0 and ${MAX_QUANTITY.toLocaleString('en-US')} shares.`);
  const [numerator, denominator] = ratio(value);
  if ((numerator * SHARE_SCALE) % denominator !== 0n) fail(`The ${label} supports up to eight decimal places.`);
  return numerator * SHARE_SCALE / denominator;
}
function quantity(value) { return Number(value) / Number(SHARE_SCALE); }
function valueAt(q, price) { return price === null ? null : amount(q * price, 'holding value'); }
function addKnown(a, b) { return a === null || b === null ? null : amount(a + b, 'tracking amount', true); }
function totalKnown(values) { return values.some(value => value === null) ? null : amount(values.reduce((sum, value) => sum + value, 0), 'total', true); }
function cleanItems(input) {
  if (!Array.isArray(input) || input.length > 20) fail('A basket supports up to 20 stocks or ETFs.');
  const seen = new Set();
  return input.map(item => {
    if (!record(item)) fail('A basket allocation is invalid.');
    const symbol = symbolKey(item.symbol);
    if (seen.has(symbol)) fail(`${symbol} appears more than once in this basket.`);
    seen.add(symbol);
    if (!finite(item.weight) || item.weight < 0 || item.weight > 100) fail('Target percentages must be between 0 and 100.');
    return { symbol, weight: item.weight, ...(typeof item.name === 'string' ? { name: item.name.slice(0, 80) } : {}) };
  });
}
function cleanHoldings(input) {
  if (!Array.isArray(input) || input.length > 2000) fail('A complete, bounded holdings list is required.', 422);
  const result = new Map();
  for (const row of input) {
    if (!record(row)) fail('An account holding is invalid.', 422);
    const symbol = symbolKey(row.symbol);
    if (result.has(symbol)) fail(`The account returned duplicate ${symbol} holdings. Refresh before assigning shares.`, 422);
    const q = units(row.quantity), available = units(row.availableQuantity ?? row.quantity, 'available share quantity');
    if (available > q) fail(`${symbol} has more available shares than total shares. Refresh the account.`, 422);
    const price = finite(row.price) && row.price > 0 && row.price <= MAX_AMOUNT ? row.price : null;
    result.set(symbol, { symbol, quantity: quantity(q), availableQuantity: quantity(available), units: q, availableUnits: available, price });
  }
  return result;
}
function newRecord() {
  return { positions: {}, realizedGain: 0, netContributions: 0, flowsComplete: true, trackingStartedAt: null, history: [], flows: [] };
}
function selectedRecord(state, accountNumber, basketId, create = false) {
  if (!own(state.accounts, accountNumber)) {
    if (!create) return null;
    state.accounts[accountNumber] = { baskets: {} };
  }
  const buckets = state.accounts[accountNumber].baskets;
  if (!own(buckets, basketId) && create) buckets[basketId] = newRecord();
  return buckets[basketId] ?? null;
}
function assigned(state, accountNumber, symbol, except) {
  const buckets = state.accounts[accountNumber]?.baskets ?? {};
  return Object.entries(buckets).reduce((sum, [id, basket]) => id === except ? sum : sum + units(basket.positions[symbol]?.quantity ?? 0), 0n);
}
function assertPositionLimit(basket, positions) {
  if (new Set([...basket.items.map(item => item.symbol), ...Object.keys(positions)]).size > 20) fail('A basket supports up to 20 target or held securities. Remove an unused target first.', 422);
}
function appendFlow(tracking, flow) {
  tracking.flows.push(flow);
  if (flow.amount === null) tracking.flowsComplete = false;
  if (tracking.flows.length > MAX_FLOWS) {
    tracking.flows = tracking.flows.slice(-MAX_FLOWS);
    const earliest = Date.parse(tracking.flows[0].at);
    // A return can only start after all retained-period flows are available.
    tracking.history = tracking.history.filter(point => Date.parse(point.at) >= earliest);
  }
}
/** Readings older than 48 hours keep the last one of each UTC day. The baseline
 * stays. Flows carry their own timing, so return estimates are unaffected. */
function compactHistory(history) {
  if (history.length < 3) return history;
  const cutoff = Date.parse(history.at(-1).at) - RECENT_MS, kept = [];
  for (const [index, point] of history.entries()) {
    const previous = kept.at(-1);
    if (index > 1 && kept.length > 1 && Date.parse(point.at) < cutoff && previous.at.slice(0, 10) === point.at.slice(0, 10)) kept[kept.length - 1] = point;
    else kept.push(point);
  }
  return kept;
}
/** Drop every other older reading; the baseline and the newest dozen stay. */
function thinHistory(history) {
  const tail = history.length - MIN_POINTS / 2;
  return history.filter((_, index) => index === 0 || index >= tail || index % 2 === 0);
}
/** Make room by coarsening old chart readings, then the oldest audit entries.
 * Ownership, basis, flows and fills are never touched. Returns the final size. */
function fitState(state, target) {
  let bytes = stateBytes(state);
  while (bytes > target) {
    const histories = Object.values(state.accounts).flatMap(account => Object.values(account.baskets)).filter(tracking => tracking.history.length > MIN_POINTS);
    if (histories.length) {
      const longest = Math.max(...histories.map(tracking => tracking.history.length));
      for (const tracking of histories) if (tracking.history.length * 4 >= longest * 3) tracking.history = thinHistory(tracking.history);
    } else if (state.audit.length > MIN_AUDIT) state.audit = state.audit.slice(-MIN_AUDIT);
    else break;
    bytes = stateBytes(state);
  }
  return bytes;
}
function emptyState() { return { version: 1, revision: 0, baskets: [], accounts: {}, fills: {}, audit: [] }; }

function validateState(input, maxStateBytes = DEFAULT_MAX_STATE_BYTES) {
  if (input === undefined || input === null) return emptyState();
  try {
    const state = clone(input);
    if (!record(state) || state.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 ||
        !Array.isArray(state.baskets) || state.baskets.length > 100 || !record(state.accounts) || Object.keys(state.accounts).length > 10 ||
        !record(state.fills) || Object.keys(state.fills).length > 2000 || !Array.isArray(state.audit) || state.audit.length > MAX_AUDIT) throw new Error('shape');
    const ids = new Set();
    for (const basket of state.baskets) {
      if (!record(basket) || !safeKey(basket.id) || ids.has(basket.id) || typeof basket.name !== 'string' || !basket.name.trim() || basket.name.length > 60 ||
          (basket.accountNumber !== null && !safeKey(basket.accountNumber, 80)) || !iso(basket.createdAt) || !iso(basket.updatedAt) ||
          (basket.archivedAt !== null && !iso(basket.archivedAt))) throw new Error('basket');
      cleanItems(basket.items); ids.add(basket.id);
    }
    if (state.baskets.filter(basket => !basket.archivedAt).length > 30) throw new Error('active');
    for (const [accountNumber, account] of Object.entries(state.accounts)) {
      if (!safeKey(accountNumber, 80) || !record(account) || !record(account.baskets) || Object.keys(account.baskets).length > 100) throw new Error('account');
      for (const [id, tracking] of Object.entries(account.baskets)) {
        const basket = state.baskets.find(row => row.id === id);
        if (!basket || basket.accountNumber !== accountNumber || !record(tracking) || !record(tracking.positions) || Object.keys(tracking.positions).length > 20 ||
            typeof tracking.flowsComplete !== 'boolean' || (tracking.trackingStartedAt !== null && !iso(tracking.trackingStartedAt)) ||
            !Array.isArray(tracking.history) || tracking.history.length > MAX_POINTS || !Array.isArray(tracking.flows) || tracking.flows.length > MAX_FLOWS) throw new Error('tracking');
        for (const key of ['realizedGain', 'netContributions']) if (tracking[key] !== null) amount(tracking[key], key, true);
        for (const [symbol, position] of Object.entries(tracking.positions)) {
          symbolKey(symbol); if (!record(position) || units(position.quantity) <= 0n) throw new Error('position');
          if (position.basis !== null) amount(position.basis, 'tracking basis');
        }
        assertPositionLimit(basket, tracking.positions);
        let previous = -Infinity;
        for (const point of tracking.history) {
          if (!record(point) || !iso(point.at) || Date.parse(point.at) <= previous) throw new Error('history');
          amount(point.value, 'observed value');
          for (const key of ['realizedGain', 'netContributions']) if (point[key] !== null) amount(point[key], key, true);
          previous = Date.parse(point.at);
        }
        const flowIds = new Set();
        for (const flow of tracking.flows) {
          if (!record(flow) || !safeKey(flow.id, 180) || flowIds.has(flow.id) || !iso(flow.at) || !['assignment_in', 'assignment_out', 'buy', 'sell', 'reconcile'].includes(flow.type)) throw new Error('flow');
          if (flow.amount !== null) amount(flow.amount, 'basket flow', true);
          else if (tracking.flowsComplete) throw new Error('unknown flow');
          flowIds.add(flow.id);
        }
      }
    }
    for (const [ref, fill] of Object.entries(state.fills)) {
      if (!safeKey(ref, 100) || !record(fill) || !safeKey(fill.accountNumber, 80) || !ids.has(fill.basketId) || !['buy', 'sell'].includes(fill.side) || !iso(fill.at)) throw new Error('fill');
      if (state.baskets.find(row => row.id === fill.basketId).accountNumber !== fill.accountNumber) throw new Error('fill account');
      symbolKey(fill.symbol); units(fill.quantity); amount(fill.value, 'fill value');
    }
    for (const audit of state.audit) if (!record(audit) || !safeKey(audit.id, 180) || !iso(audit.at) || typeof audit.type !== 'string') throw new Error('audit');
    if (stateBytes(state) > maxStateBytes) throw new Error('size');
    return state;
  } catch { fail('The saved basket records are invalid. Preserve your backup and reconcile the records before continuing.', 503); }
}

export class BasketBook {
  constructor({ state, now = Date.now, id = () => globalThis.crypto.randomUUID(), maxStateBytes = DEFAULT_MAX_STATE_BYTES } = {}) {
    if (typeof now !== 'function' || typeof id !== 'function') throw new TypeError('Clock and ID generators must be functions.');
    if (!Number.isSafeInteger(maxStateBytes) || maxStateBytes < DEFAULT_MAX_STATE_BYTES || maxStateBytes > 50_000_000) throw new TypeError('The basket record limit must be between 500,000 and 50,000,000 bytes.');
    this.maxStateBytes = maxStateBytes; this.softLimit = maxStateBytes - STATE_HEADROOM;
    this.state = validateState(state, maxStateBytes); this.now = now; this.id = id;
  }
  exportState() { return clone(this.state); }
  /** Recorded cumulative fills, oldest first. */
  fillRecords() {
    return Object.entries(this.state.fills).map(([refId, fill]) => ({ refId, ...clone(fill) })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  /** Drop the fill records of orders whose accounting the caller has closed.
   * Positions, basis, flows and results already include these fills and are
   * not touched. Without its record a repeated report would count twice, so
   * the caller must itself ignore or reject every later report for these
   * orders. Like observations, this does not invalidate ownership edits. */
  releaseFills(refIds) {
    if (!Array.isArray(refIds) || refIds.length > 2000 || refIds.some(refId => !safeKey(refId, 100))) fail('The closed order list is invalid.');
    const next = clone(this.state);
    let released = 0;
    for (const refId of refIds) if (Object.hasOwn(next.fills, refId)) { delete next.fills[refId]; released += 1; }
    if (released) {
      this.audit(next, 'fills_closed', { count: released, notice: 'Fully filled orders were closed at their final fill. Holdings and results are unchanged.' });
      fitState(next, this.softLimit);
      this.state = next;
    }
    return { released };
  }
  list() { return clone({ revision: this.state.revision, baskets: this.state.baskets }); }
  /** Conservative space check before creating orders; not an execution promise.
   * Include existing open orders whose first fill has not yet been recorded.
   * Fill reconciliation remains necessary if an eventual report exceeds bounds.
   * Older chart readings are coarsened first when that makes the room.
   */
  assertFillCapacity(count = 1) {
    if (!Number.isSafeInteger(count) || count < 0 || count > 2000) fail('The expected order count is invalid.');
    const full = () => fail('The basket records are near their storage limit. Export the records and resolve storage capacity before preparing more tracked orders.', 422);
    if (Object.keys(this.state.fills).length + count > 2000) full();
    const needed = 8_000 + count * 3_000;
    if (stateBytes(this.state) + needed > this.maxStateBytes) {
      const next = clone(this.state);
      if (fitState(next, this.maxStateBytes - needed) + needed > this.maxStateBytes) full();
      this.state = next; // Like observations, this does not invalidate ownership edits.
    }
    return { available: true };
  }
  timestamp() {
    const now = this.now();
    if (!finite(now) || now < 0) fail('The current time is unavailable.', 503);
    return new Date(now).toISOString();
  }
  requireRevision(expectedRevision) {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== this.state.revision) fail('These basket records changed. Refresh them before saving your changes.', 409);
  }
  find(state, basketId, allowArchived = false) {
    basketKey(basketId);
    const basket = state.baskets.find(row => row.id === basketId);
    if (!basket) fail('Basket not found.', 404);
    if (!allowArchived && basket.archivedAt) fail('Restore this archived basket before changing its holdings.', 409);
    return basket;
  }
  bind(state, basket, accountNumber) {
    accountKey(accountNumber);
    if (basket.accountNumber !== null && basket.accountNumber !== accountNumber) fail('This basket belongs to a different brokerage account.', 409);
    if (!own(state.accounts, accountNumber) && Object.keys(state.accounts).length >= 10) fail('This basket book supports up to ten brokerage accounts.', 422);
    basket.accountNumber = accountNumber;
    return selectedRecord(state, accountNumber, basket.id, true);
  }
  audit(state, type, details = {}) {
    state.audit.push({ id: basketKey(this.id()), at: this.timestamp(), type, ...clone(details) });
    state.audit = state.audit.slice(-MAX_AUDIT);
  }
  commit(next, changed = true) {
    if (!changed) return;
    if (this.state.revision >= Number.MAX_SAFE_INTEGER) fail('The basket revision limit was reached.', 503);
    next.revision = this.state.revision + 1;
    if (fitState(next, this.softLimit) > this.maxStateBytes) fail('The basket records reached their storage limit. Export a backup and resolve storage capacity before continuing.', 422);
    this.state = next;
  }
  save({ basket: input, expectedRevision } = {}) {
    this.requireRevision(expectedRevision);
    if (!record(input) || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 60) fail('Give the basket a name of up to 60 characters.');
    const items = cleanItems(input.items), next = clone(this.state), at = this.timestamp();
    const id = input.id === undefined ? basketKey(this.id()) : basketKey(input.id);
    const old = next.baskets.find(row => row.id === id);
    const accountNumber = input.accountNumber === undefined ? old?.accountNumber ?? null : input.accountNumber;
    if (accountNumber !== null) accountKey(accountNumber);
    if (old) {
      if (old.archivedAt) fail('Restore this basket before editing it.', 409);
      if (old.accountNumber !== accountNumber) {
        const tracking = old.accountNumber === null ? null : selectedRecord(next, old.accountNumber, id);
        if ((tracking && (Object.keys(tracking.positions).length || tracking.flows.length || tracking.history.some(point => point.value !== 0))) || Object.values(next.fills).some(fill => fill.basketId === id)) fail('A basket with tracked holdings or trades must stay with its original account. Create a new basket for another account.', 409);
        if (tracking) delete next.accounts[old.accountNumber].baskets[id];
      }
      const positions = accountNumber === null ? {} : selectedRecord(next, accountNumber, id)?.positions ?? {};
      assertPositionLimit({ items }, positions);
      Object.assign(old, { name: input.name.trim(), items, accountNumber, updatedAt: at });
    } else {
      if (next.baskets.filter(row => !row.archivedAt).length >= 30 || next.baskets.length >= 100) fail('Archive an unused basket before creating another.', 422);
      next.baskets.push({ id, name: input.name.trim(), items, accountNumber, createdAt: at, updatedAt: at, archivedAt: null });
    }
    this.audit(next, 'save', { basketId: id }); this.commit(next); return this.list();
  }
  archive({ basketId, expectedRevision } = {}) {
    this.requireRevision(expectedRevision);
    const next = clone(this.state), basket = this.find(next, basketId, true);
    if (basket.archivedAt) return this.list();
    const tracking = basket.accountNumber === null ? null : selectedRecord(next, basket.accountNumber, basketId);
    if (tracking && Object.keys(tracking.positions).length) fail('Move this basket’s assigned shares to Unassigned before archiving it. Archiving never sells shares.', 409);
    basket.archivedAt = this.timestamp(); basket.updatedAt = basket.archivedAt;
    this.audit(next, 'archive', { basketId }); this.commit(next); return this.list();
  }
  restore({ basketId, expectedRevision } = {}) {
    this.requireRevision(expectedRevision);
    const next = clone(this.state), basket = this.find(next, basketId, true);
    if (!basket.archivedAt) return this.list();
    if (next.baskets.filter(row => !row.archivedAt).length >= 30) fail('Archive another basket before restoring this one.', 422);
    basket.archivedAt = null; basket.updatedAt = this.timestamp();
    this.audit(next, 'restore', { basketId }); this.commit(next); return this.list();
  }
  importTemplates({ baskets, expectedRevision } = {}) {
    this.requireRevision(expectedRevision);
    if (!Array.isArray(baskets) || baskets.length < 1 || baskets.length > 30) fail('Import between 1 and 30 saved baskets.');
    const next = new BasketBook({ state: this.state, now: this.now, id: this.id, maxStateBytes: this.maxStateBytes });
    const seen = new Set();
    for (const input of baskets) {
      if (!record(input)) fail('The import contains an invalid basket.');
      const incoming = { id: input.id ?? basketKey(this.id()), name: input.name, items: cleanItems(input.items), accountNumber: null };
      basketKey(incoming.id);
      if (seen.has(incoming.id)) fail('The import repeats a basket identifier.');
      seen.add(incoming.id);
      const existing = next.state.baskets.find(row => row.id === incoming.id);
      if (existing) {
        if (existing.name === incoming.name?.trim() && JSON.stringify(existing.items) === JSON.stringify(incoming.items)) continue;
        fail('An imported basket has the same identifier as a different saved basket. Rename its identifier before importing.', 409);
      }
      next.save({ basket: incoming, expectedRevision: next.state.revision });
    }
    if (next.state.revision !== this.state.revision) {
      const imported = next.exportState(); this.audit(imported, 'import', { basketIds: [...seen] }); this.commit(imported);
    }
    return this.list();
  }
  assign({ accountNumber, basketId, symbol, quantity: desired, expectedRevision } = {}, holdings) {
    this.requireRevision(expectedRevision); accountKey(accountNumber); symbolKey(symbol);
    const current = cleanHoldings(holdings), target = units(desired), next = clone(this.state), basket = this.find(next, basketId);
    const tracking = this.bind(next, basket, accountNumber), position = tracking.positions[symbol];
    const before = units(position?.quantity ?? 0), actual = current.get(symbol);
    if (target + assigned(next, accountNumber, symbol, basketId) > (actual?.units ?? 0n)) fail(`${symbol}: the assignments exceed the shares currently held. Reconcile the account first.`, 409);
    if (target === before) return this.snapshot(accountNumber, holdings);
    const delta = target - before, deltaQuantity = quantity(delta < 0n ? -delta : delta), mark = valueAt(deltaQuantity, actual?.price ?? null), at = this.timestamp();
    let basis;
    if (delta > 0n) basis = addKnown(position?.basis ?? (before === 0n ? 0 : null), mark);
    else basis = position.basis === null ? null : amount(position.basis * Number(target) / Number(before), 'remaining tracking basis');
    if (target === 0n) delete tracking.positions[symbol];
    else tracking.positions[symbol] = { quantity: quantity(target), basis };
    assertPositionLimit(basket, tracking.positions);
    const flowAmount = mark === null ? null : (delta > 0n ? mark : -mark);
    tracking.netContributions = addKnown(tracking.netContributions, flowAmount);
    tracking.trackingStartedAt ??= at;
    appendFlow(tracking, { id: basketKey(this.id()), at, amount: flowAmount, type: delta > 0n ? 'assignment_in' : 'assignment_out' });
    basket.updatedAt = at;
    this.audit(next, 'assignment', { accountNumber, basketId, symbol, before: quantity(before), after: quantity(target), value: flowAmount });
    this.commit(next); return this.snapshot(accountNumber, holdings);
  }
  reconcile({ accountNumber, allocations, expectedRevision } = {}, holdings) {
    this.requireRevision(expectedRevision); accountKey(accountNumber);
    if (!record(allocations)) fail('Review a complete map of basket share assignments.');
    const current = cleanHoldings(holdings), next = clone(this.state), proposed = new Map(), totals = new Map(), at = this.timestamp();
    for (const [id, values] of Object.entries(allocations)) {
      const basket = this.find(next, id);
      if (!record(values)) fail('Each basket needs a map of symbols and share quantities.');
      this.bind(next, basket, accountNumber);
      const positions = {};
      for (const [symbol, value] of Object.entries(values)) {
        symbolKey(symbol); const q = units(value); if (q === 0n) continue;
        positions[symbol] = { quantity: quantity(q), basis: valueAt(quantity(q), current.get(symbol)?.price ?? null) };
        totals.set(symbol, (totals.get(symbol) ?? 0n) + q);
      }
      assertPositionLimit(basket, positions); proposed.set(id, positions);
    }
    for (const [symbol, total] of totals) if (total > (current.get(symbol)?.units ?? 0n)) fail(`${symbol}: the reviewed assignments exceed the current Robinhood position.`, 409);
    const previous = {};
    for (const basket of next.baskets.filter(row => row.accountNumber === accountNumber && !row.archivedAt)) {
      const prior = selectedRecord(next, accountNumber, basket.id, true);
      previous[basket.id] = { positions: clone(prior.positions), realizedGain: prior.realizedGain, netContributions: prior.netContributions, trackingStartedAt: prior.trackingStartedAt };
      const positions = proposed.get(basket.id) ?? {};
      const tracking = newRecord(), baseline = totalKnown(Object.values(positions).map(position => position.basis));
      tracking.positions = positions; tracking.netContributions = baseline; tracking.flowsComplete = baseline !== null;
      tracking.trackingStartedAt = at;
      appendFlow(tracking, { id: basketKey(this.id()), at, amount: baseline, type: 'reconcile' });
      next.accounts[accountNumber].baskets[basket.id] = tracking;
      basket.updatedAt = at;
    }
    this.audit(next, 'reconcile', { accountNumber, previous, allocations: clone(allocations), notice: 'Tracking restarts at the current price. No broker orders or tax lots were changed.' });
    this.commit(next); return this.snapshot(accountNumber, holdings);
  }
  applyFill({ accountNumber, basketId, refId, symbol, side, quantity: cumulative, averagePrice, at } = {}) {
    accountKey(accountNumber); basketKey(basketId); basketKey(refId); symbolKey(symbol);
    if (!['buy', 'sell'].includes(side)) fail('The filled order side is invalid.', 422);
    const q = units(cumulative, 'cumulative filled quantity'), price = numeric(averagePrice);
    if (q > 0n && (!Number.isFinite(price) || price <= 0 || price > MAX_AMOUNT)) fail('A filled order needs its broker-reported average price.', 422);
    const timestamp = at ?? this.timestamp();
    if (!iso(timestamp) || Date.parse(timestamp) > this.now() + 60_000) fail('The fill timestamp is invalid.', 422);
    const previous = this.state.fills[refId];
    if (previous && (previous.accountNumber !== accountNumber || previous.basketId !== basketId || previous.symbol !== symbol || previous.side !== side)) fail('A previously recorded order changed identity. Reconcile it before continuing.', 409);
    const priorQ = units(previous?.quantity ?? 0), value = q === 0n ? 0 : amount(quantity(q) * price, 'cumulative filled value');
    if (q < priorQ) fail('The broker-reported filled quantity decreased. Reconcile this order.', 409);
    if (q === priorQ) {
      if (Math.abs(value - (previous?.value ?? 0)) > 0.000001) fail('The price of a recorded fill changed. Reconcile this order before changing its basket records.', 409);
      return { changed: false, revision: this.state.revision, deltaQuantity: 0, deltaValue: 0 };
    }
    if (previous && Date.parse(timestamp) < Date.parse(previous.at)) fail('A newer fill cannot precede an already recorded fill.', 409);
    const delta = q - priorQ, deltaValue = value - (previous?.value ?? 0);
    if (!Number.isFinite(deltaValue) || deltaValue <= 0) fail('The cumulative fill values are inconsistent. Reconcile this order.', 409);
    const next = clone(this.state), basket = this.find(next, basketId), tracking = this.bind(next, basket, accountNumber);
    if (!previous && Object.keys(next.fills).length >= 2000) fail('The tracked order record limit was reached. Preserve the records before continuing.', 422);
    const position = tracking.positions[symbol], held = units(position?.quantity ?? 0);
    if (side === 'sell' && delta > held) fail('This sale exceeds the shares assigned to its basket. Reconcile the fill before continuing.', 409);
    if (side === 'buy') {
      const nextQuantity = quantity(held + delta); units(nextQuantity);
      tracking.positions[symbol] = { quantity: nextQuantity, basis: addKnown(position?.basis ?? (held === 0n ? 0 : null), deltaValue) };
    }
    else {
      const removedBasis = position.basis === null ? null : position.basis * Number(delta) / Number(held);
      tracking.realizedGain = addKnown(tracking.realizedGain, removedBasis === null ? null : deltaValue - removedBasis);
      if (held === delta) delete tracking.positions[symbol];
      else tracking.positions[symbol] = { quantity: quantity(held - delta), basis: position.basis === null ? null : amount(position.basis - removedBasis, 'remaining basis') };
    }
    assertPositionLimit(basket, tracking.positions);
    const flowAmount = side === 'buy' ? deltaValue : -deltaValue;
    tracking.netContributions = addKnown(tracking.netContributions, flowAmount); tracking.trackingStartedAt ??= timestamp;
    appendFlow(tracking, { id: `fill:${refId}:${q}`, at: timestamp, amount: flowAmount, type: side });
    next.fills[refId] = { accountNumber, basketId, symbol, side, quantity: quantity(q), value, at: timestamp };
    basket.updatedAt = this.timestamp();
    this.audit(next, 'fill', { accountNumber, basketId, refId, symbol, side, quantity: quantity(delta), value: deltaValue });
    this.commit(next); return { changed: true, revision: this.state.revision, deltaQuantity: quantity(delta), deltaValue };
  }
  snapshot(accountNumber, holdings) {
    accountKey(accountNumber); const current = cleanHoldings(holdings), at = this.timestamp();
    const relevant = this.state.baskets.filter(basket => basket.accountNumber === accountNumber), issues = [], issueSymbols = new Set();
    const symbols = new Set([...current.keys(), ...Object.values(this.state.accounts[accountNumber]?.baskets ?? {}).flatMap(tracking => Object.keys(tracking.positions))]);
    for (const symbol of symbols) {
      const allocated = assigned(this.state, accountNumber, symbol), actual = current.get(symbol)?.units ?? 0n;
      if (allocated > actual) { issueSymbols.add(symbol); issues.push({ symbol, allocated: quantity(allocated), actual: quantity(actual), message: `${symbol}: ${quantity(allocated)} shares are assigned, but Robinhood reports ${quantity(actual)}. Review the assignments before trading this basket.` }); }
    }
    const baskets = relevant.map(basket => {
      const tracking = selectedRecord(this.state, accountNumber, basket.id) ?? newRecord();
      const rows = [...new Set([...basket.items.map(item => item.symbol), ...Object.keys(tracking.positions)])].map(symbol => {
        const position = tracking.positions[symbol], q = units(position?.quantity ?? 0), broker = current.get(symbol);
        const others = assigned(this.state, accountNumber, symbol, basket.id), remaining = (broker?.availableUnits ?? 0n) - others;
        const available = issueSymbols.has(symbol) || remaining <= 0n ? 0n : q < remaining ? q : remaining;
        const price = broker?.price ?? null, marketValue = q === 0n ? 0 : issueSymbols.has(symbol) ? null : valueAt(quantity(q), price);
        const basis = position?.basis ?? (q === 0n ? 0 : null);
        return { symbol, quantity: quantity(q), availableQuantity: quantity(available), price, marketValue, trackingBasis: basis,
          unrealizedGain: marketValue === null || basis === null ? null : marketValue - basis,
          targetWeight: basket.items.find(item => item.symbol === symbol)?.weight ?? 0, currentWeight: null, drift: null };
      });
      const marketValue = totalKnown(rows.map(row => row.marketValue));
      for (const row of rows) if (marketValue !== null && marketValue > 0 && row.marketValue !== null) { row.currentWeight = row.marketValue / marketValue * 100; row.drift = row.currentWeight - row.targetWeight; }
      return { ...clone(basket), holdings: rows, marketValue, unrealizedGain: totalKnown(rows.map(row => row.unrealizedGain)),
        realizedGain: tracking.realizedGain, netContributions: tracking.netContributions, history: clone(tracking.history), flows: clone(tracking.flows),
        flowsComplete: tracking.flowsComplete, trackingStartedAt: tracking.trackingStartedAt,
        trackingNotice: 'Basket results cover assigned holdings from the tracking baseline. Assignments use their price when assigned; this is not broker tax basis. Cash, dividends and fees outside these records are excluded.' };
    });
    const unassigned = [], exposure = [];
    for (const [symbol, row] of current) {
      const allocated = assigned(this.state, accountNumber, symbol), free = row.units > allocated ? row.units - allocated : 0n;
      const sellable = row.availableUnits > allocated ? row.availableUnits - allocated : 0n;
      if (free > 0n) unassigned.push({ symbol, quantity: quantity(free), availableQuantity: quantity(sellable < free ? sellable : free), price: row.price, marketValue: valueAt(quantity(free), row.price) });
      if (row.units > 0n) exposure.push({ symbol, quantity: row.quantity, marketValue: valueAt(row.quantity, row.price), baskets: relevant.flatMap(basket => {
        const q = selectedRecord(this.state, accountNumber, basket.id)?.positions[symbol]?.quantity ?? 0;
        return q > 0 ? [{ id: basket.id, name: basket.name, quantity: q }] : [];
      }) });
    }
    return { revision: this.state.revision, baskets, unassigned, exposure, issues, asOf: at };
  }
  observe(accountNumber, holdings) {
    const snapshot = this.snapshot(accountNumber, holdings), next = clone(this.state), at = snapshot.asOf;
    let changed = false;
    for (const basket of snapshot.baskets) {
      if (basket.archivedAt || basket.marketValue === null) continue;
      const tracking = selectedRecord(next, accountNumber, basket.id, true), last = tracking.history.at(-1);
      const point = { at, value: basket.marketValue, netContributions: tracking.netContributions, realizedGain: tracking.realizedGain };
      if (last && Date.parse(last.at) > Date.parse(at)) fail('The observation time precedes saved basket history.', 409);
      if (last && last.at === at && JSON.stringify(last) === JSON.stringify(point)) continue;
      // Keep the first baseline. Later points share a 15-minute bucket unless a
      // basket flow has occurred since the previous observation.
      const sameSlot = last && Math.floor(Date.parse(last.at) / SLOT_MS) === Math.floor(Date.parse(at) / SLOT_MS);
      if (last && (last.at === at || (sameSlot && tracking.history.length > 1 && last.netContributions === tracking.netContributions))) tracking.history[tracking.history.length - 1] = point;
      else tracking.history.push(point);
      tracking.history = compactHistory(tracking.history).slice(-MAX_POINTS);
      tracking.trackingStartedAt ??= at; changed = true;
    }
    if (changed) {
      // A chart reading must never block the view, a release or a trade. Older
      // readings are coarsened to fit; if nothing more can be freed, skip this one.
      if (fitState(next, this.softLimit) > this.maxStateBytes) return { changed: false, revision: this.state.revision };
      this.state = next; // Observation updates do not invalidate ownership edits.
    }
    return { changed, revision: this.state.revision };
  }
}

function apportion(cents, weights) {
  const fractions = weights.map(ratio), denominator = fractions.reduce((largest, [, d]) => d > largest ? d : largest, 1n);
  const integers = fractions.map(([n, d]) => n * denominator / d), total = integers.reduce((sum, value) => sum + value, 0n);
  if (total === 0n) return weights.map(() => 0);
  const rows = integers.map((weight, index) => { const numerator = BigInt(cents) * weight; return { index, whole: Number(numerator / total), remainder: numerator % total }; });
  const left = cents - rows.reduce((sum, row) => sum + row.whole, 0);
  const ranked = [...rows].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (let n = 0; n < left; n++) ranked[n % ranked.length].whole++;
  return rows.map(row => row.whole);
}

/** A deterministic, buy-only plan. Pending orders must be checked by the caller. */
export function planBasketFunding({ items, holdings = [], budget, mode = 'weights', cashReserve = 0, buyingPower, pendingBuys = {} } = {}) {
  const result = { orders: [], errors: [], warnings: [], budget: 0, total: 0, residual: 0, unspent: 0, mode };
  let selected, positions, pending;
  try {
    selected = cleanItems(items);
    if (!selected.length) fail('Add at least one stock or ETF to the basket.');
    const total = selected.reduce((sum, item) => sum + item.weight, 0);
    if (Math.abs(total - 100) > 0.0001) fail('Target allocations must total 100% before preparing purchases.');
    if (!['weights', 'underweight'].includes(mode)) fail('Choose target percentages or bring holdings toward target.');
    if (!finite(budget) || budget <= 0 || budget > 100_000_000) fail('Enter a purchase budget greater than $0 and at most $100,000,000.');
    if (!finite(cashReserve) || cashReserve < 0 || cashReserve > 100_000_000) fail('Enter a valid cash reserve.');
    if (buyingPower !== undefined && (!finite(buyingPower) || buyingPower < 0 || budget + cashReserve > buyingPower + 0.0000001)) fail('The budget and cash reserve exceed available buying power.');
    positions = cleanHoldings(holdings);
    if (!record(pendingBuys) || Object.keys(pendingBuys).length > 2000) fail('The open buy orders for this basket are invalid.');
    pending = new Map(Object.entries(pendingBuys).map(([symbol, value]) => [symbolKey(symbol), amount(value, 'open buy order amount')]).filter(([, value]) => value > 0));
  } catch (error) { result.errors.push(error.message); return result; }
  const [numerator, denominator] = ratio(budget), cents = Number(numerator * 100n / denominator);
  result.budget = cents / 100;
  if (cents <= 0) { result.errors.push('The purchase budget must contain at least one whole cent.'); return result; }
  if (result.budget !== budget) result.warnings.push('The budget was rounded down to whole cents.');
  let weights = selected.map(item => item.weight);
  if (mode === 'underweight') {
    const selectedSymbols = new Set(selected.map(item => item.symbol));
    const rows = [...positions.values()].filter(row => row.quantity > 0);
    if (rows.some(row => row.price === null)) { result.errors.push('Every held security needs a current positive price before planning toward target.'); return result; }
    if (rows.some(row => !selectedSymbols.has(row.symbol))) result.warnings.push('Holdings without a target remain in the basket. This purchase plan does not sell them.');
    // Open buy orders have not reached the holdings yet. Count their unfilled
    // dollars as held so repeating this plan cannot fund the same gap twice.
    const pendingTotal = [...pending.values()].reduce((sum, value) => sum + value, 0);
    const currentValue = rows.reduce((sum, row) => sum + row.quantity * row.price, 0) + pendingTotal, futureValue = currentValue + result.budget;
    weights = selected.map(item => Math.max(0, futureValue * item.weight / 100 - ((positions.get(item.symbol)?.quantity ?? 0) * (positions.get(item.symbol)?.price ?? 0)) - (pending.get(item.symbol) ?? 0)));
    if (!weights.some(weight => weight > 0)) { result.errors.push('No underweight holding can use this budget. Check the target mix.'); return result; }
    if (pendingTotal > 0) result.warnings.push(`Open buy orders worth $${pendingTotal.toFixed(2)} are counted as if already held.`);
    result.warnings.push('New money moves the basket toward its targets. Prices, minimum orders and overweight holdings can prevent an exact match.');
  }
  const allocated = apportion(cents, weights);
  let spent = 0;
  for (const [index, item] of selected.entries()) {
    const slice = allocated[index];
    if (!slice) continue;
    if (slice < 100) { result.warnings.push(`${item.symbol}: $${(slice / 100).toFixed(2)} is below the $1 minimum and stays unspent.`); continue; }
    spent += slice;
    result.orders.push({ symbol: item.symbol, side: 'buy', dollarAmount: slice / 100, estimatedAmount: slice / 100, weight: item.weight });
  }
  result.total = spent / 100; result.residual = result.unspent = (cents - spent) / 100;
  if (!result.orders.length) result.errors.push('No purchases meet the $1 minimum. Increase the budget or adjust the targets.');
  return result;
}
