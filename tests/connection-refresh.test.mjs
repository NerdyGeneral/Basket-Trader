import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizationFailed, BrokerRequestError, connectionCallbackMessage, refreshBrokerConnection } from '../lib/connection-refresh.mjs';
import { RobinhoodMCP } from '../local/robinhood-mcp.mjs';

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function screen(request) {
  const state = { status: { connected: true, liveAvailable: true }, accounts: [{ account_number: 'old-account' }], selectedAccount: 'old-account', balances: { buyingPower: 1000 }, snapshot: {}, review: {}, error: null };
  let revision = 0;
  return {
    state,
    replaceConnection() { revision += 1; state.status = { connected: true }; state.accounts = [{ account_number: 'new-account' }]; },
    refresh() {
      const started = revision;
      return refreshBrokerConnection({ request, isCurrent: () => revision === started,
        onStatus: value => { state.status = value; }, onAccounts: value => { state.accounts = value; },
        onClear: () => { revision += 1; state.accounts = []; state.selectedAccount = ''; state.balances = null; state.snapshot = null; state.review = null; },
        onError: error => { state.error = error.message; } });
    },
  };
}
function assertCleared(state) {
  assert.deepEqual(state.accounts, []);
  assert.equal(state.selectedAccount, '');
  assert.equal(state.balances, null);
  assert.equal(state.snapshot, null);
  assert.equal(state.review, null);
}

test('disconnected status clears a previously selected account and its verified financial context', async () => {
  const paths = [];
  const ui = screen(async path => { paths.push(path); return { connected: false, authorizationPending: true }; });
  await ui.refresh();
  assertCleared(ui.state);
  assert.equal(ui.state.status.connected, false);
  assert.equal(ui.state.status.authorizationPending, true);
  assert.deepEqual(paths, ['status']);
});

test('authorization rejected while loading accounts cannot leave the saved-authorization indicator true', async () => {
  const ui = screen(async path => {
    if (path === 'status') return { connected: true, liveAvailable: true };
    throw new BrokerRequestError('Authorization expired.', { status: 403, code: 'AUTH_REQUIRED' });
  });
  await ui.refresh();
  assertCleared(ui.state);
  assert.equal(ui.state.status.connected, false);
  assert.equal(ui.state.error, 'Authorization expired.');
});

test('a failed status read clears stale verification and account values', async () => {
  const ui = screen(async () => { throw new Error('Connection unavailable.'); });
  await ui.refresh();
  assertCleared(ui.state);
  assert.equal(ui.state.status.connected, false);
});

test('an account-list failure clears account context without declaring a valid OAuth authorization revoked', async () => {
  const ui = screen(async path => {
    if (path === 'status') return { connected: true };
    throw new BrokerRequestError('Accounts unavailable.', { status: 502, code: 'BROKER_HTTP' });
  });
  await ui.refresh();
  assertCleared(ui.state);
  assert.equal(ui.state.status.connected, true);
});

test('a status response from before a new connection cannot replace its state or load its accounts', async () => {
  const old = deferred(); const paths = [];
  const ui = screen(path => { paths.push(path); return old.promise; });
  const pending = ui.refresh();
  ui.replaceConnection();
  old.resolve({ connected: false });
  assert.equal(await pending, null);
  assert.equal(ui.state.status.connected, true);
  assert.deepEqual(ui.state.accounts, [{ account_number: 'new-account' }]);
  assert.deepEqual(paths, ['status']);
});

test('an older account-list result cannot restore the previous selected connection', async () => {
  const old = deferred(), started = deferred();
  const ui = screen(async path => { if (path === 'status') return { connected: true }; started.resolve(); return old.promise; });
  const pending = ui.refresh(); await started.promise;
  ui.replaceConnection(); old.resolve({ accounts: [{ account_number: 'old-account' }] });
  assert.equal(await pending, null);
  assert.deepEqual(ui.state.accounts, [{ account_number: 'new-account' }]);
});

test('an older authorization failure cannot disconnect a newer connection', async () => {
  const old = deferred(), started = deferred();
  const ui = screen(async path => { if (path === 'status') return { connected: true }; started.resolve(); return old.promise; });
  const pending = ui.refresh(); await started.promise;
  ui.replaceConnection(); old.reject(new BrokerRequestError('Old token expired.', { status: 401, code: 'AUTH_REQUIRED' }));
  assert.equal(await pending, null);
  assert.equal(ui.state.status.connected, true);
  assert.equal(ui.state.error, null);
});

