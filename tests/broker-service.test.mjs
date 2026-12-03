import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BrokerService } from '../local/broker-service.mjs';

function harness(options = {}) {
  const calls = [], events = [], journals = [], savedStates = [];
  let clock = 1_800_000_000_000;
  const state = {
    connected: true,
    accounts: [{
      account_number: 'ACCOUNT-1234',
      nickname: 'Basket account',
      brokerage_account_type: 'individual',
      agentic_allowed: true,
      state: 'active',
      deactivated: false,
      permanently_deactivated: false,
      is_default: true,
      type: 'margin',
    }],
    buyingPower: '1000.00',
    cashBuyingPower: '500.00',
    positions: [],
    quotePrice: '100.00',
    placeIndex: 0,
    persistIndex: 0,
    ...options.state,
  };
  const quote = symbol => ({
    symbol, has_traded: true, state: 'active',
    ask_price: state.quotePrice, bid_price: state.quotePrice,
    last_trade_price: state.quotePrice,
    last_non_reg_trade_price: null,
    venue_last_trade_time: new Date(clock).toISOString(),
    venue_last_non_reg_trade_time: null,
  });
  const defaultTool = async (name, args) => {
    switch (name) {
      case 'get_accounts': return { data: { accounts: structuredClone(state.accounts) } };
      case 'get_portfolio': return { data: { buying_power: { buying_power: state.buyingPower, unleveraged_buying_power: state.cashBuyingPower, display_currency: 'USD' } } };
      case 'get_equity_positions': return { data: { positions: structuredClone(state.positions), next: '' } };
      case 'get_equity_quotes': return { data: { results: args.symbols.map(symbol => ({ symbol, quote: quote(symbol) })) } };
      case 'get_equity_tradability': return { data: { results: args.symbols.map(symbol => ({
        symbol, tradeable: true, state: 'active', fractional_tradability: 'tradable',
        account_type_tradabilities: [{ account_type: 'individual', account_type_tradability: 'tradable' }],
      })) } };
      case 'review_equity_order': return { data: {
        ...structuredClone(args), quote_data: quote(args.symbol),
        market_data_disclosure: 'Bid $100.00 × 10 X · Ask $100.00 × 10 Y · Last $100.00 × 1. Updated 9:32 AM ET.',
        order_checks: {},
      } };
      case 'place_equity_order': {
        state.placeIndex++;
        return { data: { order: {
          id: randomUUID(), symbol: args.symbol, side: args.side, state: 'queued',
          cumulative_quantity: '0.000000', average_price: null,
        } } };
      }
      default: throw new Error(`Unexpected mock tool: ${name}`);
    }
  };
  const mcp = {
    connected: () => state.connected,
    async callTool(name, args) {
      calls.push({ name, args: structuredClone(args) });
      events.push({ type: 'tool', name, args: structuredClone(args) });
      if (options.tool) return options.tool(name, args, { state, defaultTool, quote, calls, journals });
      return defaultTool(name, args);
    },
  };
  const service = new BrokerService({
    mcp,
    now: () => clock,
    initialBatches: options.initialBatches || [],
    initialReviews: options.initialReviews || [],
    ...(options.persistState ? { async persistState(value) {
      const snapshot = structuredClone(value);
      events.push({ type: 'persistState', snapshot });
      await options.persistState(snapshot, savedStates.length + 1);
      savedStates.push(snapshot);
    } } : {}),
    async persist(batches) {
      state.persistIndex++;
      const snapshot = structuredClone(batches);
      events.push({ type: 'persist', snapshot });
      if (options.persist) await options.persist(snapshot, state.persistIndex);
      journals.push(snapshot);
    },
  });
  return { service, state, calls, events, journals, savedStates, advance: milliseconds => { clock += milliseconds; }, places: () => calls.filter(call => call.name === 'place_equity_order') };
}

function buyInput(overrides = {}) {
  return {
    accountNumber: 'ACCOUNT-1234', action: 'buy', useMargin: false, budget: 200,
    items: [{ symbol: 'AAPL', weight: 50 }, { symbol: 'MSFT', weight: 50 }],
    ...overrides,
  };
}
function sellInput(overrides = {}) {
  return {
    accountNumber: 'ACCOUNT-1234', action: 'sell', useMargin: false, sellPercent: 50,
    items: [{ symbol: 'AAPL', weight: 100 }],
    ...overrides,
  };
}
function position(symbol = 'AAPL', quantity = '12', available = '10.1234567') {
  return { symbol, quantity, shares_available_for_sells: available };
}

test('shutdown records the already-dispatched order result and leaves later basket orders unsent', async () => {
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const h = harness({ async tool(name, args, { defaultTool }) {
    if (name === 'place_equity_order') { entered(); await blocked; }
    return defaultTool(name, args);
  } });
  const review = await h.service.review(buyInput());
  const active = h.service.submit({ reviewId: review.reviewId, confirm: true });
  await started;
  assert.equal(h.journals.at(-1)[0].orders[0].state, 'submitting');
  h.service.beginShutdown();
  release();
  const result = await active;
  assert.deepEqual(result.orders.map(row => row.state), ['queued', 'not_sent']);
  assert.equal(result.stopped, true);
  assert.equal(result.needsReconciliation, false);
  assert.match(result.message, /local server was stopped/);
  assert.equal(h.places().length, 1);
  assert.deepEqual(h.journals.at(-1)[0].orders.map(row => row.state), ['queued', 'not_sent']);
  const restored = harness({ initialBatches: h.journals.at(-1) });
  assert.deepEqual(restored.service.history().batches[0].orders.map(row => row.state), ['queued', 'not_sent']);
  assert.equal(restored.places().length, 0);
});

test('shutdown during the pre-dispatch journal flush prevents dispatch and persists not_sent', async () => {
  let h;
  h = harness({ async persist(snapshot) {
    if (snapshot[0]?.orders[0]?.state === 'submitting') h.service.beginShutdown();
  } });
  const review = await h.service.review(buyInput());
  const result = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 0);
  assert.deepEqual(result.orders.map(row => row.state), ['not_sent', 'not_sent']);
  assert.deepEqual(h.journals.at(-1)[0].orders.map(row => row.state), ['not_sent', 'not_sent']);
  assert.equal(result.needsReconciliation, false);
});

