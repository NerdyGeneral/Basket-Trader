// Shutdown deliberately bypasses the broker request queue: a slow balance read
// must not prevent the user from asking the local process to stop.
class RequestTimeout extends Error {}

/** @typedef {{instanceId?: string, fetchImpl?: typeof globalThis.fetch, timeoutMs?: number, requestTimeoutMs?: number, intervalMs?: number}} ShutdownOptions */

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchImpl(url, { ...options, signal: controller.signal });
        let body;
        try { body = await response.json(); } catch { body = null; }
        return { response, body };
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new RequestTimeout('The local server did not respond in time.'));
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A timeout or HTTP error is not proof that the listener has closed.
 * @param {ShutdownOptions} options
 */
export async function waitForLocalShutdown({
  instanceId,
  fetchImpl = globalThis.fetch,
  timeoutMs = 45_000,
  requestTimeoutMs = 2_000,
  intervalMs = 350,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  let refused = 0;
  while (Date.now() < deadline) {
    try {
      const { response, body: status } = await fetchWithTimeout(fetchImpl, '/api/broker/status', {
        cache: 'no-store', credentials: 'same-origin',
      }, Math.min(requestTimeoutMs, Math.max(1, deadline - Date.now())));
      refused = 0;
      if (response.ok) {
        if (instanceId && status?.application === 'basket-studio'
          && typeof status.instanceId === 'string' && status.instanceId !== instanceId) {
          return { stopped: true, restarted: true };
        }
      }
    } catch (error) {
      // Browser fetch reports a refused/unreachable loopback connection as a
      // TypeError. Two consecutive failures avoid declaring success on one blip.
      if (error instanceof TypeError) {
        refused += 1;
        if (refused >= 2) return { stopped: true, restarted: false };
      } else {
        refused = 0;
      }
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('Shutdown was requested, but this tab could not confirm that the local server stopped. Run stop-windows.cmd from the extracted app folder, then check again.');
}

/** @param {ShutdownOptions & {onAccepted?: () => void}} options */
export async function requestLocalShutdown({
  instanceId, fetchImpl = globalThis.fetch, onAccepted = () => {}, ...pollOptions
} = {}) {
  let response, result;
  try {
    ({ response, body: result } = await fetchWithTimeout(fetchImpl, '/api/broker/shutdown', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, ...(instanceId ? { expectedInstanceId: instanceId } : {}) }),
    }, 5_000));
  } catch {
    throw new Error('The shutdown request could not be confirmed. Run stop-windows.cmd from the extracted app folder to check and stop the server.');
  }
  if (response.status === 404) {
    throw new Error('This running copy does not support in-app shutdown. Run stop-windows.cmd from the latest Windows download to stop the older copy.');
  }
  if (response.status !== 202 || result?.shuttingDown !== true) {
    throw new Error(typeof result?.error === 'string' ? result.error : 'The local server did not accept the shutdown request. Reload the app and try again, or run stop-windows.cmd.');
  }
  onAccepted();
  return waitForLocalShutdown({ instanceId, fetchImpl, ...pollOptions });
}
