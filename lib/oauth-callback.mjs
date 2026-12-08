/** Decode one unambiguous callback. Credential/state validation belongs to completeAuth. */
export function oauthCallbackArguments(value, origin) {
  const url = value instanceof URL ? value : new URL(value);
  const fields = ['code', 'state', 'iss', 'error'];
  if (url.origin !== origin || url.pathname !== '/oauth/callback' || url.username || url.password || url.hash || fields.some(key => url.searchParams.getAll(key).length > 1) ||
      (url.searchParams.has('code') && url.searchParams.has('error'))) {
    const error = new Error('The sign-in callback could not be verified. Start a new connection.');
    error.code = 'STATE_MISMATCH';
    error.status = 400;
    throw error;
  }
  return Object.fromEntries(fields.map(key => [key, url.searchParams.get(key)]));
}

/** Only fixed, non-sensitive result labels may be included in a return URL. */
export function oauthCallbackResult(error) {
  switch (error?.code) {
    case 'AUTH_CANCELLED': return 'cancelled';
    case 'AUTH_EXPIRED':
    case 'AUTH_NOT_PENDING': return 'expired';
    case 'STATE_MISMATCH':
    case 'ISSUER_MISMATCH': return 'state_mismatch';
    case 'CONNECTION_BUSY': return 'busy';
    default:
      if (error?.callbackStage === 'token_exchange') {
        if (error.code === 'NETWORK' || error.code === 'TIMEOUT') return 'token_exchange_network';
        if (error.code === 'BROKER_HTTP') return 'token_exchange_http';
        return 'token_exchange_failed';
      }
      if (error?.callbackStage === 'mcp_setup') return 'mcp_setup_failed';
      return 'connection_failed';
  }
}
