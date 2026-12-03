import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizationFailed, BrokerRequestError, refreshBrokerConnection } from '../lib/connection-refresh.mjs';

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
