import test from 'node:test';
import assert from 'node:assert/strict';
import { oauthCallbackArguments, oauthCallbackResult } from '../lib/oauth-callback.mjs';
import { callbackDiagnostic } from '../local/network-diagnostics.mjs';

const origin = 'https://basket.example';
test('callback parsing passes success and provider-error fields unchanged to the shared validator', () => {
  assert.deepEqual(oauthCallbackArguments(`${origin}/oauth/callback?code=fixture-code&state=fixture-state&iss=https%3A%2F%2Fagent.robinhood.com%2Fmcp%2Ftrading`, origin),
    { code: 'fixture-code', state: 'fixture-state', iss: 'https://agent.robinhood.com/mcp/trading', error: null });
  assert.deepEqual(oauthCallbackArguments(`${origin}/oauth/callback?error=access_denied&state=fixture-state`, origin),
    { code: null, state: 'fixture-state', iss: null, error: 'access_denied' });
});
test('both callback routes reject duplicate, contradictory and wrong-origin inputs before credential validation', () => {
  for (const query of ['code=one&code=two', 'state=one&state=two', 'iss=one&iss=two', 'error=one&error=two', 'code=one&error=access_denied']) {
    assert.throws(() => oauthCallbackArguments(`${origin}/oauth/callback?${query}`, origin), { code: 'STATE_MISMATCH' });
  }
  assert.throws(() => oauthCallbackArguments('https://other.example/oauth/callback?code=fixture', origin), { code: 'STATE_MISMATCH' });
});
test('callback redirects only contain fixed public labels, never provider error text or credentials', () => {
  assert.equal(oauthCallbackResult({ code: 'AUTH_CANCELLED' }), 'cancelled');
  assert.equal(oauthCallbackResult({ code: 'AUTH_NOT_PENDING' }), 'expired');
  assert.equal(oauthCallbackResult({ code: 'ISSUER_MISMATCH' }), 'state_mismatch');
  assert.equal(oauthCallbackResult({ code: 'CONNECTION_BUSY' }), 'busy');
  assert.equal(oauthCallbackResult({ code: 'private-secret', message: 'private-code' }), 'connection_failed');
});

test('only the exact callback target without credentials or fragments is accepted', () => {
  for (const url of [`${origin}/elsewhere?code=x`, `${origin}/oauth/callback#fragment`, 'https://user:password@basket.example/oauth/callback?code=x']) {
    assert.throws(() => oauthCallbackArguments(url, origin), { code: 'STATE_MISMATCH' });
  }
});

test('callback diagnostics accept only known stages and fixed reason/status values', () => {
  const malicious = { callbackStage: 'private-stage', code: 'NETWORK', transportReason: 'private-token', status: '400 private-code', message: 'private-provider-error' };
  assert.equal(callbackDiagnostic(malicious), null);
  assert.equal(oauthCallbackResult(malicious), 'connection_failed');
  for (const callbackStage of ['token_exchange', 'mcp_setup']) {
    for (const code of ['NETWORK', 'TIMEOUT', 'BROKER_HTTP', 'private-code']) {
      const error = { ...malicious, callbackStage, code };
      const diagnostic = callbackDiagnostic(error);
      assert.match(diagnostic, /failed:/);
      assert.doesNotMatch(diagnostic, /private/);
      assert.doesNotMatch(oauthCallbackResult(error), /private/);
    }
  }
  assert.equal(callbackDiagnostic({ callbackStage: 'token_exchange', code: 'BROKER_HTTP', status: 502 }), 'Robinhood authorization exchange failed: HTTP 502.');
  assert.equal(oauthCallbackResult({ callbackStage: 'token_exchange', code: 'INVALID_TOKEN' }), 'token_exchange_failed');
  assert.equal(oauthCallbackResult({ callbackStage: 'mcp_setup', code: 'AUTH_REQUIRED' }), 'mcp_setup_failed');
});
