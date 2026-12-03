/** Local-only lifecycle. Never abort a dispatched order merely to close a tab. */
export class LocalShutdown {
  constructor({ server, connection, flushJournal, disconnect, closeInput = () => {},
    exit = code => process.exit(code), log = message => console.log(message),
    warn = message => console.error(message), timeoutMs = 35_000 }) {
    Object.assign(this, { server, connection, flushJournal, disconnect, closeInput, exit, log, warn, timeoutMs });
    this.stopping = false;
    this.finished = false;
    this.sockets = new Set();
    this.responses = new Set();
    server.on('connection', socket => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
  }

  trackResponse(response) {
    if (response.writableFinished || response.destroyed) return Promise.resolve();
    const finished = new Promise(resolve => {
      const done = () => {
        response.off('finish', done);
        response.off('close', done);
        resolve();
      };
      response.once('finish', done);
      response.once('close', done);
    });
    this.responses.add(finished);
    finished.then(() => this.responses.delete(finished));
    return finished;
  }

  start({ response } = {}) {
    if (this.stopping) return this.completion;
    this.stopping = true;
    // The response barrier lets the browser receive 202 before sockets close.
    if (response) this.trackResponse(response);
    this.connection.beginShutdown();
    this.log('Stopping Basket Studio. Waiting for active work and saved records…');
    // A hung provider, disk operation, or client socket must not keep localhost
    // alive indefinitely. An order is durably marked submitting BEFORE dispatch;
    // restart treats any unfinished entry as unknown and never resubmits it.
    this.deadline = setTimeout(() => this.force(), this.timeoutMs);
    this.completion = this.finish();
    return this.completion;
  }

  async finish() {
    try {
      await this.connection.drain();
      await this.flushJournal();
      await this.disconnect();
      // Only fully admitted work is tracked. An unfinished request body or raw
      // keep-alive connection cannot indefinitely delay a graceful stop.
      await Promise.all([...this.responses]);
      if (this.finished) return;
      this.closeInput();
      const closed = new Promise((resolve, reject) => {
        this.server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
      });
      this.closeSockets();
      await closed;
      if (this.finished) return;
      this.finished = true;
      clearTimeout(this.deadline);
      this.log('Basket Studio stopped. The local server is off.');
      this.exit(0);
    } catch {
      this.force('Basket Studio could not finish saving during shutdown. Keep local/data/order-journal.json and check Robinhood Activity before another trade.');
    }
  }

  closeSockets() {
    this.server.closeAllConnections?.();
    for (const socket of this.sockets) socket.destroy();
  }

  force(message = 'Shutdown reached its time limit. The previous durable order journal is preserved; check Robinhood Activity before another trade.') {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.deadline);
    this.warn(message);
    // disconnect clears credentials synchronously. Do not start a new journal
    // write here: the deadline must remain bounded, including on a failing disk.
    try { Promise.resolve(this.disconnect()).catch(() => {}); } catch {}
    this.closeInput();
    this.server.close(() => {});
    this.closeSockets();
    this.exit(1);
  }
}
