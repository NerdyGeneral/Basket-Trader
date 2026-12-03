import { AppError } from './broker-service.mjs';

const SERVICE_ACTIONS = new Set(['accounts', 'balances', 'snapshot', 'performance', 'editBaskets', 'basketSnapshot',
  'assignBasket', 'reconcileBaskets', 'analytics', 'cashFlow', 'review', 'submit', 'refresh', 'acknowledge']);

/** Match the hosted request lease for the single local process, including callbacks. */
export class LocalConnectionSession {
  constructor({ mcp, service, now = Date.now }) {
    this.mcp = mcp;
    this.service = service;
    this.now = now;
    this.running = false;
    this.shuttingDown = false;
    this.idle = Promise.resolve();
    this.callbackWaiting = false;
  }

  /** Freeze new work without invalidating the result of a dispatched order. */
  beginShutdown() {
    this.shuttingDown = true;
    this.service.beginShutdown();
    this.mcp.beginShutdown();
  }

  drain() { return this.idle; }

  async run(action, input = {}) {
    if (this.shuttingDown) {
      const error = new AppError('Basket Studio is shutting down. Restart the local app before making another request.', 503);
      error.code = 'LOCAL_SHUTDOWN';
      throw error;
    }
    // The browser's one-use OAuth callback must not be discarded just because
    // a local basket edit or read is finishing. Only a matching pending state
    // may wait, at most once and for a bounded period. completeAuth still
    // validates the state, issuer, expiry and generation before token exchange.
    if (action === 'callback' && this.running && !this.callbackWaiting) {
      const pending = this.mcp.exportState().auth;
      if (pending && typeof input.state === 'string' && input.state === pending.state && pending.expiresAt > this.now()) {
        this.callbackWaiting = true;
        let timer;
        try {
          await Promise.race([this.idle, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
        } finally { clearTimeout(timer); this.callbackWaiting = false; }
        if (this.shuttingDown) {
          const error = new AppError('Basket Studio is shutting down. Restart the local app before making another request.', 503);
          error.code = 'LOCAL_SHUTDOWN'; throw error;
        }
      }
    }
    if (this.running || this.service.busy) {
      const error = new AppError('Another account refresh or basket request is still running. Wait for it to finish, then try again.', 409);
      error.code = 'CONNECTION_BUSY';
      throw error;
    }
    this.running = true;
    let release;
    this.idle = new Promise(resolve => { release = resolve; });
    try {
      if (action === 'connect' || action === 'disconnect') {
        for (const review of this.service.reviews.values()) if (!review.batchId) review.state = 'invalidated';
        await this.service.saveJournal();
        if (action === 'connect') return await this.mcp.beginAuth();
        await this.mcp.disconnect();
        return { connected: false };
      }
      if (action === 'callback') return await this.mcp.completeAuth(input);
      if (!SERVICE_ACTIONS.has(action)) throw new AppError('Unknown endpoint.', 404);
      if (action !== 'acknowledge' && action !== 'editBaskets') await this.mcp.prepareForRequest();
      return await this.service[action](input);
    } finally { this.running = false; release(); }
  }

  status(liveAvailable = true) {
    const saved = this.mcp.exportState();
    const resumable = !!saved.tokens && (saved.tokens.expiresAt === null || saved.tokens.expiresAt > this.now() || !!saved.tokens.refreshToken);
    const connected = this.mcp.connected() || resumable;
    const authorizationPending = !connected && !!saved.auth && saved.auth.expiresAt > this.now();
    const authorizationExpired = !connected && !!saved.auth && saved.auth.expiresAt <= this.now();
    return { liveAvailable, connected, hosted: false, authorizationPending, authorizationExpired,
      authorizationExpiresAt: saved.auth ? new Date(saved.auth.expiresAt).toISOString() : null,
      connectionStage: connected ? 'authorized' : authorizationPending ? 'awaiting_robinhood' : authorizationExpired ? 'expired' : 'not_started' };
  }
}
