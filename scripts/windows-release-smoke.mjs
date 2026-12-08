// Qualify the extracted portable archive on a native Windows runner. All
// diagnostics are intercepted before import; no broker authentication occurs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.platform, 'win32', 'This release gate must run on native Windows.');
assert.equal(process.arch, 'x64', 'The portable release targets Windows x64.');
assert.equal(process.argv.length, 4, 'Usage: node scripts/windows-release-smoke.mjs <extracted Basket-Studio> <version>');
const packageRoot = resolve(process.argv[2]);
const expectedVersion = process.argv[3];
const executable = join(packageRoot, 'runtime', 'node.exe');
const origin = 'http://127.0.0.1:4179';
const sentinel = 'BASKET_SMOKE_PRIVATE_SENTINEL_4429';
const environment = {
  ...process.env,
  NODE_OPTIONS: '',
  NODE_USE_SYSTEM_CA: '1',
  NODE_TLS_REJECT_UNAUTHORIZED: '1',
};
const sha256 = data => createHash('sha256').update(data).digest('hex');

function start(args, env = {}) {
  const child = spawn(executable, args, {
    cwd: packageRoot, env: { ...environment, ...env },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { output = (output + chunk.toString()).slice(-65_536); });
  }
  const exited = new Promise(resolveExit => {
    child.once('error', error => resolveExit({ error, code: null, signal: null }));
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
  return { child, exited, output: () => output };
}

async function finish(processState, timeoutMs = 15_000) {
  let timer;
  try {
    const result = await Promise.race([
      processState.exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Packaged process exceeded its deadline.')), timeoutMs);
      }),
    ]);
    if (result.error) throw result.error;
    assert.equal(result.code, 0, `Packaged process failed (${result.signal || result.code}):\n${processState.output()}`);
    return processState.output();
  } finally {
    clearTimeout(timer);
    if (processState.child.exitCode === null && processState.child.signalCode === null) processState.child.kill();
  }
}

function portClosed() {
  return new Promise((resolveProbe, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: 4179 });
    socket.once('connect', () => { socket.destroy(); resolveProbe(false); });
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolveProbe(true) : reject(error));
    socket.setTimeout(2_000, () => { socket.destroy(); reject(new Error('Local port probe timed out.')); });
  });
}