test('an ambiguous dispatched result during shutdown is saved as unknown and never retried', async () => {
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const h = harness({ async tool(name, args, { defaultTool }) {
    if (name === 'place_equity_order') {
      entered(); await blocked;
      const error = new Error('Fixture response lost after dispatch.'); error.uncertain = true; throw error;
    }
    return defaultTool(name, args);
  } });
  const review = await h.service.review(buyInput());
  const active = h.service.submit({ reviewId: review.reviewId, confirm: true });
  await started;
  h.service.beginShutdown();
  release();
  const result = await active;
  assert.deepEqual(result.orders.map(row => row.state), ['unknown', 'not_sent']);
  assert.equal(result.needsReconciliation, true);
  assert.equal(h.places().length, 1);
  assert.deepEqual(h.journals.at(-1)[0].orders.map(row => row.state), ['unknown', 'not_sent']);
});

test('the transport shutdown gate remains definitely unsent even after the submitting checkpoint', async () => {
  const h = harness({ async tool(name, args, { defaultTool }) {
    if (name === 'place_equity_order') {
      const error = new Error('The local server is shutting down. This request was not sent.');
      error.code = 'LOCAL_SHUTDOWN'; error.uncertain = false; throw error;
    }
    return defaultTool(name, args);
  } });
  const review = await h.service.review(buyInput());
  const result = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.deepEqual(result.orders.map(row => row.state), ['not_sent', 'not_sent']);
  assert.equal(result.needsReconciliation, false);
  assert.deepEqual(h.journals.at(-1)[0].orders.map(row => row.state), ['not_sent', 'not_sent']);
});

test('basket valuations reject mismatched, undated, future, invalid and conflicting quotes', async t => {
  const cases = [
    ['different ticker inside the quote', quote => [{ symbol: 'AAPL', quote: { ...quote, symbol: 'MSFT' } }]],
    ['missing trade timestamp', quote => [{ symbol: 'AAPL', quote: { ...quote, venue_last_trade_time: null } }]],
    ['future trade timestamp', quote => [{ symbol: 'AAPL', quote: { ...quote, venue_last_trade_time: new Date(Date.parse(quote.venue_last_trade_time) + 60_000).toISOString() } }]],
    ['non-numeric price', quote => [{ symbol: 'AAPL', quote: { ...quote, last_trade_price: true } }]],
    ['missing quote', () => [{ symbol: 'AAPL', quote: null }]],
    ['conflicting duplicate results', quote => [{ symbol: 'AAPL', quote }, { symbol: 'AAPL', quote: { ...quote, last_trade_price: '999' } }]],
  ];
  for (const [name, rows] of cases) await t.test(name, async () => {
    const h = harness({ state: { positions: [position('AAPL', '1', '1')] }, tool: async (tool, args, context) => {
      if (tool === 'get_equity_quotes') return { data: { results: rows(context.quote('AAPL')) } };
      return context.defaultTool(tool, args);
    } });
    const snapshot = await h.service.snapshot({ accountNumber: 'ACCOUNT-1234', symbols: ['AAPL'] });
    assert.equal(snapshot.holdings[0].price, null);
    assert.equal(snapshot.holdings[0].quoteAsOf, null);
    const tracked = await h.service.loadBasketAccount('ACCOUNT-1234');
    assert.equal(tracked.holdings[0].price, null);
    await assert.rejects(h.service.review(sellInput()), /price/);
    assert.equal(h.calls.filter(call => call.name === 'review_equity_order').length, 0);
    assert.equal(h.places().length, 0);
  });
});

test('basket valuations use the newest valid trade and preserve its time', async t => {
  for (const [name, extendedPrice, extendedOffset, expectedPrice, expectedOffset] of [
    ['newer non-regular trade', '105', -60_000, 105, -60_000],
    ['invalid non-regular price falls back to regular', 'not-a-price', -60_000, 100, -300_000],
    ['future non-regular trade falls back to regular', '999', 60_000, 100, -300_000],
  ]) await t.test(name, async () => {
    let observationTime;
    const h = harness({ state: { positions: [position('AAPL', '1', '1')] }, tool: async (tool, args, context) => {
      if (tool === 'get_equity_quotes') {
        const quote = context.quote('AAPL');
        observationTime = Date.parse(quote.venue_last_trade_time);
        return { data: { results: [{ symbol: 'AAPL', quote: {
          ...quote, venue_last_trade_time: new Date(observationTime - 300_000).toISOString(),
          last_non_reg_trade_price: extendedPrice,
          venue_last_non_reg_trade_time: new Date(observationTime + extendedOffset).toISOString(),
        } }] } };
      }
      return context.defaultTool(tool, args);
    } });
    const snapshot = await h.service.snapshot({ accountNumber: 'ACCOUNT-1234', symbols: ['AAPL'] });
    assert.equal(snapshot.holdings[0].price, expectedPrice);
    assert.equal(snapshot.holdings[0].quoteAsOf, new Date(observationTime + expectedOffset).toISOString());
    const tracked = await h.service.loadBasketAccount('ACCOUNT-1234');
    assert.equal(tracked.holdings[0].price, expectedPrice);
    assert.equal(h.places().length, 0);
  });
});

test('trade review requires a specifically selected, available, agentic-accessible account', async () => {
  const h = harness();
  await assert.rejects(h.service.review(buyInput({ accountNumber: undefined })), /Select a Robinhood account/);
  await assert.rejects(h.service.review(buyInput({ accountNumber: 'NOT-MY-ACCOUNT' })), /not available to this connection/);
  h.state.accounts[0].agentic_allowed = false;
  await assert.rejects(h.service.review(buyInput()), /not available for trading through this connection/);
  h.state.accounts[0].agentic_allowed = true;
  h.state.accounts[0].state = 'restricted';
  await assert.rejects(h.service.review(buyInput()), /not available for trading through this connection/);
  assert.equal(h.calls.filter(call => call.name === 'review_equity_order').length, 0);
  assert.equal(h.places().length, 0);
});

test('cash-only budget, explicit margin opt-in and account deficits are enforced', async () => {
  const h = harness();
  await assert.rejects(h.service.review(buyInput({ budget: 600 })), /exceed(?:s)? the currently available buying power/);
  const marginReview = await h.service.review(buyInput({ budget: 600, useMargin: true }));
  assert.equal(marginReview.total, 600);
  await assert.rejects(h.service.review(buyInput({ budget: 1001, useMargin: true })), /exceed/);
  h.state.cashBuyingPower = '-1.00';
  await assert.rejects(h.service.review(buyInput({ budget: 10, useMargin: true })), /exceed/);
  h.state.cashBuyingPower = '500.00';
  h.state.buyingPower = '100.00';
  await assert.rejects(h.service.review(buyInput({ budget: 101 })), /exceed/);
  assert.equal(h.places().length, 0);
});