test('origin and CSRF failures do not falsely label OAuth as revoked', () => {
  assert.equal(authorizationFailed(new BrokerRequestError('Invalid origin.', { status: 403, code: 'INVALID_ORIGIN' })), false);
  assert.equal(authorizationFailed(new BrokerRequestError('Invalid CSRF.', { status: 403, code: 'INVALID_CSRF' })), false);
  assert.equal(authorizationFailed(new BrokerRequestError('Expired session.', { status: 401 })), true);
});

test('callback notices use fixed public text for expected and unrecognized return labels', () => {
  assert.match(connectionCallbackMessage('cancelled'), /canceled/);
  assert.match(connectionCallbackMessage('expired'), /expired/);
  assert.match(connectionCallbackMessage('state_mismatch'), /could not be verified/);
  assert.match(connectionCallbackMessage('sign_in_required'), /Sign in to your workspace/);
  assert.match(connectionCallbackMessage('busy'), /already in progress/);
  assert.match(connectionCallbackMessage('token_exchange_network'), /authorization service.*diagnose-windows\.cmd/);
  assert.match(connectionCallbackMessage('token_exchange_http'), /authorization service reported an HTTP error/);
  assert.match(connectionCallbackMessage('token_exchange_failed'), /authorization exchange could not be completed safely/);
  assert.match(connectionCallbackMessage('mcp_setup_failed'), /could not finish setting up the trading connection/);
  const fallback = connectionCallbackMessage('connection_failed');
  for (const value of ['__proto__', 'constructor', '<script>private code</script>', 'private-token']) {
    assert.equal(connectionCallbackMessage(value), fallback);
  }
  assert.equal(connectionCallbackMessage(null), '');
  assert.equal(connectionCallbackMessage(''), '');
});

test('a real transport refresh rejection clears the displayed authorization and old account values', async () => {
  const endpoint = 'https://agent.robinhood.com/mcp/trading';
  const resource = 'https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading';
  const metadata = 'https://agent.robinhood.com/.well-known/oauth-authorization-server/mcp/trading';
  const register = 'https://agent.robinhood.com/oauth/trading/register';
  const token = 'https://api.robinhood.com/oauth2/token/';
  const baseUrl = 'http://127.0.0.1:4179';
  const json = (value, status = 200) => Response.json(value, { status });
  let now = 1_800_000_000_000, tokenCalls = 0;
  const client = new RobinhoodMCP({ baseUrl, now: () => now, fetchImpl: async (url, init = {}) => {
    if (url === resource) return json({ resource: endpoint, authorization_servers: [endpoint], scopes_supported: ['internal'] });
    if (url === metadata) return json({ issuer: endpoint, authorization_endpoint: 'https://robinhood.com/oauth', token_endpoint: token, registration_endpoint: register, code_challenge_methods_supported: ['S256'], response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'], grant_types_supported: ['authorization_code', 'refresh_token'] });
    if (url === register) return json({ client_id: 'fixture-client', token_endpoint_auth_method: 'none', redirect_uris: [`${baseUrl}/oauth/callback`] }, 201);
    if (url === token) {
      tokenCalls += 1;
      if (tokenCalls === 1) return json({ access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token', token_type: 'Bearer', expires_in: 60 });
      assert.equal(new URLSearchParams(init.body).get('grant_type'), 'refresh_token');
      return json({ error: 'invalid_grant' }, 400);
    }
    assert.equal(url, endpoint, 'all provider traffic stays inside this fixture');
    if (!new Headers(init.headers).has('Authorization')) return new Response(null, { status: 401, headers: { 'WWW-Authenticate': `Bearer resource_metadata="${resource}"` } });
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    assert.equal(body.method, 'tools/list', 'account tools must not run after refresh rejection');
    return json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'get_accounts', inputSchema: { type: 'object', properties: {} } }] } });
  } });
  const link = new URL((await client.beginAuth()).authorizationUrl);
  await client.completeAuth({ code: 'fixture-authorization-code', state: link.searchParams.get('state') });
  now += 35_000;
  const ui = screen(async path => {
    if (path === 'status') return { connected: client.connected(), liveAvailable: true };
    try { await client.prepareForRequest(); }
    catch (error) { throw new BrokerRequestError(error.message, { status: error.status, code: error.code }); }
    return { accounts: [] };
  });
  await ui.refresh();
  assert.equal(client.connected(), false);
  assert.equal(client.exportState().tokens, null);
  assertCleared(ui.state);
  assert.equal(ui.state.status.connected, false);
  assert.equal(tokenCalls, 2);
});
