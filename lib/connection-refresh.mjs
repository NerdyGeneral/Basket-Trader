export class BrokerRequestError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'BrokerRequestError';
    this.status = status;
    this.code = code;
  }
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
