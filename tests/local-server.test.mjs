import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { APP_VERSION } from '../lib/app-version.mjs';

test('local HTTP server requires its session, exact Host and same-origin explicit submission', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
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
    assert.deepEqual(await status.json(), { liveAvailable: true, connected: false, hosted: false,
      authorizationPending: false, authorizationExpired: false, authorizationExpiresAt: null, connectionStage: 'not_started', appVersion: APP_VERSION });
    assert.equal(status.headers.get('access-control-allow-origin'), null);
    // A second launcher must not claim to have started this release or direct
    // the user back to an older process occupying the fixed callback port.
    const duplicate = spawnSync(process.execPath, ['--experimental-strip-types', 'local/server.mjs'], {
      cwd: root, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /did not start because port 4179 is already in use/);
    assert.match(duplicate.stderr, /Close the terminal for the older running copy/);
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
  } finally {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    if (child.exitCode === null) await exited;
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
        for (const name of ['server.mjs', 'broker-service.mjs', 'connection-session.mjs', 'robinhood-mcp.mjs']) {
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
          const exited = new Promise(resolve => child.once('exit', resolve));
          child.kill('SIGTERM');
          await exited;
        }
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