function get(path, cookie) {
  return new Promise((resolveResponse, reject) => {
    const req = request(origin + path, {
      agent: false, headers: { Connection: 'close', ...(cookie ? { Cookie: cookie } : {}) },
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', data => {
        size += data.length;
        if (size > 10 * 1024 * 1024) req.destroy(new Error('Unexpectedly large local response.'));
        else chunks.push(data);
      });
      response.on('error', reject);
      response.on('end', () => resolveResponse({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    req.setTimeout(5_000, () => req.destroy(new Error('Local HTTP request timed out.')));
    req.on('error', reject);
    req.end();
  });
}

const manifest = JSON.parse(await readFile(join(packageRoot, 'PACKAGE-INFO.json'), 'utf8'));
assert.equal(manifest.application_version, expectedVersion);
assert.equal(manifest.edition, 'windows-x64-portable');
assert.equal(manifest.runtime.platform, 'win32');
assert.equal(manifest.runtime.architecture, 'x64');
assert.equal(sha256(await readFile(executable)), manifest.runtime.node_exe_sha256);
assert.equal(sha256(await readFile(join(packageRoot, 'runtime', 'LICENSE'))), manifest.runtime.license_sha256);
for (const [section, prefix] of [['runtime_files', ''], ['web_assets', 'local/web'], ['source_files', 'source']]) {
  assert.ok(Object.keys(manifest[section] || {}).length, `Package lacks ${section}.`);
  for (const [path, digest] of Object.entries(manifest[section])) {
    assert.ok(!path.includes('..') && !path.includes('\\') && !path.includes(':') && !path.startsWith('/'), 'Unexpected manifest path.');
    assert.equal(sha256(await readFile(join(packageRoot, prefix, path))), digest, `Packaged file differs: ${path}`);
  }
}
const runtimeVersion = (await finish(start(['--version']))).trim();
assert.equal(runtimeVersion, `v${manifest.runtime.version}`, 'The bundled runtime version differs from its manifest.');

// Exercise the actual diagnostic CLI and saved report, with its complete
// network boundary replaced before application code is loaded.
const preload = join(dirname(packageRoot), 'smoke-diagnostics-preload.mjs');
await writeFile(preload, `
import assert from 'node:assert/strict';
const sentinel = ${JSON.stringify(sentinel)};
const allowed = new Map([
  ['https://agent.robinhood.com/mcp/trading', 'POST'],
  ['https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading', 'GET'],
  ['https://agent.robinhood.com/.well-known/oauth-authorization-server/mcp/trading', 'GET'],
  ['https://api.robinhood.com/', 'HEAD'],
]);
const seen = new Set(), violations = [];
globalThis.fetch = async (url, init = {}) => {
  const target = String(url), method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  if (allowed.get(target) !== method || headers.has('authorization') || headers.has('cookie') || init.redirect !== 'manual') {
    violations.push('A diagnostic attempted a request outside its unauthenticated public allowlist.');
    throw new Error('Unexpected diagnostic request.');
  }
  if (method === 'POST') {
    const payload = JSON.parse(init.body);
    if (payload.method !== 'initialize' || payload.jsonrpc !== '2.0'
        || payload.params?.protocolVersion !== '2025-03-26'
        || /access_token|refresh_token|client_secret|password|code_verifier/i.test(init.body)) {
      violations.push('Diagnostics attempted something other than an unauthenticated initialize.');
      throw new Error('Unexpected diagnostic payload.');
    }
  } else if (init.body) {
    violations.push('Public metadata diagnostics must not submit a request body.');
  }
  seen.add(target);
  if (process.env.BASKET_SMOKE_DIAGNOSTIC_MODE === 'offline') {
    throw Object.assign(new Error(sentinel), { code: 'CERT_HAS_EXPIRED', cause: new Error(sentinel) });
  }
  const body = method === 'HEAD' ? null : JSON.stringify({
    authorization_servers: ['https://agent.robinhood.com/mcp/trading'],
    issuer: 'https://agent.robinhood.com/mcp/trading',
    scopes_supported: ['internal'], debug: sentinel,
  });
  return new Response(body, { status: method === 'POST' ? 401 : 200,
    headers: { 'Content-Type': 'application/json', 'X-Untrusted-Diagnostic': sentinel } });
};
process.on('beforeExit', () => {
  assert.deepEqual(violations, []);
  assert.deepEqual([...seen].sort(), [...allowed.keys()].sort());
});
`, 'utf8');

for (const mode of ['reachable', 'offline']) {
  const output = await finish(start(['--import', pathToFileURL(preload).href, 'local/diagnose-connection.mjs'], {
    BASKET_SMOKE_DIAGNOSTIC_MODE: mode,
  }));
  const report = await readFile(join(packageRoot, 'connection-diagnostics.txt'), 'utf8');
  assert.ok(report.includes(expectedVersion), 'Diagnostic report omitted the release version.');
  assert.match(report, /No credentials, OAuth tokens, account data/);
  assert.ok(!report.includes(sentinel) && !output.includes(sentinel), 'Diagnostics disclosed an untrusted error or response value.');
  assert.match(report, mode === 'reachable' ? /HTTP 401/ : /CERT_HAS_EXPIRED/);
}

assert.equal(await portClosed(), true, 'Port 4179 must be free before the packaged server test.');
const server = start(['--experimental-strip-types', 'local/server.mjs']);
try {
  const deadline = Date.now() + 15_000;
  while (!server.output().includes('Basket Studio is running')) {
    assert.equal(server.child.exitCode, null, `Packaged server exited before readiness:\n${server.output()}`);
    assert.equal(server.child.signalCode, null, 'Packaged server was terminated before readiness.');
    assert.ok(Date.now() < deadline, `Packaged server did not become ready:\n${server.output()}`);
    await delay(100);
  }
  const page = await get('/');
  assert.equal(page.status, 200);
  const html = page.body.toString('utf8');
  assert.match(html, /Basket Studio/);
  assert.doesNotMatch(html, /\/local\/main\.tsx/);
  const session = page.headers['set-cookie']?.find(value => /^basket_session=[a-f0-9]{64};/.test(value));
  assert.ok(session, 'Packaged server did not establish its local session.');
  assert.match(session, /HttpOnly/);
  assert.match(session, /SameSite=Strict/);
  const cookie = session.split(';')[0];
  assert.equal((await get('/api/broker/status')).status, 401);
  const response = await get('/api/broker/status', cookie);
  assert.equal(response.status, 200);
  const status = JSON.parse(response.body.toString('utf8'));
  assert.equal(status.application, 'basket-studio');
  assert.equal(status.appVersion, expectedVersion);
  assert.equal(status.hosted, false);
  assert.equal(status.connected, false);
  assert.equal(status.authorizationPending, false);
  assert.equal(status.localShutdownAvailable, true);

  const assets = [...html.matchAll(/(?:src|href)=["'](\/assets\/[^"']+\.(?:js|css))["']/g)].map(match => match[1]);
  assert.ok(assets.some(path => path.endsWith('.js')), 'The packaged page lacks compiled JavaScript.');
  assert.ok(assets.some(path => path.endsWith('.css')), 'The packaged page lacks compiled CSS.');
  for (const path of new Set(assets)) {
    const asset = await get(path);
    assert.equal(asset.status, 200, `Packaged asset was not served: ${path}`);
    assert.equal(sha256(asset.body), manifest.web_assets[path.slice(1)], `Served asset differs from the packaged build: ${path}`);
    assert.match(String(asset.headers['content-type']), path.endsWith('.css') ? /text\/css/ : /javascript/);
    if (path.endsWith('.css')) assert.doesNotMatch(asset.body.toString('utf8'), /@(tailwind|apply|theme|utility|source)\b/);
  }
  const output = await finish(start(['local/stop.mjs']), 55_000);
  assert.match(output, /Basket Studio has stopped/);
  await finish(server);
  assert.equal(await portClosed(), true, 'The packaged stop helper left port 4179 listening.');
  console.log(JSON.stringify({ version: expectedVersion, runtime: runtimeVersion, platform: process.platform,
    checks: ['package hashes', 'safe offline diagnostics', 'compiled interface', 'disconnected session', 'graceful shutdown'],
    brokerLoginOrTradesPerformed: false }));
} finally {
  if (server.child.exitCode === null && server.child.signalCode === null) {
    server.child.kill();
    await Promise.race([server.exited, delay(5_000)]);
  }
}