test('review returns broker disclosure and pretrade alerts unchanged', async () => {
  const checks = { alert_type: 'SAMPLE_BROKER_ALERT', sample_broker_alert_details: { message: 'Read exactly this warning.' } };
  const h = harness({ tool: async (name, args, context) => {
    const result = await context.defaultTool(name, args);
    if (name === 'review_equity_order') result.data.order_checks = structuredClone(checks);
    return result;
  } });
  const review = await h.service.review(buyInput());
  assert.equal(review.orders[0].market_data_disclosure, 'Bid $100.00 × 10 X · Ask $100.00 × 10 Y · Last $100.00 × 1. Updated 9:32 AM ET.');
  assert.deepEqual(review.orders[0].order_checks, checks);
  assert.ok(!Object.hasOwn(review.orders[0], 'account_number'));
  assert.equal(h.places().length, 0);
});

test('submit requires literal confirmation and a known review identifier', async () => {
  const h = harness();
  const review = await h.service.review(buyInput());
  for (const confirm of [undefined, false, 'true', 1]) {
    await assert.rejects(h.service.submit({ reviewId: review.reviewId, confirm }), /explicitly confirm/);
  }
  await assert.rejects(h.service.submit({ reviewId: randomUUID(), confirm: true }), /review is unavailable/);
  assert.equal(h.places().length, 0);
});

test('submit uses only stored reviewed payload; edited input, preview or submission fields cannot alter orders', async () => {
  const h = harness();
  const input = buyInput();
  const preview = await h.service.review(input);
  const original = structuredClone(preview);
  input.items[0].symbol = 'NVDA';
  input.budget = 999999;
  preview.orders[0].symbol = 'NVDA';
  preview.orders[0].dollar_amount = '999999.00';
  preview.orders[0].ref_id = randomUUID();
  const batch = await h.service.submit({
    reviewId: preview.reviewId, confirm: true, accountNumber: 'ATTACKER',
    budget: 999999, items: [{ symbol: 'NVDA', weight: 100 }],
    orders: [{ symbol: 'NVDA', dollar_amount: '999999.00' }],
  });
  assert.equal(h.places().length, 2);
  for (const [index, placed] of h.places().entries()) {
    const { estimatedAmount, market_data_disclosure, order_checks, ...expected } = original.orders[index];
    assert.deepEqual(placed.args, { account_number: 'ACCOUNT-1234', ...expected });
    assert.equal(batch.orders[index].refId, original.orders[index].ref_id);
    assert.equal(placed.args.type, 'market');
    assert.equal(placed.args.market_hours, 'regular_hours');
    assert.equal(placed.args.time_in_force, 'gfd');
  }
});

test('the same confirmed review is submitted once and replays keep the original reference IDs', async () => {
  const h = harness();
  const review = await h.service.review(buyInput());
  const first = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  const second = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(first.batchId, second.batchId);
  assert.equal(h.places().length, 2);
  assert.deepEqual(second.orders.map(row => row.refId), review.orders.map(row => row.ref_id));
  assert.equal(new Set(h.places().map(call => call.args.ref_id)).size, 2);
});

test('a second submit while the same batch is in flight returns its journal without replaying the write', async () => {
  let signalStarted, releaseFirst;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  let first = true;
  const h = harness({ tool: async (name, args, context) => {
    if (name === 'place_equity_order' && first) {
      first = false;
      signalStarted();
      await gate;
    }
    return context.defaultTool(name, args);
  } });
  const review = await h.service.review(buyInput());
  const submission = h.service.submit({ reviewId: review.reviewId, confirm: true });
  await started;
  const inFlight = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(inFlight.orders[0].state, 'submitting');
  assert.equal(h.places().length, 1);
  releaseFirst();
  const final = await submission;
  assert.equal(final.batchId, inFlight.batchId);
  assert.equal(h.places().length, 2);
});

test('expired reviews cannot submit, including expiration during fresh account checks', async () => {
  const h = harness();
  const review = await h.service.review(buyInput());
  h.advance(180_000);
  await assert.rejects(h.service.submit({ reviewId: review.reviewId, confirm: true }), /expired/);
  assert.equal(h.places().length, 0);

  let h2;
  h2 = harness({ tool: async (name, args, context) => {
    if (name === 'get_portfolio' && context.calls.filter(call => call.name === name).length === 2) h2.advance(180_000);
    return context.defaultTool(name, args);
  } });
  const review2 = await h2.service.review(buyInput());
  await assert.rejects(h2.service.submit({ reviewId: review2.reviewId, confirm: true }), /expired during account checks/);
  assert.equal(h2.places().length, 0);
});

test('fresh cash and sellable holdings are checked before the first network write', async () => {
  const buy = harness();
  const review = await buy.service.review(buyInput());
  buy.state.cashBuyingPower = '199.99';
  await assert.rejects(buy.service.submit({ reviewId: review.reviewId, confirm: true }), /Buying power changed/);
  assert.equal(buy.places().length, 0);
  buy.state.cashBuyingPower = '500.00';
  await assert.rejects(buy.service.submit({ reviewId: review.reviewId, confirm: true }), /already being submitted/);
  assert.equal(buy.places().length, 0);

  const sell = harness({ state: { positions: [position()] } });
  const sellReview = await sell.service.review(sellInput());
  sell.state.positions[0].shares_available_for_sells = '1.00';
  await assert.rejects(sell.service.submit({ reviewId: sellReview.reviewId, confirm: true }), /Sellable shares changed/);
  assert.equal(sell.places().length, 0);
});

test('sell review and placement retain exact floored six-decimal share amounts', async () => {
  const h = harness({ state: { positions: [position()] } });
  const review = await h.service.review(sellInput({ sellPercent: 100 }));
  assert.equal(review.orders[0].quantity, '10.123456');
  assert.equal(review.orders[0].dollar_amount, undefined);
  await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places()[0].args.quantity, '10.123456');
  assert.ok(Number(h.places()[0].args.quantity) <= Number(h.state.positions[0].shares_available_for_sells));
});

