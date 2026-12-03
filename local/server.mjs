import http from 'node:http';
import { readFile, open, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join, resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { RobinhoodMCP } from './robinhood-mcp.mjs';
import { BrokerService, AppError } from './broker-service.mjs';
import { LocalConnectionSession } from './connection-session.mjs';
import { oauthCallbackArguments, oauthCallbackResult } from '../lib/oauth-callback.mjs';
import { APP_VERSION } from '../lib/app-version.mjs';

const directory = dirname(fileURLToPath(import.meta.url));
const webRoot = join(directory, 'web');
const dataRoot = join(directory, 'data');
const journalPath = join(dataRoot, 'order-journal.json');
const port = 4179;
const origin = `http://127.0.0.1:${port}`;
const session = randomBytes(32).toString('hex');
const cookie = `basket_session=${session}; HttpOnly; SameSite=Strict; Path=/`;
const mcp = new RobinhoodMCP({ baseUrl: origin });
const journalFailureMessage = 'The local order journal could not be read. Trading is disabled. Preserve local/data/order-journal.json and review your Robinhood Activity before repairing the journal.';
let journalError = '';
let initialBatches = [];
let initialPerformanceHistory = {};
let initialBasketBook;
let initialAnalyticsState;
try {
  const raw = await readFile(journalPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed.version !== 1 || !Array.isArray(parsed.batches)) throw new Error('Invalid journal');
  initialBatches = parsed.batches;
  initialPerformanceHistory = parsed.performanceHistory ?? {};
  initialBasketBook = parsed.basketBook;
  initialAnalyticsState = parsed.analyticsState;
} catch (error) {
  if (error.code !== 'ENOENT') journalError = journalFailureMessage;
}
await mkdir(dataRoot, { recursive: true, mode: 0o700 });
let journalQueue = Promise.resolve();
const persistState = (state) => {
    if (journalError) throw new AppError(journalError, 503);
    // Local OAuth is intentionally memory-only, so unsubmitted reviews are not
    // restored after a restart. Account observations persist with the journal.
    const snapshot = JSON.stringify({ version: 1, batches: state.batches, performanceHistory: state.performanceHistory, basketBook: state.basketBook, analyticsState: state.analyticsState }, null, 2);
    const write = journalQueue.then(async () => {
      const temp = `${journalPath}.${randomBytes(6).toString('hex')}.tmp`;
      const handle = await open(temp, 'wx', 0o600);
      try { await handle.writeFile(snapshot); await handle.sync(); } finally { await handle.close(); }
      await rename(temp, journalPath);
    });
    journalQueue = write.catch(() => {});
    return write;
};
// The local journal is a file on this computer, so basket records get far more
// room than the default. Reviews must name the newest batch the page has shown.
const localOptions = { requireSeenBatch: true, basketStateBytes: 4_000_000 };
let service;
try {
  service = new BrokerService({ mcp, persistState, initialBatches, initialPerformanceHistory, initialBasketBook, initialAnalyticsState, ...localOptions });
} catch {
  // Valid JSON can still contain invalid saved orders or basket ownership.
  // Keep the interface available for the recovery message, but never replace
  // the original journal or allow a fresh trading session over missing history.
  journalError = journalFailureMessage;
  service = new BrokerService({ mcp, persistState, ...localOptions });
}
const connection = new LocalConnectionSession({ mcp, service });

function baseHeaders() {
  return {
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://*.robinhood.com",
  };
}
function send(res, status, value, extra = {}) {
  res.writeHead(status, { ...baseHeaders(), 'Content-Type': 'application/json; charset=utf-8', ...extra });
  res.end(JSON.stringify(value));
}
function authenticated(req) {
  const supplied = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('basket_session='))?.slice(15) || '';
  const a = Buffer.from(supplied), b = Buffer.from(session);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function body(req) {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new AppError('Send a JSON request.', 415);
  let size = 0, chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new AppError('Request too large.', 413);
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new AppError('Invalid JSON request.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AppError('Expected an object.');
  return data;
}
function safeError(error) {
  // Tokens are kept in the MCP class and never interpolated into server errors or logs.
  return { error: error instanceof Error ? error.message : 'The request could not be completed.', ...(typeof error.code === 'string' ? { code: error.code } : {}), ...(error.details !== undefined ? { details: error.details } : {}) };
}
const server = http.createServer(async (req, res) => {
  // Exact Host + Origin validation blocks DNS rebinding and cross-site requests.
  if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 403, { error: 'Open the app using its 127.0.0.1 address.' });
  try {
    const url = new URL(req.url || '/', origin);
    if (url.origin !== origin) return send(res, 403, { error: 'Open the app using its 127.0.0.1 address.' });
    if (url.pathname === '/oauth/callback' && req.method === 'GET') {
      try {
        await connection.run('callback', oauthCallbackArguments(url, origin));
        res.writeHead(303, { ...baseHeaders(), 'Set-Cookie': cookie, Location: '/?connected=1' });
      } catch (error) {
        res.writeHead(303, { ...baseHeaders(), Location: `/?connection_error=${oauthCallbackResult(error)}` });
      }
      res.end(); return;
    }
    if (url.pathname.startsWith('/api/')) {
      if (!authenticated(req)) return send(res, 401, { error: 'Open or refresh the local app to start your session.' });
      if (req.method === 'POST') {
        if (req.headers.origin !== origin || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return send(res, 403, { error: 'Cross-site requests are blocked.' });
        const input = await body(req);
        if (url.pathname === '/api/broker/connect') {
          return send(res, 200, await connection.run('connect'));
        }
        if (url.pathname === '/api/broker/disconnect') {
          return send(res, 200, await connection.run('disconnect'));
        }
        if (url.pathname === '/api/broker/balances') return send(res, 200, await connection.run('balances', input));
        if (url.pathname === '/api/broker/snapshot') return send(res, 200, await connection.run('snapshot', input));
        if (url.pathname === '/api/broker/performance') return send(res, 200, await connection.run('performance', input));
        if (url.pathname === '/api/broker/baskets') return send(res, 200, await connection.run('editBaskets', input));
        if (url.pathname === '/api/broker/basket-snapshot') return send(res, 200, await connection.run('basketSnapshot', input));
        if (url.pathname === '/api/broker/basket-assign') return send(res, 200, await connection.run('assignBasket', input));
        if (url.pathname === '/api/broker/basket-reconcile') return send(res, 200, await connection.run('reconcileBaskets', input));
        if (url.pathname === '/api/broker/analytics') return send(res, 200, await connection.run('analytics', input));
        if (url.pathname === '/api/broker/cash-flow') return send(res, 200, await connection.run('cashFlow', input));
        if (url.pathname === '/api/broker/review') {
          if (journalError) throw new AppError(journalError, 503);
          return send(res, 200, await connection.run('review', input));
        }
        if (url.pathname === '/api/broker/submit') {
          if (journalError) throw new AppError(journalError, 503);
          return send(res, 200, await connection.run('submit', input));
        }
        if (url.pathname === '/api/broker/refresh') return send(res, 200, await connection.run('refresh', input));
        if (url.pathname === '/api/broker/acknowledge') return send(res, 200, await connection.run('acknowledge', input));
      }
      if (req.method === 'GET') {
        if (url.pathname === '/api/broker/status') {
          return send(res, 200, { ...connection.status(!journalError), appVersion: APP_VERSION, ...(journalError ? { error: journalError } : {}) });
        }
        if (url.pathname === '/api/broker/accounts') return send(res, 200, { accounts: await connection.run('accounts') });
        if (url.pathname === '/api/broker/history') return send(res, 200, service.history());
        if (url.pathname === '/api/broker/baskets') return send(res, 200, service.basketList());
      }
      return send(res, 404, { error: 'Unknown endpoint.' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'Invalid path.' }); }
    const file = resolve(webRoot, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!file.startsWith(`${webRoot}${sep}`)) return send(res, 404, { error: 'Not found.' });
    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' }[extname(file)];
    if (!mime) return send(res, 404, { error: 'Not found.' });
    try {
      const meta = await stat(file);
      if (!meta.isFile() || meta.size > 10 * 1024 * 1024) return send(res, 404, { error: 'Not found.' });
      const data = await readFile(file);
      res.writeHead(200, { ...baseHeaders(), 'Content-Type': mime, ...(pathname === '/' ? { 'Set-Cookie': cookie } : {}) });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) { if (error.code === 'ENOENT') return send(res, 404, { error: 'App files are missing. Extract the entire ZIP before starting.' }); throw error; }
  } catch (error) {
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
    send(res, status, safeError(error));
  }
});
server.headersTimeout = 10_000;
server.requestTimeout = 180_000;
server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? `Basket Studio ${APP_VERSION} did not start because port ${port} is already in use. Close the terminal for the older running copy, then run this launcher again. A browser tab at ${origin} may still show the older copy until you restart it.` : 'The local server could not start.');
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Basket Studio is running at ${origin}`);
  console.log(`Version ${APP_VERSION}`);
  console.log('Keep this window open. Closing it disconnects Robinhood and clears sign-in tokens.');
  if (journalError) console.error(journalError);
  if (process.argv.includes('--open')) {
    const [command, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', origin]] : process.platform === 'darwin' ? ['open', [origin]] : ['xdg-open', [origin]];
    const child = spawn(command, args, { stdio: 'ignore', detached: true }); child.on('error', () => {}); child.unref();
  }
});
function shutdown() { mcp.disconnect(); server.close(); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
