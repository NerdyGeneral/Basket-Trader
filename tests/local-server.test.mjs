import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { APP_VERSION } from '../lib/app-version.mjs';

async function waitForExit(child, timeout = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode, signal: child.signalCode };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Local server failed to exit within the test deadline.')); }, timeout);
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

async function assertPortClosed() {
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: 4179 });
    socket.once('connect', () => { socket.destroy(); reject(new Error('The local server port is still listening.')); });
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
  });
}

test('local HTTP server requires its session, exact Host and same-origin explicit submission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'basket-http-test-'));
  await mkdir(join(root, 'local', 'web'), { recursive: true });
  await cp(new URL('../lib/', import.meta.url), join(root, 'lib'), { recursive: true });
  for (const name of ['server.mjs', 'broker-service.mjs', 'connection-session.mjs', 'robinhood-mcp.mjs', 'network-diagnostics.mjs', 'shutdown.mjs']) {
    await cp(new URL(`../local/${name}`, import.meta.url), join(root, 'local', name));
  }
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'local', 'web', 'index.html'), '<!doctype html><title>Basket Studio</title>');
  const child = spawn(process.execPath, ['--experimental-strip-types', 'local/server.mjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Local test server did not become ready.')), 10_000);
      child.stdout.on('data', data => { output += data.toString(); if (output.includes('Basket Studio is running')) { clearTimeout(timer); resolve(); } });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Local test server exited before readiness (${code}).`)); });
    });
    const origin = 'http://127.0.0.1:4179';
    const page = await fetch(origin);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Basket Studio/);
    const setCookie = page.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = setCookie.split(';')[0];
    assert.equal((await fetch(`${origin}/api/broker/status`)).status, 401);
    const status = await fetch(`${origin}/api/broker/status`, { headers: { Cookie: cookie } });
    assert.equal(status.status, 200);
    const { instanceId, ...statusBody } = await status.json();
    assert.match(instanceId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(statusBody, { liveAvailable: true, connected: false, hosted: false,
      authorizationPending: false, authorizationExpired: false, authorizationExpiresAt: null, connectionStage: 'not_started', appVersion: APP_VERSION,
      application: 'basket-studio', localShutdownAvailable: true, shuttingDown: false });
    assert.equal(status.headers.get('access-control-allow-origin'), null);
    // A second launcher must not claim to have started this release or direct
    // the user back to an older process occupying the fixed callback port.
    const duplicate = spawnSync(process.execPath, ['--experimental-strip-types', 'local/server.mjs'], {
      cwd: root, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /did not start because port 4179 is already in use/);
    assert.match(duplicate.stderr, /stop-windows\.cmd/);
    assert.doesNotMatch(duplicate.stdout, /Basket Studio is running/);
    // Fetch normalizes Host; use HTTP's real wire header to test DNS-rebinding protection.
    const hostileHostStatus = await new Promise((resolve, reject) => {
      const req = request(`${origin}/api/broker/status`, { headers: { Host: 'attacker.example', Cookie: cookie } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(hostileHostStatus, 403);
    const hostile = await fetch(`${origin}/api/broker/submit`, { method: 'POST', headers: { Cookie: cookie, Origin: 'https://attacker.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true, reviewId: '00000000-0000-4000-8000-000000000000' }) });
    assert.equal(hostile.status, 403);
    const noConfirmation = await fetch(`${origin}/api/broker/submit`, { method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: false }) });
    assert.equal(noConfirmation.status, 400);
    assert.match((await noConfirmation.json()).error, /explicitly confirm/);
    assert.equal((await fetch(`${origin}/api/broker/submit`, { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await fetch(`${origin}/local/robinhood-mcp.mjs`)).status, 404);
    const history = await fetch(`${origin}/api/broker/history`, { headers: { Cookie: cookie } });
    assert.deepEqual(await history.json(), { batches: [], latestBatchId: null });
    // A failed/cancelled callback must return to the UI without retaining codes
    // or state in the URL, and ambiguous callbacks never reach the provider.
    for (const query of ['state=first&state=second&code=fixture', 'code=fixture&error=access_denied', 'iss=first&iss=second&error=access_denied']) {
      const callback = await fetch(`${origin}/oauth/callback?${query}`, { redirect: 'manual' });
      assert.equal(callback.status, 303);
      assert.equal(callback.headers.get('location'), '/?connection_error=state_mismatch');
      assert.equal(await callback.text(), '');
    }
    const noPending = await fetch(`${origin}/oauth/callback?error=access_denied&state=fixture`, { redirect: 'manual' });
    assert.equal(noPending.status, 303);
    assert.equal(noPending.headers.get('location'), '/?connection_error=expired');
    // Stop is a private, explicitly confirmed operation and cannot target a
    // restarted instance by accident. None of these requests stops the server.
    assert.equal((await fetch(`${origin}/api/broker/shutdown`, { headers: { Cookie: cookie } })).status, 404);
    for (const [headers, input, expected] of [
      [{ Origin: origin }, { confirm: true }, 401],
      [{ Cookie: 'basket_session=wrong', Origin: origin }, { confirm: true }, 401],
      [{ Cookie: cookie, Origin: 'https://attacker.example' }, { confirm: true }, 403],
      [{ Cookie: cookie, Origin: origin, 'Sec-Fetch-Site': 'cross-site' }, { confirm: true }, 403],
      [{ Cookie: cookie, Origin: origin }, {}, 400],
      [{ Cookie: cookie, Origin: origin }, { confirm: 'true' }, 400],
      [{ Cookie: cookie, Origin: origin }, { confirm: true, expectedInstanceId: 'a-different-instance' }, 409],
    ]) {
      const denied = await fetch(`${origin}/api/broker/shutdown`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      assert.equal(denied.status, expected);
      await denied.arrayBuffer();
    }
    const hostileStop = await new Promise((resolve, reject) => {
      const req = request(`${origin}/api/broker/shutdown`, { method: 'POST', headers: { Host: 'attacker.example', Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end('{"confirm":true}');
    });
    assert.equal(hostileStop, 403);
    assert.equal((await fetch(`${origin}/api/broker/status`, { headers: { Cookie: cookie } })).status, 200);
    const exited = waitForExit(child);
    const stopped = await fetch(`${origin}/api/broker/shutdown`, {
      method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, expectedInstanceId: instanceId }),
    });
    assert.equal(stopped.status, 202);
    assert.equal((await stopped.json()).shuttingDown, true);
    assert.equal(stopped.headers.get('connection'), 'close');
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.match(output, /OAuth callback: http:\/\/127\.0\.0\.1:4179\/oauth\/callback/);
    assert.match(output, /Callback not completed \(state_mismatch\)/);
    assert.match(output, /Callback not completed \(expired\)/);
    assert.doesNotMatch(output, /code=fixture|state=fixture|state=first/);
    await assertPortClosed();
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await waitForExit(child); }
    await rm(root, { recursive: true, force: true });
  }
});

test('invalid nested journal data keeps the local interface open and blocks trading without replacing records', async (t) => {
  for (const [label, journal] of [
    ['invalid saved order', { version: 1, batches: [{}] }],
    ['invalid basket ownership', { version: 1, batches: [], basketBook: { version: 999 } }],
  ]) {
    await t.test(label, async () => {
      const root = await mkdtemp(join(tmpdir(), 'basket-journal-test-'));
      let child;
      try {
        await mkdir(join(root, 'local', 'data'), { recursive: true });
        await mkdir(join(root, 'local', 'web'), { recursive: true });
        await cp(new URL('../lib/', import.meta.url), join(root, 'lib'), { recursive: true });
        for (const name of ['server.mjs', 'broker-service.mjs', 'connection-session.mjs', 'robinhood-mcp.mjs', 'network-diagnostics.mjs', 'shutdown.mjs']) {
          await cp(new URL(`../local/${name}`, import.meta.url), join(root, 'local', name));
        }
        await writeFile(join(root, 'package.json'), '{"type":"module"}');
        await writeFile(join(root, 'local', 'web', 'index.html'), '<!doctype html><title>Basket Studio</title>');
        const journalPath = join(root, 'local', 'data', 'order-journal.json');
        const original = JSON.stringify(journal);
        await writeFile(journalPath, original);
        child = spawn(process.execPath, ['--experimental-strip-types', 'local/server.mjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Local recovery server did not become ready.')), 10_000);
          child.stdout.on('data', data => {
            output += data.toString();
            if (output.includes('Basket Studio is running')) { clearTimeout(timer); resolve(); }
          });
          child.once('error', error => { clearTimeout(timer); reject(error); });
          child.once('exit', code => { clearTimeout(timer); reject(new Error(`Local recovery server exited before readiness (${code}).`)); });
        });
        const origin = 'http://127.0.0.1:4179';
        const page = await fetch(origin);
        assert.equal(page.status, 200);
        assert.match(await page.text(), /Basket Studio/);
        const cookie = page.headers.get('set-cookie').split(';')[0];
        const status = await (await fetch(`${origin}/api/broker/status`, { headers: { Cookie: cookie } })).json();
        assert.equal(status.liveAvailable, false);
        assert.equal(status.connected, false);
        assert.match(status.error, /Trading is disabled.*Preserve local\/data\/order-journal\.json/);
        // A new sign-in must also stop before discovery/registration; otherwise
        // an empty fallback service could hide unresolved previous orders.
        for (const action of ['connect', 'review', 'submit']) {
          const response = await fetch(`${origin}/api/broker/${action}`, {
            method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: '{}',
          });
          assert.equal(response.status, 503);
          assert.match((await response.json()).error, /Trading is disabled/);
        }
        assert.equal(await readFile(journalPath, 'utf8'), original);
      } finally {
        if (child && child.exitCode === null) {
          child.kill('SIGTERM');
          await waitForExit(child);
        }
        // Shutdown must also leave a malformed journal untouched.
        if (child) assert.equal(await readFile(join(root, 'local', 'data', 'order-journal.json'), 'utf8'), JSON.stringify(journal));
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test('console stops close incomplete requests and preserve saved baskets through restart', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'basket-shutdown-test-'));
  await mkdir(join(root, 'local', 'web'), { recursive: true });
  await cp(new URL('../lib/', import.meta.url), join(root, 'lib'), { recursive: true });
  for (const name of ['server.mjs', 'broker-service.mjs', 'connection-session.mjs', 'robinhood-mcp.mjs', 'network-diagnostics.mjs', 'shutdown.mjs']) {
    await cp(new URL(`../local/${name}`, import.meta.url), join(root, 'local', name));
  }
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'local', 'web', 'index.html'), '<!doctype html><title>Basket Studio</title>');
  const origin = 'http://127.0.0.1:4179';
  let saved;
  try {
    // Node's child.kill(SIGINT/SIGTERM) forcibly terminates Windows processes;
    // it does not simulate console Ctrl+C. Test graceful stdin/API shutdown on
    // Windows and retain the real signal-handler checks on POSIX platforms.
    // https://nodejs.org/api/process.html#signal-events
    for (const action of ['SIGTERM', 'SIGINT', 'stdin']) await t.test(action, {
      skip: process.platform === 'win32' && action !== 'stdin'
        ? 'Windows child.kill cannot deliver a graceful console signal; stdin and HTTP shutdown remain covered.' : false,
    }, async () => {
      const child = spawn(process.execPath, ['--experimental-strip-types', 'local/server.mjs'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
      let held;
      try {
        let output = '';
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Shutdown fixture server did not start.')), 10_000);
          child.stdout.on('data', data => { output += data.toString(); if (output.includes('Basket Studio is running')) { clearTimeout(timer); resolve(); } });
          child.once('error', error => { clearTimeout(timer); reject(error); });
          child.once('exit', code => { clearTimeout(timer); reject(new Error(`Shutdown fixture exited early (${code}).`)); });
        });
        const page = await fetch(origin);
        await page.text();
        const cookie = page.headers.get('set-cookie').split(';')[0];
        const baskets = await (await fetch(`${origin}/api/broker/baskets`, { headers: { Cookie: cookie } })).json();
        if (!saved) {
          const response = await fetch(`${origin}/api/broker/baskets`, {
            method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ operation: 'save', expectedRevision: baskets.revision, basket: { id: 'saved-shutdown-test', name: 'Saved shutdown fixture', items: [{ symbol: 'AAPL', weight: 100 }] } }),
          });
          assert.equal(response.status, 200, await response.text());
          saved = JSON.parse(await readFile(join(root, 'local', 'data', 'order-journal.json'), 'utf8'));
        } else assert.equal(baskets.baskets.find(row => row.id === 'saved-shutdown-test')?.name, 'Saved shutdown fixture');
        held = createConnection({ host: '127.0.0.1', port: 4179 });
        held.on('error', () => {});
        await new Promise(resolve => held.once('connect', resolve));
        // An admitted request waiting for the rest of its body must not pin the
        // process until HTTP's much longer request timeout expires.
        const bodyRequested = new Promise(resolve => held.once('data', data => resolve(data.toString())));
        held.write(`POST /api/broker/baskets HTTP/1.1\r\nHost: 127.0.0.1:4179\r\nCookie: ${cookie}\r\nOrigin: ${origin}\r\nExpect: 100-continue\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{`);
        assert.match(await bodyRequested, /100 Continue/);
        const exited = waitForExit(child);
        if (action === 'stdin') child.stdin.write('q\n'); else child.kill(action);
        assert.deepEqual(await exited, { code: 0, signal: null });
        await assertPortClosed();
        assert.deepEqual(JSON.parse(await readFile(join(root, 'local', 'data', 'order-journal.json'), 'utf8')), saved);
      } finally {
        held?.destroy();
        if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await waitForExit(child); }
      }
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