test('mismatched reviewed dollar amounts or share amounts cannot reach submission', async () => {
  for (const side of ['buy', 'sell']) {
    const h = harness({
      state: { positions: [position()] },
      tool: async (name, args, context) => {
        const result = await context.defaultTool(name, args);
        if (name === 'review_equity_order') {
          if (side === 'buy') result.data.dollar_amount = '100.01';
          else result.data.quantity = '12.000001';
        }
        return result;
      },
    });
    await assert.rejects(h.service.review(side === 'buy' ? buyInput() : sellInput()), /reviewed .* changed/);
    assert.equal(h.service.reviews.size, 0);
    assert.equal(h.places().length, 0);
  }
});

test('a rejected child order stops the serial batch, retains prior outcomes and never sends the remainder', async () => {
  const h = harness({ tool: async (name, args, context) => {
    const result = await context.defaultTool(name, args);
    if (name === 'place_equity_order' && context.state.placeIndex === 2) {
      result.data.order.state = 'rejected';
      result.data.order.reject_reason = 'Broker rejection verbatim.';
    }
    return result;
  } });
  const review = await h.service.review(buyInput({ items: [
    { symbol: 'AAPL', weight: 30 }, { symbol: 'MSFT', weight: 30 }, { symbol: 'NVDA', weight: 40 },
  ] }));
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.deepEqual(batch.orders.map(row => row.state), ['queued', 'rejected', 'not_sent']);
  assert.equal(batch.orders[1].error, 'Broker rejection verbatim.');
  assert.equal(batch.stopped, true);
  assert.equal(batch.needsReconciliation, false);
  assert.equal(h.places().length, 2);
  await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 2);
});

test('a transport-uncertain write stops, is never retried, and blocks new reviews until explicit acknowledgment', async () => {
  const h = harness({ tool: async (name, args, context) => {
    if (name === 'place_equity_order') throw new Error('Connection ended after dispatch.');
    return context.defaultTool(name, args);
  } });
  const review = await h.service.review(buyInput());
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.deepEqual(batch.orders.map(row => row.state), ['unknown', 'not_sent']);
  assert.equal(batch.needsReconciliation, true);
  await assert.rejects(h.service.review(buyInput()), /uncertain outcome/);
  await assert.rejects(h.service.acknowledge({ batchId: batch.batchId, confirm: false }), /Confirm that you checked/);
  await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 1);
  const acknowledged = await h.service.acknowledge({ batchId: batch.batchId, confirm: true });
  assert.equal(acknowledged.orders[0].state, 'unknown');
  assert.equal(acknowledged.needsReconciliation, false);
  assert.equal(h.places().length, 1);
  await h.service.review(buyInput());
  assert.equal(h.places().length, 1);
});

test('an explicitly known provider rejection is stopped without claiming an uncertain fill', async () => {
  const h = harness({ tool: async (name, args, context) => {
    if (name === 'place_equity_order') { const error = new Error('Order rejected before placement.'); error.uncertain = false; throw error; }
    return context.defaultTool(name, args);
  } });
  const review = await h.service.review(buyInput());
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.deepEqual(batch.orders.map(row => row.state), ['rejected', 'not_sent']);
  assert.equal(batch.needsReconciliation, false);
  assert.equal(h.places().length, 1);
});

test('each write is preceded by a successfully persisted submitting entry with its stable ref ID', async () => {
  const h = harness();
  const review = await h.service.review(buyInput());
  await h.service.submit({ reviewId: review.reviewId, confirm: true });
  for (const [eventIndex, event] of h.events.entries()) {
    if (event.type !== 'tool' || event.name !== 'place_equity_order') continue;
    const preceding = h.events.slice(0, eventIndex).filter(row => row.type === 'persist').at(-1);
    assert.ok(preceding, 'there must be a durable journal event before a write');
    const journalOrder = preceding.snapshot.flatMap(batch => batch.orders).find(row => row.refId === event.args.ref_id);
    assert.equal(journalOrder?.state, 'submitting');
  }
  assert.equal(h.journals.at(-1)[0].orders.length, 2);
  assert.deepEqual(h.journals.at(-1)[0].orders.map(row => row.state), ['queued', 'queued']);
});

test('journal persistence failure before dispatch prevents all network writes', async () => {
  for (const failAfterReview of [1, 2, 3]) {
    let failAt;
    const h = harness({ persist: async (_snapshot, index) => { if (index === failAt) throw new Error('Disk full.'); } });
    const review = await h.service.review(buyInput());
    failAt = h.state.persistIndex + failAfterReview;
    await assert.rejects(h.service.submit({ reviewId: review.reviewId, confirm: true }), /Disk full/);
    assert.equal(h.places().length, 0);
    assert.equal(h.service.busy, false);
    if (h.service.reviews.get(review.reviewId).batchId) await h.service.submit({ reviewId: review.reviewId, confirm: true });
    else await assert.rejects(h.service.submit({ reviewId: review.reviewId, confirm: true }), /already being submitted/);
    assert.equal(h.places().length, 0);
  }
});

test('startup converts interrupted submission journal entries to unknown and blocks fresh review', async () => {
  const batchId = randomUUID();
  const h = harness({ initialBatches: [{
    batchId, accountLast4: '1234', orders: [
      { symbol: 'AAPL', state: 'submitting', refId: randomUUID() },
      { symbol: 'MSFT', state: 'not_sent', refId: randomUUID() },
    ],
  }] });
  assert.equal(h.service.history().batches[0].orders[0].state, 'unknown');
  assert.equal(h.service.history().batches[0].needsReconciliation, true);
  await assert.rejects(h.service.review(buyInput()), /uncertain outcome/);
  assert.equal(h.places().length, 0);
});

test('holdings pagination follows returned cursors and combines every page', async () => {
  const h = harness({ tool: async (name, args, context) => {
    if (name === 'get_equity_positions') {
      if (!args.cursor) return { data: { positions: [position('AAPL')], next: 'https://broker.example/positions?cursor=NEXT-EXACT' } };
      assert.equal(args.cursor, 'NEXT-EXACT');
      return { data: { positions: [position('MSFT')], next: '' } };
    }
    return context.defaultTool(name, args);
  } });
  const positions = await h.service.positions('ACCOUNT-1234');
  assert.deepEqual(positions.map(row => row.symbol), ['AAPL', 'MSFT']);
  assert.equal(h.calls.filter(call => call.name === 'get_equity_positions').length, 2);
});

