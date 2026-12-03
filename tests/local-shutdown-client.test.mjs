import assert from 'node:assert/strict';
import test from 'node:test';
import { requestLocalShutdown, waitForLocalShutdown } from '../lib/local-shutdown.mjs';

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
const fast = { intervalMs: 1, requestTimeoutMs: 4, timeoutMs: 40 };

test('shutdown uses a confirmed same-origin request and waits for listener refusal', async () => {
  const calls = [];
  let accepted = false;
  const result = await requestLocalShutdown({ ...fast, instanceId: 'original', onAccepted: () => { accepted = true; },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (calls.length === 1) return reply({ shuttingDown: true }, 202);
      assert.equal(accepted, true);
      if (calls.length === 2) return reply({ application: 'basket-studio', instanceId: 'original', shuttingDown: true });
      throw new TypeError('fetch failed');
    },
  });
  assert.deepEqual(result, { stopped: true, restarted: false });
  assert.equal(calls.length, 4);
  assert.equal(calls[0].url, '/api/broker/shutdown');
  assert.equal(calls[0].options.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(calls[0].options.body), { confirm: true, expectedInstanceId: 'original' });
});

test('HTTP errors, timeouts, and one refused request never report a successful stop', async () => {
  let reads = 0;
  await assert.rejects(waitForLocalShutdown({ ...fast, fetchImpl: async () => {
    reads += 1;
    if (reads % 3 === 1) throw new TypeError('temporary failure');
    if (reads % 3 === 2) return reply({ error: 'busy' }, 503);
    return new Promise(() => {});
  } }), /could not confirm/);
});

test('an old server points the user to the Windows stop utility', async () => {
  let accepted = false;
  await assert.rejects(requestLocalShutdown({ fetchImpl: async () => reply({ error: 'not found' }, 404), onAccepted: () => { accepted = true; } }), /older copy/);
  assert.equal(accepted, false);
});

test('a status response with a hanging body cannot keep the stop check pending forever', async () => {
  await assert.rejects(waitForLocalShutdown({ ...fast, fetchImpl: async () => ({ ok: true, json: () => new Promise(() => {}) }) }), /could not confirm/);
});

test('rejected confirmation or invalid acceptance never starts completion polling', async () => {
  for (const response of [reply({ error: 'Session invalid' }, 403), reply({ shuttingDown: false }, 202), reply({ shuttingDown: true }, 200)]) {
    let calls = 0;
    await assert.rejects(requestLocalShutdown({ fetchImpl: async () => { calls += 1; return response; } }));
    assert.equal(calls, 1);
  }
});

test('a restarted process is reported separately instead of stopping the new session', async () => {
  const result = await waitForLocalShutdown({ ...fast, instanceId: 'original', fetchImpl: async () => reply({ application: 'basket-studio', instanceId: 'new' }) });
  assert.deepEqual(result, { stopped: true, restarted: true });
});
