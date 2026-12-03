import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BrokerService } from '../local/broker-service.mjs';
import { LocalConnectionSession } from '../local/connection-session.mjs';

function fixture() {
  const now = () => 1_800_000_000_000;
  const account = { account_number: 'FIXTURE-LOCAL', brokerage_account_type: 'individual', agentic_allowed: true, state: 'active', type: 'cash', is_default: true };
  const quote = { has_traded: true, state: 'active', ask_price: '100', bid_price: '100', last_trade_price: '100', venue_last_trade_time: new Date(now()).toISOString() };
  let ready = true, tokens = { expiresAt: now() + 3600_000, refreshToken: 'fixture-refresh' }, prepareCount = 0, placed = 0, connectionCalls = 0;
  const journal = [];
  const mcp = {
    beginShutdown() {},
    connected: () => ready && !!tokens,
    exportState: () => ({ tokens, auth: null }),
    async beginAuth() { connectionCalls += 1; ready = false; tokens = null; return { authorizationUrl: 'https://robinhood.com/oauth?fixture=local' }; },
    async disconnect() { connectionCalls += 1; ready = false; tokens = null; },
    async prepareForRequest() { prepareCount += 1; if (tokens) ready = true; },
    async callTool(name, args) {
      switch (name) {
        case 'get_accounts': return { data: { accounts: [account] } };
        case 'get_portfolio': return { data: { buying_power: { buying_power: '1000', unleveraged_buying_power: '1000', display_currency: 'USD' } } };
        case 'get_equity_positions': return { data: { positions: [], next: '' } };
        case 'get_equity_quotes': return { data: { results: args.symbols.map(symbol => ({ symbol, quote: { ...quote, symbol } })) } };
        case 'get_equity_tradability': return { data: { results: args.symbols.map(symbol => ({ symbol, tradeable: true, state: 'active', fractional_tradability: 'tradable' })) } };
        case 'review_equity_order': return { data: { ...args, quote_data: { ...quote, symbol: args.symbol }, market_data_disclosure: 'Fixture quote.', order_checks: {} } };
        case 'place_equity_order': placed += 1; return { data: { order: { id: randomUUID(), symbol: args.symbol, side: args.side, state: 'queued', cumulative_quantity: '0', average_price: null } } };
        default: throw new Error(`Unexpected fixture tool: ${name}`);
      }
    },
  };
  const service = new BrokerService({ mcp, now, persistState: async state => { journal.push(structuredClone(state)); } });
  const connection = new LocalConnectionSession({ mcp, service, now });
  return { mcp, service, connection, journal, prepareCount: () => prepareCount, placed: () => placed, connectionCalls: () => connectionCalls,
    expireSession() { ready = false; }, authorize() { ready = true; tokens = { expiresAt: now() + 3600_000, refreshToken: 'fixture-refresh' }; } };
}
const buy = { accountNumber: 'FIXTURE-LOCAL', action: 'buy', useMargin: false, budget: 100, items: [{ symbol: 'AAPL', weight: 100 }] };

test('local reauthorization invalidates old unsubmitted reviews before changing credentials', async () => {
  const f = fixture();
  const review = await f.connection.run('review', buy);
  await f.connection.run('connect');
  assert.equal(f.service.reviews.get(review.reviewId).state, 'invalidated');
  assert.equal(f.journal.at(-1).reviews.find(row => row.reviewId === review.reviewId).state, 'invalidated');
  f.authorize();
  await assert.rejects(f.connection.run('submit', { reviewId: review.reviewId, confirm: true }), /already being submitted/);
  assert.equal(f.placed(), 0);
});

test('local disconnect invalidates reviews without deleting their record', async () => {
  const f = fixture();
  const review = await f.connection.run('review', buy);
  await f.connection.run('disconnect');
  assert.equal(f.service.reviews.get(review.reviewId).state, 'invalidated');
  assert.equal(f.connection.status().connected, false);
  assert.equal(f.placed(), 0);
});

test('local requests restore an expired MCP session with valid OAuth before checking account access', async () => {
  const f = fixture(); f.expireSession();
  assert.equal(f.mcp.connected(), false);
  assert.equal(f.connection.status().connected, true);
  const accounts = await f.connection.run('accounts');
  assert.equal(accounts[0].account_number, 'FIXTURE-LOCAL');
  assert.equal(f.prepareCount(), 1);
  assert.equal(f.connectionCalls(), 0);
  assert.equal(f.placed(), 0);
});

test('local connection changes cannot interleave with an active account request', async () => {
  const f = fixture(); let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  f.service.accounts = async () => { started(); await blocked; return []; };
  const request = f.connection.run('accounts'); await entered;
  await assert.rejects(f.connection.run('connect'), { code: 'CONNECTION_BUSY', status: 409 });
  assert.equal(f.connectionCalls(), 0);
  release(); await request;
  await f.connection.run('connect');
  assert.equal(f.connectionCalls(), 1);
});

test('local shutdown freezes callbacks and new actions while draining the admitted operation', async () => {
  const f = fixture();
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.service.accounts = async () => { entered(); await blocked; return ['completed']; };
  const active = f.connection.run('accounts');
  await started;
  f.connection.beginShutdown();
  let drained = false;
  const draining = f.connection.drain().then(() => { drained = true; });
  for (const action of ['accounts', 'connect', 'disconnect', 'callback', 'editBaskets', 'submit']) {
    await assert.rejects(f.connection.run(action), { code: 'LOCAL_SHUTDOWN', status: 503 });
  }
  assert.equal(drained, false);
  release();
  assert.deepEqual(await active, ['completed']);
  await draining;
  assert.equal(drained, true);
  assert.equal(f.connectionCalls(), 0, 'shutdown does not invalidate a dispatched result by disconnecting early');
});

test('a matching OAuth callback waits for a finishing local edit instead of being lost', async () => {
  const f = fixture();
  let release, entered, completed = 0;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.mcp.exportState = () => ({ tokens: null, auth: { state: 'fixture-state', expiresAt: 1_800_000_060_000 } });
  f.mcp.completeAuth = async input => { assert.equal(input.state, 'fixture-state'); completed++; };
  f.service.editBaskets = async () => { entered(); await blocked; return {}; };
  const edit = f.connection.run('editBaskets'); await started;
  const callback = f.connection.run('callback', { state: 'fixture-state', code: 'fixture-code' });
  await assert.rejects(f.connection.run('callback', { state: 'wrong' }), { code: 'CONNECTION_BUSY' });
  await assert.rejects(f.connection.run('callback', { state: 'fixture-state' }), { code: 'CONNECTION_BUSY' });
  assert.equal(completed, 0);
  release(); await edit; await callback;
  assert.equal(completed, 1);
});

test('shutdown during a queued OAuth callback does not exchange the code', async () => {
  const f = fixture(); let release, entered, completed = 0;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.mcp.exportState = () => ({ tokens: null, auth: { state: 'fixture-state', expiresAt: 1_800_000_060_000 } });
  f.mcp.completeAuth = async () => { completed++; };
  f.service.editBaskets = async () => { entered(); await blocked; return {}; };
  const edit = f.connection.run('editBaskets'); await started;
  const callback = f.connection.run('callback', { state: 'fixture-state', code: 'fixture-code' });
  const rejected = assert.rejects(callback, { code: 'LOCAL_SHUTDOWN' });
  f.connection.beginShutdown(); release(); await edit; await rejected;
  assert.equal(completed, 0);
});