test('holdings pagination rejects repeated cursors and remains bounded', async () => {
  const repeated = harness({ tool: async (name, args, context) => name === 'get_equity_positions'
    ? { data: { positions: [], next: 'https://broker.example/positions?cursor=SAME' } }
    : context.defaultTool(name, args) });
  await assert.rejects(repeated.service.positions('ACCOUNT-1234'), /could not be completed/);
  assert.equal(repeated.calls.length, 2);

  const endless = harness({ tool: async (name, args, context) => name === 'get_equity_positions'
    ? { data: { positions: [], next: `https://broker.example/positions?cursor=${context.calls.length}` } }
    : context.defaultTool(name, args) });
  await assert.rejects(endless.service.positions('ACCOUNT-1234'), /too many holdings/);
  assert.equal(endless.calls.length, 10);
});

test('a nonempty next-page URL without a usable cursor cannot silently truncate holdings', async () => {
  const h = harness({ tool: async (name, args, context) => name === 'get_equity_positions'
    ? { data: { positions: [position()], next: 'https://broker.example/positions?unexpected=value' } }
    : context.defaultTool(name, args) });
  await assert.rejects(h.service.positions('ACCOUNT-1234'), /pagination|cursor|complete/i);
});

test('broker-returned unknown or unrecognized states stop the batch and require reconciliation', async () => {
  for (const state of ['unknown', 'brand_new_unrecognized_state']) {
    const h = harness({ tool: async (name, args, context) => {
      const result = await context.defaultTool(name, args);
      if (name === 'place_equity_order') result.data.order.state = state;
      return result;
    } });
    const review = await h.service.review(buyInput());
    const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
    assert.equal(h.places().length, 1, `the queue must stop for ${state}`);
    assert.equal(batch.orders[1].state, 'not_sent');
    assert.equal(batch.needsReconciliation, true);
    await assert.rejects(h.service.review(buyInput()), /uncertain outcome/);
  }
});

test('refresh cannot clear uncertainty through an unfamiliar or malformed broker order', async () => {
  const badResults = [
    { state: 'brand_new_broker_state' }, { state: undefined }, { symbol: 'MSFT' }, { side: 'sell' },
    { id: randomUUID() }, { cumulative_quantity: '-1' }, { cumulative_quantity: 'NaN' },
    { cumulative_quantity: undefined }, { average_price: undefined },
    { state: 'filled', cumulative_quantity: '0', average_price: '100.00' },
    { state: 'filled', cumulative_quantity: '1', quantity: '2', average_price: '100.00' },
    { state: 'partially_filled', cumulative_quantity: '1', average_price: null },
  ];
  for (const override of badResults) {
    const batchId = randomUUID(), orderId = randomUUID();
    const h = harness({ initialBatches: [{ batchId, accountNumber: 'ACCOUNT-1234', accountLast4: '1234', needsReconciliation: true, orders: [
      { symbol: 'AAPL', side: 'buy', state: 'unknown', orderId, refId: randomUUID() },
    ] }], tool: async (name, args, context) => name === 'get_equity_orders'
      ? { data: { orders: [{ id: orderId, symbol: 'AAPL', side: 'buy', state: 'queued', cumulative_quantity: '0', average_price: null, ...override }] } }
      : context.defaultTool(name, args) });
    const refreshed = await h.service.refresh({ batchId, accountNumber: 'ACCOUNT-1234' });
    assert.equal(refreshed.orders[0].state, 'unknown', JSON.stringify(override));
    assert.equal(refreshed.needsReconciliation, true, JSON.stringify(override));
    await assert.rejects(h.service.review(buyInput()), /uncertain outcome/);
    assert.equal(h.places().length, 0);
    assert.equal(h.journals.at(-1)[0].needsReconciliation, true);
  }
});

test('a matching validated refresh can resolve uncertainty and reports filled only with coherent fill data', async () => {
  for (const status of ['queued', 'filled']) {
    const batchId = randomUUID(), orderId = randomUUID();
    const h = harness({ initialBatches: [{ batchId, accountNumber: 'ACCOUNT-1234', accountLast4: '1234', needsReconciliation: true, orders: [
      { symbol: 'AAPL', side: 'buy', state: 'unknown', orderId, refId: randomUUID(), error: 'Old ambiguity', brokerState: 'obsolete_state' },
    ] }], tool: async (name, args, context) => name === 'get_equity_orders'
      ? { data: { orders: [{ id: orderId, symbol: 'AAPL', side: 'buy', state: status, cumulative_quantity: status === 'filled' ? '1.000000' : '0', quantity: status === 'filled' ? '1.000000' : null, average_price: status === 'filled' ? '100.00' : null }] } }
      : context.defaultTool(name, args) });
    const refreshed = await h.service.refresh({ batchId, accountNumber: 'ACCOUNT-1234' });
    assert.equal(refreshed.orders[0].state, status);
    assert.equal(refreshed.needsReconciliation, false);
    assert.equal(refreshed.orders[0].error, undefined);
    assert.equal(refreshed.orders[0].brokerState, undefined);
    assert.equal(h.places().length, 0);
  }
});

test('a newly unverifiable refresh requires acknowledgment again even after an earlier manual check', async () => {
  const batchId = randomUUID(), orderId = randomUUID();
  const h = harness({ initialBatches: [{ batchId, accountNumber: 'ACCOUNT-1234', accountLast4: '1234', reconciledByUser: true, needsReconciliation: false, orders: [
    { symbol: 'AAPL', side: 'buy', state: 'unknown', orderId, refId: randomUUID() },
  ] }], tool: async (name, args, context) => name === 'get_equity_orders'
    ? { data: { orders: [{ id: orderId, symbol: 'AAPL', side: 'buy', state: 'unrecognized', cumulative_quantity: '0', average_price: null }] } }
    : context.defaultTool(name, args) });
  const refreshed = await h.service.refresh({ batchId, accountNumber: 'ACCOUNT-1234' });
  assert.equal(refreshed.reconciledByUser, false);
  assert.equal(refreshed.needsReconciliation, true);
  assert.equal(h.places().length, 0);
});

test('fresh per-child cash checks prevent later orders from using margin after outside account activity', async () => {
  const h = harness({ tool: async (name, args, context) => {
    const result = await context.defaultTool(name, args);
    if (name === 'place_equity_order') context.state.cashBuyingPower = '0.00';
    return result;
  } });
  const review = await h.service.review(buyInput());
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 1);
  assert.deepEqual(batch.orders.map(row => row.state), ['queued', 'not_sent']);
  assert.equal(batch.needsReconciliation, false);
  assert.match(batch.orders[1].error, /Buying power changed/);
  assert.match(batch.message, /before MSFT was sent/);
});

