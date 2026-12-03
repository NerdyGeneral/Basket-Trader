import { request } from 'node:http';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stopLegacyWindows } from './legacy-windows-stop.mjs';

export const LOCAL_ORIGIN = 'http://127.0.0.1:4179';
const LEGACY_VERSION = '2026.11.11.1';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export class StopError extends Error {
  constructor(message, code = 'STOP_FAILED') {
    super(message);
    this.name = 'StopError';
    this.code = code;
  }
}

function loopbackOrigin(origin) {
  const url = new URL(origin);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new StopError('The stop helper only supports an explicit local loopback address.', 'INVALID_ORIGIN');
  }
  return url.origin;
}

function localRequest(origin, path, { method = 'GET', headers = {}, body, timeoutMs = 3_000 } = {}) {
  return new Promise((resolveRequest, reject) => {
    const req = request(`${origin}${path}`, {
      method,
      // A new, direct local socket avoids proxy settings and leaves no helper
      // keep-alive connection behind while the server is closing.
      agent: false,
      headers: { Connection: 'close', ...headers },
    }, response => {
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > 2 * 1024 * 1024) {
          req.destroy(new StopError('The local server returned an unexpected response.', 'INVALID_RESPONSE'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        clearTimeout(timer);
        resolveRequest({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') });
      });
      response.on('error', error => { clearTimeout(timer); reject(error); });
    });
    const timer = setTimeout(() => req.destroy(new StopError('The local server did not respond in time. It has not been confirmed stopped.', 'REQUEST_TIMEOUT')), timeoutMs);
    req.on('error', error => { clearTimeout(timer); reject(error); });
    req.end(body);
  });
}

function jsonResponse(response) {
  if (response.status !== 200 || !String(response.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    throw new StopError('The program on this port did not identify itself as Basket Studio. Nothing was stopped.', 'UNKNOWN_SERVER');
  }
  try {
    const value = JSON.parse(response.body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new StopError('The program on this port returned an invalid identity. Nothing was stopped.', 'UNKNOWN_SERVER');
  }
}

export function isLegacyStatus(status) {
  return status?.appVersion === LEGACY_VERSION && status.hosted === false &&
    status.localShutdownAvailable === undefined && status.application === undefined &&
    typeof status.liveAvailable === 'boolean' && typeof status.connected === 'boolean' &&
    typeof status.authorizationPending === 'boolean' && typeof status.authorizationExpired === 'boolean' &&
    typeof status.connectionStage === 'string' &&
    (status.authorizationExpiresAt === null || typeof status.authorizationExpiresAt === 'string');
}

function isCurrentStatus(status) {
  return status?.application === 'basket-studio' && status.hosted === false &&
    status.localShutdownAvailable === true && typeof status.appVersion === 'string' &&
    UUID.test(status.instanceId) && typeof status.shuttingDown === 'boolean';
}

export function listenerIsClosed(origin, timeoutMs = 750) {
  const url = new URL(loopbackOrigin(origin));
  return new Promise(resolveProbe => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    let settled = false;
    const finish = closed => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(closed);
    };
    socket.once('connect', () => finish(false));
    // Only an explicit refusal proves that the local listening socket is gone.
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'));
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}

async function waitForClosedListener(origin, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await listenerIsClosed(origin)) return;
    await new Promise(resolveDelay => setTimeout(resolveDelay, Math.min(150, Math.max(1, deadline - Date.now()))));
  } while (Date.now() < deadline);
  throw new StopError('Basket Studio has not been confirmed stopped: port 4179 is still accepting connections. Do not restart it yet. Check the server window for an error.', 'STILL_RUNNING');
}

/** Stop only the local Basket Studio instance whose authenticated identity was read. */
export async function stopLocalServer({
  origin = LOCAL_ORIGIN,
  shutdownTimeoutMs = 45_000,
  requestTimeoutMs = 3_000,
  platform = process.platform,
  legacyStop = stopLegacyWindows,
  onProgress = () => {},
} = {}) {
  origin = loopbackOrigin(origin);
  let page;
  try {
    page = await localRequest(origin, '/', { timeoutMs: requestTimeoutMs });
  } catch (error) {
    if (error.code === 'ECONNREFUSED') return { stopped: true, alreadyStopped: true, legacy: false };
    throw error;
  }
  const cookies = page.headers['set-cookie'] || [];
  const cookie = cookies.map(value => value.split(';')[0]).find(value => /^basket_session=[a-f0-9]{64}$/.test(value));
  if (page.status !== 200 || !cookie || !page.body.includes('Basket Studio')) {
    throw new StopError('The program on port 4179 did not identify itself as Basket Studio. Nothing was stopped.', 'UNKNOWN_SERVER');
  }
  const readStatus = async () => jsonResponse(await localRequest(origin, '/api/broker/status', { headers: { Cookie: cookie }, timeoutMs: requestTimeoutMs }));
  const status = await readStatus();
  if (isCurrentStatus(status)) {
    onProgress('Stopping Basket Studio. Waiting for any current request and saved records to finish...');
    if (status.shuttingDown) {
      await waitForClosedListener(origin, shutdownTimeoutMs);
      return { stopped: true, alreadyStopped: false, legacy: false };
    }
    const body = JSON.stringify({ confirm: true, expectedInstanceId: status.instanceId });
    const response = await localRequest(origin, '/api/broker/shutdown', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      body,
      timeoutMs: requestTimeoutMs,
    });
    if (response.status !== 202) {
      throw new StopError('Basket Studio did not accept the shutdown request. It has not been confirmed stopped; try its Shut down local app button.', 'SHUTDOWN_REJECTED');
    }
    let acknowledgement;
    try { acknowledgement = JSON.parse(response.body); } catch { /* Rejected below. */ }
    if (acknowledgement?.shuttingDown !== true) throw new StopError('Basket Studio returned an invalid shutdown acknowledgement. It has not been confirmed stopped.', 'SHUTDOWN_REJECTED');
    await waitForClosedListener(origin, shutdownTimeoutMs);
    return { stopped: true, alreadyStopped: false, legacy: false };
  }
  if (isLegacyStatus(status)) {
    if (platform !== 'win32' || origin !== LOCAL_ORIGIN) {
      throw new StopError('This older Basket Studio version has no shutdown endpoint. Stop its original server process, then start the updated version.', 'LEGACY_UNSUPPORTED');
    }
    onProgress('The older Basket Studio version has no shutdown endpoint. Verifying its exact Windows process before a forced stop. Orders already submitted to Robinhood are not cancelled.');
    try {
      await legacyStop({ verifyServer: async () => {
        if (!isLegacyStatus(await readStatus())) throw new StopError('The running server changed during verification. Nothing was stopped.', 'SERVER_CHANGED');
      } });
    } catch (error) {
      throw new StopError(error.message || 'The old server could not be safely stopped.', 'LEGACY_STOP_FAILED');
    }
    await waitForClosedListener(origin, shutdownTimeoutMs);
    return { stopped: true, alreadyStopped: false, legacy: true };
  }
  throw new StopError('This server could not be verified as a supported local Basket Studio version. Nothing was stopped.', 'UNKNOWN_SERVER');
}

export async function main() {
  try {
    if (process.argv.length > 2) throw new StopError('Usage: node local/stop.mjs (no additional arguments).', 'INVALID_ARGUMENTS');
    const result = await stopLocalServer({ onProgress: message => console.log(message) });
    console.log(result.alreadyStopped
      ? 'Basket Studio is already stopped. Its local port 4179 is closed.'
      : result.legacy
        ? 'The verified older Basket Studio process was force-stopped. Its local port 4179 is closed.'
        : 'Basket Studio has stopped. Its local port 4179 is closed.');
    console.log('Orders already sent to Robinhood are not cancelled by stopping this app.');
    console.log('Your saved baskets and order journal have not been deleted.');
    if (result.legacy) console.log('If the older start window still says "Press any key to continue", you can close it. The server process is stopped.');
    return 0;
  } catch (error) {
    console.error(error instanceof StopError ? error.message : 'The stop helper could not complete. Check that the app was fully extracted and that you are using the same Windows account that started it.');
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await main();
}
