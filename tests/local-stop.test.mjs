import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stopLocalServer, listenerIsClosed, isLegacyStatus } from '../local/stop.mjs';
import { legacyCommandMatches, legacyAppRoot, verifyLegacyCandidate, verifyLegacyFiles, legacyTerminationCommand, stopLegacyWindows } from '../local/legacy-windows-stop.mjs';

const cookie = `basket_session=${'a'.repeat(64)}`;
const identity = {
  application: 'basket-studio', hosted: false, localShutdownAvailable: true,
  appVersion: '2026.11.11.2', instanceId: '7de47dbc-e3af-4b73-837b-ebecf192121c', shuttingDown: false,
};
const legacyStatus = {
  liveAvailable: true, connected: false, hosted: false,
  authorizationPending: false, authorizationExpired: false, authorizationExpiresAt: null,
  connectionStage: 'not_started', appVersion: '2026.11.11.1',
};

async function fixture(t, options = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    if (req.url === '/') {
      if (options.stallRoot) return;
      res.writeHead(200, { 'Content-Type': 'text/html', ...(options.noCookie ? {} : { 'Set-Cookie': `${cookie}; HttpOnly; SameSite=Strict; Path=/` }) });
      res.end('<!doctype html><title>Basket Studio</title>');
    } else if (req.url === '/api/broker/status') {
      res.writeHead(options.statusCode || 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(options.identity || identity));
    } else if (req.url === '/api/broker/shutdown') {
      res.writeHead(options.postStatus || 202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(options.postBody || { shuttingDown: true }));
      if (options.closeOnPost) setTimeout(() => { server.close(); server.closeAllConnections(); }, options.closeDelay ?? 15);
    } else {
      res.writeHead(404); res.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { server, calls, origin: `http://127.0.0.1:${server.address().port}` };
}

test('stop helper authenticates, confirms the same app instance, then verifies its listener closed', async t => {
  const { origin, calls } = await fixture(t, { closeOnPost: true, closeDelay: 70 });
  const progress = [];
  const result = await stopLocalServer({ origin, onProgress: message => progress.push(message) });
  assert.deepEqual(result, { stopped: true, alreadyStopped: false, legacy: false });
  assert.equal(await listenerIsClosed(origin), true);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].headers.cookie, cookie);
  const shutdown = calls[2];
  assert.equal(shutdown.path, '/api/broker/shutdown');
  assert.equal(shutdown.method, 'POST');
  assert.equal(shutdown.headers.origin, origin);
  assert.equal(shutdown.headers.cookie, cookie);
  assert.equal(shutdown.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(shutdown.body), { confirm: true, expectedInstanceId: identity.instanceId });
  assert.match(progress[0], /Waiting/);
});

test('already closed local listener is an idempotent successful stop', async t => {
  const { origin, server } = await fixture(t);
  await new Promise(resolve => server.close(resolve));
  assert.deepEqual(await stopLocalServer({ origin }), { stopped: true, alreadyStopped: true, legacy: false });
});

test('a second stop waits for an already draining verified instance without another mutation', async t => {
  const { origin, server, calls } = await fixture(t, { identity: { ...identity, shuttingDown: true } });
  const timer = setTimeout(() => { server.close(); server.closeAllConnections(); }, 100);
  t.after(() => clearTimeout(timer));
  const result = await stopLocalServer({ origin });
  assert.equal(result.stopped, true);
  assert.ok(calls.every(call => call.method === 'GET'));
});

test('an accepted shutdown does not claim success while the listener remains open or invoke force fallback', async t => {
  const { origin } = await fixture(t);
  let legacyCalled = false;
  await assert.rejects(stopLocalServer({ origin, shutdownTimeoutMs: 80, platform: 'win32', legacyStop: async () => { legacyCalled = true; } }), { code: 'STILL_RUNNING' });
  assert.equal(legacyCalled, false);
  assert.equal(await listenerIsClosed(origin), false);
});

test('rejected or malformed shutdown acknowledgement never invokes legacy termination', async t => {
  for (const options of [{ postStatus: 409 }, { postBody: { shuttingDown: false } }]) {
    const { origin } = await fixture(t, options);
    let legacyCalled = false;
    await assert.rejects(stopLocalServer({ origin, platform: 'win32', legacyStop: async () => { legacyCalled = true; } }), { code: 'SHUTDOWN_REJECTED' });
    assert.equal(legacyCalled, false);
  }
});

test('missing cookie and unknown app identity refuse without a shutdown POST', async t => {
  for (const options of [
    { noCookie: true },
    { identity: { ...identity, application: 'another-app' } },
    { identity: { ...identity, hosted: true } },
    { identity: { ...identity, instanceId: 'not-an-instance' } },
    { identity: { ...identity, localShutdownAvailable: false } },
  ]) {
    const { origin, calls } = await fixture(t, options);
    await assert.rejects(stopLocalServer({ origin }), { code: 'UNKNOWN_SERVER' });
    assert.ok(calls.every(call => call.method === 'GET'));
  }
});

test('stop helper rejects remote, localhost alias, credentials and path origins before making requests', async () => {
  for (const origin of ['https://127.0.0.1:4179', 'http://localhost:4179', 'http://192.168.0.1:4179', 'http://127.0.0.1:4179/path', 'http://user@127.0.0.1:4179', 'http://127.0.0.1:4179?redirect=evil']) {
    await assert.rejects(stopLocalServer({ origin }), { code: 'INVALID_ORIGIN' });
  }
});

test('an unresponsive root request times out without claiming the server stopped', async t => {
  const { origin, calls } = await fixture(t, { stallRoot: true });
  await assert.rejects(stopLocalServer({ origin, requestTimeoutMs: 70 }), { code: 'REQUEST_TIMEOUT' });
  assert.equal(calls.length, 1);
});