test('fresh per-child holdings checks stop a later sale when its available shares changed', async () => {
  const h = harness({ state: { positions: [position('AAPL'), position('MSFT')] }, tool: async (name, args, context) => {
    const result = await context.defaultTool(name, args);
    if (name === 'place_equity_order') context.state.positions[1].shares_available_for_sells = '0';
    return result;
  } });
  const review = await h.service.review(sellInput({ items: [{ symbol: 'AAPL', weight: 50 }, { symbol: 'MSFT', weight: 50 }] }));
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 1);
  assert.deepEqual(batch.orders.map(row => row.state), ['queued', 'not_sent']);
  assert.equal(batch.needsReconciliation, false);
  assert.match(batch.orders[1].error, /Sellable shares changed/);
});

test('a review that expires during a child account check leaves that child not sent', async () => {
  let h;
  h = harness({ tool: async (name, args, context) => {
    const result = await context.defaultTool(name, args);
    if (name === 'get_portfolio' && context.calls.filter(call => call.name === name).length === 3) h.advance(180_000);
    return result;
  } });
  const review = await h.service.review(buyInput());
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 0);
  assert.deepEqual(batch.orders.map(row => row.state), ['not_sent', 'not_sent']);
  assert.equal(batch.needsReconciliation, false);
  assert.match(batch.message, /expired during fresh account/);
});

test('explicit provider failure wrappers never become successful fills and retain broker detail', async () => {
  const h = harness({ tool: async (name, args, context) => {
    const result = await context.defaultTool(name, args);
    if (name === 'place_equity_order') {
      result.status = 'error';
      result.error = 'Example broker failure details.';
      result.data.order.state = 'filled';
      result.data.order.cumulative_quantity = '1';
      result.data.order.average_price = '100.00';
    }
    return result;
  } });
  const review = await h.service.review(buyInput());
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 1);
  assert.equal(batch.orders[0].state, 'unknown');
  assert.equal(batch.needsReconciliation, true);
  assert.equal(batch.orders[0].brokerDetails.error, 'Example broker failure details.');
});

test('placement cannot claim filled when returned fill data is inconsistent', async () => {
  const h = harness({ tool: async (name, args, context) => {
    const result = await context.defaultTool(name, args);
    if (name === 'place_equity_order') result.data.order.state = 'filled';
    return result;
  } });
  const review = await h.service.review(buyInput());
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 1);
  assert.equal(batch.orders[0].state, 'unknown');
  assert.equal(batch.needsReconciliation, true);
});

test('a previously started refresh that exposes ambiguity during preflight prevents new dispatch', async () => {
  const oldBatchId = randomUUID(), oldOrderId = randomUUID();
  let signalStarted, releaseRefresh, refreshPromise, h;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const gate = new Promise(resolve => { releaseRefresh = resolve; });
  h = harness({ initialBatches: [{ batchId: oldBatchId, accountNumber: 'ACCOUNT-1234', accountLast4: '1234', needsReconciliation: false, orders: [
    { symbol: 'AAPL', side: 'buy', state: 'queued', orderId: oldOrderId, refId: randomUUID() },
  ] }], tool: async (name, args, context) => {
    if (name === 'get_equity_orders') {
      signalStarted(); await gate;
      return { data: { orders: [{ id: oldOrderId, symbol: 'AAPL', side: 'buy', state: 'unrecognized', cumulative_quantity: '0', average_price: null }] } };
    }
    const result = await context.defaultTool(name, args);
    if (name === 'get_portfolio' && context.calls.filter(call => call.name === name).length === 3) {
      releaseRefresh(); await refreshPromise;
    }
    return result;
  } });
  const review = await h.service.review(buyInput());
  refreshPromise = h.service.refresh({ batchId: oldBatchId, accountNumber: 'ACCOUNT-1234' });
  await started;
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 0);
  assert.deepEqual(batch.orders.map(row => row.state), ['not_sent', 'not_sent']);
  assert.match(batch.orders[0].error, /earlier batch has an uncertain outcome/);
  assert.equal(h.service.batches.find(row => row.batchId === oldBatchId).needsReconciliation, true);
});

test('a cash reserve participates in the initial buying-power limit and the exact boundary remains valid', async () => {
  const h = harness(); // $500 cash-only, $1,000 including margin.
  await assert.rejects(
    h.service.review(buyInput({ budget: 400, cashReserve: 100.01 })),
    /basket and reserved amount exceed/i,
  );
  assert.equal(h.calls.filter(call => call.name === 'review_equity_order').length, 0);
  const review = await h.service.review(buyInput({ budget: 400, cashReserve: 100 }));
  assert.equal(review.total, 400);
  assert.ok(review.warnings.some(warning => warning.includes('$100.00')));
  assert.equal(h.service.reviews.get(review.reviewId).cashReserve, 100);
  assert.equal(h.places().length, 0);
});

test('funds falling after review or between children cannot consume the reserved buying power', async () => {
  const before = harness({ state: { buyingPower: '1000.00', cashBuyingPower: '1000.00' } });
  const beforeReview = await before.service.review(buyInput({ budget: 800, cashReserve: 200 }));
  before.state.buyingPower = '900.00';
  before.state.cashBuyingPower = '900.00';
  await assert.rejects(
    before.service.submit({ reviewId: beforeReview.reviewId, confirm: true }),
    /reserved amount can no longer be preserved/i,
  );
  assert.equal(before.places().length, 0);

  const between = harness({
    state: { buyingPower: '1000.00', cashBuyingPower: '1000.00' },
    tool: async (name, args, context) => {
      const result = await context.defaultTool(name, args);
      if (name === 'place_equity_order') {
        // The first $400 order plus $100 of outside activity leaves $500.
        // The second $400 order would reduce the remainder below the $200 floor.
        context.state.buyingPower = '500.00';
        context.state.cashBuyingPower = '500.00';
      }
      return result;
    },
  });
  const betweenReview = await between.service.review(buyInput({ budget: 800, cashReserve: 200 }));
  const batch = await between.service.submit({ reviewId: betweenReview.reviewId, confirm: true });
  assert.equal(between.places().length, 1);
  assert.equal(between.places()[0].args.dollar_amount, '400.00');
  assert.deepEqual(batch.orders.map(row => row.state), ['queued', 'not_sent']);
  assert.equal(batch.stopped, true);
  assert.equal(batch.needsReconciliation, false);
  assert.match(batch.orders[1].error, /reserved amount/i);
  assert.ok(Number(between.state.cashBuyingPower) >= 200);
});

