export class BrokerRequestError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'BrokerRequestError';
    this.status = status;
    this.code = code;
  }
}

const DEFAULT_CALLBACK_MESSAGE = 'Robinhood did not complete authorization. Open the connection troubleshooting guide below before trying another sign-in.';
const CALLBACK_MESSAGES = new Map([
  ['cancelled', "Robinhood connection was canceled. You can connect again when you're ready."],
  ['expired', 'This connection link expired. Start a new Robinhood connection.'],
  ['state_mismatch', 'The connection could not be verified. Start a new Robinhood connection.'],
  ['sign_in_required', 'Sign in to your workspace, then connect Robinhood again.'],
  ['connection_failed', DEFAULT_CALLBACK_MESSAGE],
  ['token_exchange_network', 'Robinhood returned to Basket Studio, but the app could not reach its authorization service to finish connecting. Check the local server window for the connection error and run diagnose-windows.cmd.'],
  ['token_exchange_http', 'Robinhood returned to Basket Studio, but its authorization service reported an HTTP error. The local server window shows the status. Start a fresh connection; if it happens again, share that diagnostic message.'],
  ['token_exchange_failed', 'Robinhood returned to Basket Studio, but the authorization exchange could not be completed safely. Check the local server window for the failed step before starting a fresh connection.'],
  ['mcp_setup_failed', 'Robinhood returned an authorization, but Basket Studio could not finish setting up the trading connection. Check the local server window for the setup error. No account verification has completed.'],
  ['busy', 'Another connection is already in progress. Please wait a moment and try again.'],
]);

/** Fixed public text for the one-use callback result; never echo URL input. */
export function connectionCallbackMessage(result) {
  if (typeof result !== 'string' || !result) return '';
  return CALLBACK_MESSAGES.get(result) ?? DEFAULT_CALLBACK_MESSAGE;
}

export function authorizationFailed(error) {
  return error?.status === 401 || ['AUTH_REQUIRED', 'AUTH_EXPIRED', 'NOT_CONNECTED', 'SIGN_IN_REQUIRED'].includes(error?.code);
}

export function disconnectedStatus(status = {}) {
  return { ...status, connected: false, authorizationPending: false, authorizationExpired: false,
    authorizationExpiresAt: null, connectionStage: 'not_started' };
}

/** Read status and accounts as one guarded refresh. Never publish an older request's result. */
export async function refreshBrokerConnection({ request, isCurrent, onStatus, onAccounts, onClear, onError }) {
  let status;
  try {
    status = await request('status');
    if (!isCurrent()) return null;
    if (!status.connected) {
      onClear();
      onStatus(status);
      if (status.error) onError(new Error(status.error));
      return status;
    }
    const result = await request('accounts', undefined, isCurrent);
    if (!isCurrent()) return null;
    if (!Array.isArray(result.accounts)) throw new Error('The server returned an invalid account list. Refresh the connection to try again.');
    onStatus(status);
    onAccounts(result.accounts);
    return status;
  } catch (error) {
    if (!isCurrent()) return null;
    // Once verification fails, previously loaded balances and account selections
    // cannot remain presented as the current, verified connection.
    onClear();
    onStatus(!status || authorizationFailed(error) ? disconnectedStatus(status) : status);
    onError(error);
    return null;
  }
}