test('legacy force path requires precisely the old supported status and Windows production port', async t => {
  assert.equal(isLegacyStatus(legacyStatus), true);
  for (const change of [{ appVersion: '2026.11.11.0' }, { hosted: true }, { application: 'another-app' }, { localShutdownAvailable: false }, { authorizationPending: undefined }]) {
    assert.equal(isLegacyStatus({ ...legacyStatus, ...change }), false);
  }
  const { origin, calls } = await fixture(t, { identity: legacyStatus });
  let legacyCalled = false;
  await assert.rejects(stopLocalServer({ origin, platform: 'win32', legacyStop: async () => { legacyCalled = true; } }), { code: 'LEGACY_UNSUPPORTED' });
  assert.equal(legacyCalled, false);
  assert.ok(calls.every(call => call.method === 'GET'));
});

const candidate = {
  processId: 12345,
  executablePath: 'C:\\Users\\Test User\\Basket Studio\\runtime\\node.exe',
  commandLine: '"C:\\Users\\Test User\\Basket Studio\\runtime\\node.exe" --experimental-strip-types local/server.mjs --open',
  creationDate: '2026-11-11T10:00:00.0000000Z',
  localAddress: '127.0.0.1', localPort: 4179,
};

test('legacy matcher accepts exact known launcher arguments and rejects extra commands or unrelated scripts', () => {
  assert.equal(legacyCommandMatches(candidate.commandLine, candidate.executablePath), true);
  assert.equal(legacyCommandMatches('node --experimental-strip-types "C:\\Basket Studio\\local\\server.mjs"', 'C:\\Program Files\\nodejs\\node.exe'), true);
  for (const commandLine of [
    'node --eval "local/server.mjs"',
    'node --experimental-strip-types other/server.mjs --open',
    'node --experimental-strip-types local/server.mjs --other',
    'node --experimental-strip-types local/server.mjs --open && anything',
    'node --experimental-strip-types "local/server.mjs"suffix',
    'node --experimental-strip-types C:\\other\\..\\local\\server.mjs',
    'node --experimental-strip-types local/server.mjs\n--open',
    '"C:\\unrelated\\node.exe" --experimental-strip-types local/server.mjs',
  ]) assert.equal(legacyCommandMatches(commandLine, candidate.executablePath), false, commandLine);
});

test('legacy process selection requires one exact loopback listener and a verified app root', () => {
  assert.deepEqual(verifyLegacyCandidate([candidate]), candidate);
  assert.equal(legacyAppRoot(candidate), 'C:\\Users\\Test User\\Basket Studio');
  assert.equal(legacyAppRoot({ ...candidate, executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node --experimental-strip-types "C:\\Basket Studio\\local\\server.mjs" --open' }), 'C:\\Basket Studio');
  for (const rows of [[], [candidate, candidate], [{ ...candidate, localPort: 4180 }], [{ ...candidate, localAddress: '0.0.0.0' }], [{ ...candidate, processId: '12345' }], [{ ...candidate, executablePath: 'C:\\other.exe' }]]) {
    assert.throws(() => verifyLegacyCandidate(rows));
  }
  assert.throws(() => legacyAppRoot({ ...candidate, executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node --experimental-strip-types local/server.mjs --open' }), /app folder could not be verified/);
});

test('legacy app source files are checked as literal paths without executing them', async () => {
  const paths = [];
  await verifyLegacyFiles(candidate, async path => {
    paths.push(path);
    return path.endsWith('index.html') ? '<title>Basket Studio</title>' : 'RobinhoodMCP basket_session= http.createServer';
  });
  assert.deepEqual(paths, ['C:\\Users\\Test User\\Basket Studio\\local\\server.mjs', 'C:\\Users\\Test User\\Basket Studio\\local\\web\\index.html']);
  await assert.rejects(verifyLegacyFiles(candidate, async () => 'Unrelated app'), /Nothing was stopped/);
});

test('legacy stop verifies process, files and the original authenticated server before targeting one process', async () => {
  const events = [];
  await stopLegacyWindows({
    inspect: async () => { events.push('inspect'); return candidate; },
    verifyFiles: async current => { assert.deepEqual(current, candidate); events.push('files'); },
    verifyServer: async () => { events.push('identity'); },
    terminate: async current => { assert.deepEqual(current, candidate); events.push('terminate'); },
  });
  assert.deepEqual(events, ['inspect', 'files', 'identity', 'terminate']);
  let terminated = false;
  await assert.rejects(stopLegacyWindows({
    inspect: async () => candidate,
    verifyFiles: async () => {},
    verifyServer: async () => { throw new Error('Server restarted'); },
    terminate: async () => { terminated = true; },
  }), /Server restarted/);
  assert.equal(terminated, false);
});

test('legacy OS termination pins one process handle and rechecks listener, creation time, executable and command line', () => {
  const command = legacyTerminationCommand(candidate);
  assert.match(command, /\$basketHandle\.Handle/);
  assert.match(command, /OwningProcess -ne \[int\]\$basketExpected\.processId/);
  assert.match(command, /creationDate/);
  assert.match(command, /ExecutablePath -cne/);
  assert.match(command, /CommandLine -cne/);
  assert.match(command, /Stop-Process -InputObject \$basketHandle/);
  assert.doesNotMatch(command, /Stop-Process\s+-Name|taskkill|ExecutionPolicy|local\/server\.mjs/);
  const encoded = command.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)[1];
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')), candidate);
});

test('CLI rejects extra arguments instead of accepting an arbitrary host or process target', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../local/stop.mjs', import.meta.url)), '--host=example.com'], { encoding: 'utf8', timeout: 5_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no additional arguments/);
});