test('durable reviews survive a JSON round trip and replay the same completed batch after restart', async () => {
  const first = harness({ persistState: async () => {} });
  const review = await first.service.review(buyInput());
  const stored = JSON.parse(JSON.stringify(first.savedStates.at(-1)));
  assert.equal(stored.version, 1);
  assert.equal(stored.reviews[0].reviewId, review.reviewId);
  assert.equal(stored.reviews[0].state, 'reviewed');
  assert.equal(first.journals.length, 0, 'the complete-state hook replaces the local-only journal hook');

  const second = harness({ initialReviews: stored.reviews, initialBatches: stored.batches, persistState: async () => {} });
  const batch = await second.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(second.places().length, 2);
  for (const [index, event] of second.events.entries()) {
    if (event.type !== 'tool' || event.name !== 'place_equity_order') continue;
    const checkpoint = second.events.slice(0, index).filter(row => row.type === 'persistState').at(-1).snapshot;
    assert.equal(checkpoint.reviews[0].batchId, batch.batchId);
    assert.equal(checkpoint.batches[0].orders.find(row => row.refId === event.args.ref_id).state, 'submitting');
  }
  const completed = JSON.parse(JSON.stringify(second.savedStates.at(-1)));
  assert.equal(completed.reviews[0].state, 'submitted');
  const third = harness({ initialReviews: completed.reviews, initialBatches: completed.batches });
  const replay = await third.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.deepEqual(replay, batch);
  assert.equal(third.calls.length, 0, 'replaying a persisted review must not contact the broker');
  const exported = third.service.exportState();
  exported.reviews[0].orders[0].dollar_amount = '99999.00';
  exported.batches[0].orders[0].state = 'not_sent';
  assert.equal(third.service.exportState().reviews[0].orders[0].dollar_amount, '100.00');
  assert.equal(third.service.history().batches[0].orders[0].state, 'queued');
});

test('recovered validating reviews are invalidated and recovered submitting batches never resume', async () => {
  const first = harness({ persistState: async () => {} });
  const review = await first.service.review(buyInput());
  await first.service.submit({ reviewId: review.reviewId, confirm: true });
  const validating = first.savedStates.find(state => state.reviews[0]?.state === 'validating' && !state.batches.length);
  const interruptedValidation = harness({ initialReviews: validating.reviews, initialBatches: validating.batches });
  assert.equal(interruptedValidation.service.exportState().reviews[0].state, 'invalidated');
  await assert.rejects(interruptedValidation.service.submit({ reviewId: review.reviewId, confirm: true }), /already being submitted/);
  assert.equal(interruptedValidation.calls.length, 0);

  const submitting = first.savedStates.find(state => state.batches[0]?.orders[0].state === 'submitting');
  submitting.batches[0].reconciledByUser = true; // A stale acknowledgment cannot cover a new interrupted write.
  const interruptedWrite = harness({ initialReviews: submitting.reviews, initialBatches: submitting.batches });
  const replay = await interruptedWrite.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.deepEqual(replay.orders.map(row => row.state), ['unknown', 'not_sent']);
  assert.equal(replay.needsReconciliation, true);
  assert.equal(replay.stopped, true);
  await assert.rejects(interruptedWrite.service.review(buyInput()), /uncertain outcome/);
  assert.equal(interruptedWrite.calls.length, 0);
});

test('persisted validation failures remain consumed after restoring buying power', async () => {
  const first = harness({ persistState: async () => {} });
  const review = await first.service.review(buyInput());
  first.state.cashBuyingPower = '1.00';
  await assert.rejects(first.service.submit({ reviewId: review.reviewId, confirm: true }), /Buying power changed/);
  const saved = first.savedStates.at(-1);
  assert.equal(saved.reviews[0].state, 'invalidated');
  const restored = harness({ initialReviews: saved.reviews, initialBatches: saved.batches });
  await assert.rejects(restored.service.submit({ reviewId: review.reviewId, confirm: true }), /already being submitted/);
  assert.equal(restored.places().length, 0);
});

test('review persistence failure cannot expose a submittable in-memory review', async () => {
  const h = harness({ persistState: async () => { throw new Error('Durable state unavailable.'); } });
  await assert.rejects(h.service.review(buyInput()), /Durable state unavailable/);
  assert.equal(h.service.reviews.size, 0);
  assert.equal(h.places().length, 0);
});

test('corrupt saved reviews or broken review-to-batch links fail closed', async () => {
  const h = harness();
  const review = await h.service.review(buyInput());
  const valid = h.service.exportState();
  const corruptions = [
    state => { state.reviews[0].orders[0].dollar_amount = '900.00'; },
    state => { state.reviews[0].orders[0].account_number = 'DIFFERENT-1234'; },
    state => { state.reviews[0].orders[0].unexpected_trade_flag = true; },
    state => { state.reviews.push(structuredClone(state.reviews[0])); },
    state => { state.reviews[0].batchId = randomUUID(); },
  ];
  for (const corrupt of corruptions) {
    const state = structuredClone(valid); corrupt(state);
    assert.throws(() => harness({ initialReviews: state.reviews, initialBatches: state.batches }), /saved broker state is invalid/);
  }
  await h.service.submit({ reviewId: review.reviewId, confirm: true });
  const submitted = h.service.exportState();
  submitted.batches[0].orders[0].refId = randomUUID();
  assert.throws(() => harness({ initialReviews: submitted.reviews, initialBatches: submitted.batches }), /saved broker state is invalid/);
});

test('balances can read a non-agentic account without quotes or holdings and preserve unavailable fields', async () => {
  const h = harness({ tool: async (name, args, context) => {
    if (name === 'get_portfolio') return { data: { buying_power: null, cash: '125.42', total_value: '9876.54', currency: 'USD' } };
    if (name === 'get_equity_quotes' || name === 'get_equity_positions') throw new Error('Market data unavailable.');
    return context.defaultTool(name, args);
  } });
  h.state.accounts[0].agentic_allowed = false;
  const result = await h.service.balances({ accountNumber: 'ACCOUNT-1234' });
  assert.deepEqual(result, {
    buyingPower: null, cashBuyingPower: null, cashBalance: 125.42, totalValue: 9876.54,
    currency: 'USD', accountLabel: 'Basket account ••••1234', asOf: '2027-01-15T08:00:00.000Z',
  });
  assert.deepEqual(h.calls.map(call => call.name), ['get_accounts', 'get_portfolio']);
  await assert.rejects(h.service.review(buyInput()), /not available for trading/);
  assert.equal(h.places().length, 0);
});

test('missing and invalid buying power remain null for display and cannot authorize a buy', async () => {
  for (const invalid of [null, undefined, '', ' ', 'NaN', false, true, [], {}]) {
    const h = harness({ state: { buyingPower: invalid, cashBuyingPower: invalid } });
    const snapshot = await h.service.snapshot({ accountNumber: 'ACCOUNT-1234', symbols: ['AAPL'] });
    assert.equal(snapshot.buyingPower, null);
    assert.equal(snapshot.cashBuyingPower, null);
    assert.equal(snapshot.cashBalance, null);
    assert.equal(snapshot.totalValue, null);
    await assert.rejects(h.service.review(buyInput()), /buying power.*unavailable/);
    assert.equal(h.calls.filter(call => call.name === 'review_equity_order').length, 0);
    assert.equal(h.places().length, 0);
  }
});

test('unavailable buying power does not prevent holdings-based sell review and submission', async () => {
  const h = harness({ state: { positions: [position()] }, tool: async (name, args, context) => name === 'get_portfolio'
    ? { data: { buying_power: null, currency: 'USD', cash: null, total_value: '1000.00' } }
    : context.defaultTool(name, args) });
  const review = await h.service.review(sellInput());
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(batch.orders[0].state, 'queued');
  assert.equal(h.places().length, 1);
});

test('private exact account binding never appears in public batch responses and last-four collisions are rejected', async () => {
  const h = harness({ tool: async (name, args, context) => {
    if (name === 'get_equity_orders') return { data: { orders: [{
      id: args.order_id, symbol: 'AAPL', side: 'buy', state: 'queued', cumulative_quantity: '0', average_price: null,
    }] } };
    return context.defaultTool(name, args);
  } });
  const review = await h.service.review(buyInput({ items: [{ symbol: 'AAPL', weight: 100 }] }));
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.service.exportState().batches[0].accountNumber, 'ACCOUNT-1234');
  h.state.accounts.push({ ...h.state.accounts[0], account_number: 'OTHER-1234', is_default: false });
  await assert.rejects(h.service.refresh({ batchId: batch.batchId, accountNumber: 'OTHER-1234' }), /Select the account used/);
  assert.equal(h.calls.filter(call => call.name === 'get_equity_orders').length, 0);
  const publicResults = [
    batch,
    await h.service.submit({ reviewId: review.reviewId, confirm: true }),
    h.service.history().batches[0],
    await h.service.refresh({ batchId: batch.batchId, accountNumber: 'ACCOUNT-1234' }),
    await h.service.acknowledge({ batchId: batch.batchId, confirm: true }),
  ];
  for (const result of publicResults) {
    assert.equal(Object.hasOwn(result, 'accountNumber'), false);
    assert.equal(JSON.stringify(result).includes('ACCOUNT-1234'), false);
  }
});

test('legacy batches require an unambiguous private saved review before automatic refresh', async () => {
  const h = harness();
  const review = await h.service.review(buyInput({ items: [{ symbol: 'AAPL', weight: 100 }] }));
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  const old = h.service.exportState(); delete old.batches[0].accountNumber;
  const withoutReview = harness({ initialBatches: old.batches });
  await assert.rejects(withoutReview.service.refresh({ batchId: batch.batchId, accountNumber: 'ACCOUNT-1234' }), /older batch.*no verified account binding/);
  assert.equal(withoutReview.calls.length, 0);
  const withReview = harness({ initialBatches: old.batches, initialReviews: old.reviews, tool: async (name, args, context) => name === 'get_equity_orders'
    ? { data: { orders: [{ id: args.order_id, symbol: 'AAPL', side: 'buy', state: 'queued', cumulative_quantity: '0', average_price: null }] } }
    : context.defaultTool(name, args) });
  await withReview.service.refresh({ batchId: batch.batchId, accountNumber: 'ACCOUNT-1234' });
  assert.equal(withReview.service.exportState().batches[0].accountNumber, 'ACCOUNT-1234');
});

test('a review that expires after the first order is sent still completes the confirmed batch', async () => {
  let h;
  h = harness({ tool: async (name, args, context) => {
    const result = await context.defaultTool(name, args);
    if (name === 'place_equity_order' && context.calls.filter(call => call.name === name).length === 1) h.advance(180_000);
    return result;
  } });
  const review = await h.service.review(buyInput({ items: ['AAPL', 'MSFT', 'NVDA', 'VOO'].map(symbol => ({ symbol, weight: 25 })) }));
  h.advance(160_000);
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 4);
  assert.deepEqual(batch.orders.map(row => row.state), ['queued', 'queued', 'queued', 'queued']);
  assert.equal(batch.stopped, false);
  assert.equal(batch.stopReason, undefined);
  // Later orders keep their fresh funds check even after the review time has passed.
  let h2;
  h2 = harness({ tool: async (name, args, context) => {
    const result = await context.defaultTool(name, args);
    if (name === 'place_equity_order') { h2.advance(180_000); context.state.buyingPower = '10.00'; context.state.cashBuyingPower = '10.00'; }
    return result;
  } });
  const review2 = await h2.service.review(buyInput());
  const batch2 = await h2.service.submit({ reviewId: review2.reviewId, confirm: true });
  assert.deepEqual(batch2.orders.map(row => row.state), ['queued', 'not_sent']);
  assert.match(batch2.orders[1].error, /Buying power changed/);
});

test('review expiry during the durable pre-dispatch checkpoint prevents the order', async () => {
  let h;
  h = harness({ async persist(snapshot) {
    if (snapshot[0]?.orders[0]?.state === 'submitting') h.advance(180_001);
  } });
  const review = await h.service.review(buyInput());
  const batch = await h.service.submit({ reviewId: review.reviewId, confirm: true });
  assert.equal(h.places().length, 0);
  assert.deepEqual(batch.orders.map(row => row.state), ['not_sent', 'not_sent']);
  assert.deepEqual(h.journals.at(-1)[0].orders.map(row => row.state), ['not_sent', 'not_sent']);
  assert.equal(batch.needsReconciliation, false);
  assert.match(batch.message, /expired while saving/);
});
