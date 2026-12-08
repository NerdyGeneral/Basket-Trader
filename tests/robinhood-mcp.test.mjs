import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { RobinhoodMCP } from '../local/robinhood-mcp.mjs';

const BROKER = 'https://agent.robinhood.com/mcp/trading';
const RESOURCE = 'https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading';
const AS = 'https://agent.robinhood.com/.well-known/oauth-authorization-server/mcp/trading';
const REG = 'https://agent.robinhood.com/oauth/trading/register';
const TOKEN = 'https://api.robinhood.com/oauth2/token/';
const ACCESS = 'access-token-never-return-this';
const REFRESH = 'refresh-token-never-return-this';
const CLIENT_SECRET = 'client-secret-never-return-this';
const CODE = 'authorization-code-never-return-this';
const json = (value, status = 200, extra = {}) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...extra } });
const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tools = [
  { name: 'get_accounts', inputSchema: schema() },
  { name: 'get_portfolio', inputSchema: schema({ account_number: { type: 'string' } }, ['account_number']) },
  { name: 'place_equity_order', inputSchema: schema({ account_number: { type: 'string' }, symbol: { type: 'string' }, side: { type: 'string', enum: ['buy', 'sell'] }, type: { type: 'string' }, dollar_amount: { type: 'string' }, ref_id: { type: 'string' } }, ['account_number', 'symbol', 'side', 'type']) },
];
const order = { account_number: 'example-account', symbol: 'AAPL', side: 'buy', type: 'market', dollar_amount: '10.00', ref_id: 'e743263c-03bf-4a1f-9a30-690ba284df57' };

function fixture(options = {}) {
  const calls = [];
  const baseUrl = options.baseUrl ?? 'http://127.0.0.1:4179';
  let currentTime = 1_800_000_000_000;
  let tokenCount = 0;
  const resource = { resource: BROKER, authorization_servers: [BROKER], scopes_supported: ['internal'], ...options.resource };
  const metadata = {
    issuer: BROKER, authorization_endpoint: 'https://robinhood.com/oauth', token_endpoint: TOKEN,
    registration_endpoint: REG, code_challenge_methods_supported: ['S256'], response_types_supported: ['code'],
    token_endpoint_auth_methods_supported: ['none'], grant_types_supported: ['authorization_code', 'refresh_token'],
    scopes_supported: ['internal'], ...options.metadata,
  };
  const fetchImpl = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    const body = init.body?.startsWith('{') ? JSON.parse(init.body) : init.body;
    calls.push({ url, init, headers, body });
    if (options.intercept) {
      const intercepted = await options.intercept({ url, init, headers, body, calls });
      if (intercepted !== undefined) return intercepted;
    }
    if (url === (options.resourceUrl ?? RESOURCE)) return json(resource);
    if (url === (options.metadataUrl ?? AS)) return json(metadata);
    if (url === REG) return json({ client_id: 'public-client-id', token_endpoint_auth_method: 'none', redirect_uris: [`${baseUrl}/oauth/callback`], ...options.registration }, 201);
    if (url === TOKEN) {
      tokenCount += 1;
      if (options.tokenHandler) return options.tokenHandler({ body, tokenCount });
      return json({ access_token: ACCESS, refresh_token: REFRESH, token_type: 'Bearer', expires_in: 3600, ...options.token });
    }
    if (url.startsWith('https://agent.robinhood.com/') && new URL(url).pathname.includes('/.well-known/')) return json({}, 404);
    assert.equal(url, BROKER, 'No requests to unexpected origins');
    assert.equal(init.redirect, 'manual');
    if (!headers.has('Authorization')) return new Response(null, { status: 401, headers: { 'WWW-Authenticate': options.challenge ?? `Bearer resource_metadata="${RESOURCE}"` } });
    if (body.method === 'initialize') return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'robinhood', version: 'fixture' } } }, 200, { 'Mcp-Session-Id': 'fixture-session-id' });
    assert.equal(headers.get('Mcp-Session-Id'), 'fixture-session-id');
    assert.equal(headers.get('MCP-Protocol-Version'), '2025-03-26');
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.method === 'tools/list') return json({ jsonrpc: '2.0', id: body.id, result: { tools: options.tools ?? tools } });
    assert.equal(body.method, 'tools/call');
    if (options.toolHandler) return options.toolHandler({ body, headers });
    return json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { data: { accounts: [] } } } });
  };
  const client = new RobinhoodMCP({ baseUrl, trustedOrigin: options.trustedOrigin, initialState: options.initialState, onStateChange: options.onStateChange, fetchImpl, now: () => currentTime });
  return { client, calls, fetchImpl, now: () => currentTime, advance: ms => { currentTime += ms; }, async begin() { return new URL((await client.beginAuth()).authorizationUrl); }, async connect() { const url = await this.begin(); await client.completeAuth({ code: CODE, state: url.searchParams.get('state'), ...(options.metadata?.authorization_response_iss_parameter_supported ? { iss: BROKER } : {}) }); return url; } };
}

test('shutdown blocks new network dispatch without invalidating an already-dispatched order result', async () => {
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const f = fixture({ async toolHandler({ body }) {
    entered(); await blocked;
    return json({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { data: { order: { id: 'fixture-order', state: 'queued' } } } } });
  } });
  await f.connect();
  const active = f.client.callTool('place_equity_order', order);
  await started;
  f.client.beginShutdown();
  await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'LOCAL_SHUTDOWN', uncertain: false });
  await assert.rejects(f.client.callTool('get_accounts'), { code: 'LOCAL_SHUTDOWN', uncertain: false });
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
  release();
  assert.deepEqual(await active, { data: { order: { id: 'fixture-order', state: 'queued' } } });
  await f.client.disconnect();
  assert.equal(f.client.connected(), false);
  assert.equal(f.client.exportState().tokens, null);
});

test('only loopback origins can own a callback', () => {
  for (const baseUrl of ['https://example.com', 'http://0.0.0.0:4179', 'http://127.0.0.1:4179/path', 'http://localhost:4179?redirect=x', 'http://user:secret@localhost:4179']) {
    assert.throws(() => new RobinhoodMCP({ baseUrl }), /loopback/);
  }
  assert.doesNotThrow(() => new RobinhoodMCP({ baseUrl: 'http://localhost:4179' }));
  assert.doesNotThrow(() => new RobinhoodMCP({ baseUrl: 'http://[::1]:4179' }));
});

test('OAuth uses PKCE, the exact callback, and a discovered client; no credentials are returned', async () => {
  const f = fixture();
  const authUrl = await f.begin();
  assert.equal(authUrl.origin, 'https://robinhood.com');
  assert.equal(authUrl.searchParams.get('redirect_uri'), 'http://127.0.0.1:4179/oauth/callback');
  assert.equal(authUrl.searchParams.get('resource'), BROKER);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authUrl.searchParams.get('state').length >= 32);
  assert.equal(f.client.connected(), false);
  await f.client.completeAuth({ code: CODE, state: authUrl.searchParams.get('state') });
  assert.equal(f.client.connected(), true);
  const tokenCall = f.calls.find(call => call.url === TOKEN);
  const params = new URLSearchParams(tokenCall.body);
  const verifier = params.get('code_verifier');
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), authUrl.searchParams.get('code_challenge'));
  assert.equal(params.get('redirect_uri'), authUrl.searchParams.get('redirect_uri'));
  assert.equal(params.get('resource'), BROKER);
  assert.equal(JSON.stringify(f.client), '{}');
  for (const secret of [ACCESS, REFRESH, CODE, verifier]) assert.equal(inspect(f.client, { showHidden: true }).includes(secret), false);
  assert.equal(f.client.listTools().length, 3);
  const mutableSchema = f.client.getToolSchema('get_accounts');
  mutableSchema.required = ['unexpected'];
  assert.deepEqual(await f.client.callTool('get_accounts', {}), { data: { accounts: [] } });
});

test('state mismatch and expired callbacks never exchange a token; matched state is single use', async () => {
  const f = fixture();
  const url = await f.begin();
  await assert.rejects(f.client.completeAuth({ code: CODE, state: 'wrong' }), { code: 'STATE_MISMATCH' });
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 0);
  f.advance(10 * 60_000);
  await assert.rejects(f.client.completeAuth({ code: CODE, state: url.searchParams.get('state') }), { code: 'AUTH_EXPIRED' });
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 0);
  const freshUrl = await f.connect();
  await assert.rejects(f.client.completeAuth({ code: CODE, state: freshUrl.searchParams.get('state') }), { code: 'AUTH_NOT_PENDING' });
});

test('refuses external metadata before requesting it', async () => {
  const f = fixture({ challenge: 'Bearer resource_metadata="https://attacker.example/metadata"' });
  await assert.rejects(f.begin(), { code: 'UNTRUSTED_ENDPOINT' });
  assert.equal(f.calls.length, 1);
});

test('refuses untrusted authorization, token, registration, and issuer hosts', async () => {
  for (const property of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) {
    const f = fixture({ metadata: { [property]: 'https://robinhood.com.evil.example/oauth' } });
    await assert.rejects(f.begin(), { code: 'UNTRUSTED_ENDPOINT' });
    assert.equal(f.calls.some(call => call.url === REG), false);
  }
  const f = fixture({ resource: { authorization_servers: ['https://attacker.example'] } });
  await assert.rejects(f.begin(), { code: 'UNTRUSTED_ENDPOINT' });
  assert.equal(f.calls.some(call => call.url.includes('attacker.example')), false);
});

test('does not invent auth endpoints when registration is unavailable or issuer mismatches', async () => {
  const f = fixture({ metadata: { registration_endpoint: undefined } });
  await assert.rejects(f.begin(), { code: 'REGISTRATION_UNAVAILABLE' });
  assert.equal(f.calls.some(call => /\/register$/.test(call.url)), false);
  const mismatch = fixture({ metadata: { issuer: 'https://different.robinhood.com' } });
  await assert.rejects(mismatch.begin(), { code: 'INVALID_METADATA' });
});

test('refuses redirects on authenticated requests without forwarding a bearer token', async () => {
  const f = fixture({ toolHandler: () => new Response(null, { status: 307, headers: { Location: 'https://evil.example' } }) });
  await f.connect();
  await assert.rejects(f.client.callTool('get_accounts'), { code: 'UNTRUSTED_REDIRECT' });
  assert.equal(f.calls.some(call => call.url.includes('evil.example')), false);
  await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'UNTRUSTED_REDIRECT', uncertain: true });
});

test('malformed resource metadata and non-finite token expiry produce safe actionable errors', async () => {
  const malformed = fixture({ resource: { resource: undefined } });
  await assert.rejects(malformed.begin(), { code: 'INVALID_METADATA' });
  const expiry = fixture({ token: { expires_in: 'Infinity' } });
  await assert.rejects(expiry.connect(), { code: 'INVALID_TOKEN' });
  assert.equal(expiry.client.connected(), false);
});

test('SSE parser handles comments, notifications, chunk boundaries, CRLF and a matching result', async () => {
  const f = fixture({ toolHandler: ({ body }) => {
    const text = `: keep alive\r\n\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\r\n\r\nevent: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ data: { buying_power: '123.45' } }) }] } })}\r\n\r\n`;
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close(); } });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  } });
  await f.connect();
  assert.deepEqual(await f.client.callTool('get_portfolio', { account_number: 'example-account' }), { data: { buying_power: '123.45' } });
});

test('exact tool discovery and required argument schema prevent guessed calls', async () => {
  const f = fixture();
  await f.connect();
  const before = f.calls.length;
  await assert.rejects(f.client.callTool('made_up_tool'), { code: 'TOOL_UNAVAILABLE' });
  await assert.rejects(f.client.callTool('get_portfolio', {}), { code: 'INVALID_ARGUMENTS' });
  await assert.rejects(f.client.callTool('get_portfolio', { account_number: 123 }), { code: 'INVALID_ARGUMENTS' });
  await assert.rejects(f.client.callTool('place_equity_order', { ...order, side: 'short' }), { code: 'INVALID_ARGUMENTS' });
  assert.equal(f.calls.length, before);
  const prefixed = fixture({ tools: [{ name: 'robinhood_get_accounts', inputSchema: schema() }] });
  await prefixed.connect();
  await prefixed.client.callTool('get_accounts');
  assert.equal(prefixed.calls.at(-1).body.params.name, 'robinhood_get_accounts');
});

test('a write transport failure is uncertain and is never replayed', async () => {
  const f = fixture({ toolHandler: () => { throw new Error(`network error with ${ACCESS} and ${REFRESH}`); } });
  await f.connect();
  const error = await f.client.callTool('place_equity_order', order).catch(error => error);
  assert.equal(error.code, 'NETWORK');
  assert.equal(error.uncertain, true);
  assert.equal(error.message.includes(ACCESS), false);
  assert.equal(error.message.includes(REFRESH), false);
  const attempts = f.calls.filter(call => call.body?.method === 'tools/call');
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].body.params.arguments.ref_id, order.ref_id);
});

test('HTTP 401 clears authentication and does not replay a write or refresh after rejection', async () => {
  const f = fixture({ toolHandler: () => json({ access_token: ACCESS }, 401) });
  await f.connect();
  await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'AUTH_REQUIRED', status: 401 });
  assert.equal(f.client.connected(), false);
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 1);
});

test('expired sessions do not replay a write and require reconnection', async () => {
  const f = fixture({ toolHandler: () => new Response(null, { status: 404 }) });
  await f.connect();
  await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'BROKER_HTTP', uncertain: true });
  assert.equal(f.client.connected(), false);
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
});

test('refresh happens in memory before the single tool submission and rotates tokens', async () => {
  const f = fixture({ tokenHandler: ({ body, tokenCount }) => {
    const params = new URLSearchParams(body);
    if (tokenCount === 1) return json({ access_token: ACCESS, refresh_token: REFRESH, token_type: 'Bearer', expires_in: 60 });
    assert.equal(params.get('grant_type'), 'refresh_token');
    assert.equal(params.get('refresh_token'), REFRESH);
    return json({ access_token: `${ACCESS}-rotated`, refresh_token: `${REFRESH}-rotated`, token_type: 'Bearer', expires_in: 3600 });
  } });
  await f.connect();
  f.advance(61_000);
  assert.equal(f.client.connected(), true);
  await f.client.callTool('place_equity_order', order);
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 2);
  const submits = f.calls.filter(call => call.body?.method === 'tools/call');
  assert.equal(submits.length, 1);
  assert.equal(submits[0].headers.get('authorization'), `Bearer ${ACCESS}-rotated`);
});

test('structured and error results redact credential fields and echoed known secrets', async () => {
  let rejectTool = false;
  const f = fixture({ toolHandler: ({ body }) => json({ jsonrpc: '2.0', id: body.id, result: { isError: rejectTool, structuredContent: { access_token: ACCESS, client_secret: CLIENT_SECRET, nested: { refreshToken: REFRESH }, description: `Echo ${ACCESS}; Bearer ${REFRESH}`, code: CODE } } }) });
  await f.connect();
  const result = await f.client.callTool('get_accounts');
  const serialized = JSON.stringify(result);
  for (const secret of [ACCESS, REFRESH, CLIENT_SECRET, CODE]) assert.equal(serialized.includes(secret), false);
  assert.equal(result.access_token, '[REDACTED]');
  rejectTool = true;
  const error = await f.client.callTool('get_accounts').catch(error => error);
  assert.equal(error.code, 'BROKER_TOOL_ERROR');
  assert.equal(JSON.stringify(error).includes(ACCESS), false);
});

test('client-secret authentication stays in memory and is sent only to its verified token endpoint', async () => {
  const f = fixture({ metadata: { token_endpoint_auth_methods_supported: ['client_secret_basic'] }, registration: { token_endpoint_auth_method: 'client_secret_basic', client_secret: CLIENT_SECRET } });
  const url = await f.connect();
  assert.equal(url.toString().includes(CLIENT_SECRET), false);
  const tokenCall = f.calls.find(call => call.url === TOKEN);
  assert.ok(tokenCall.headers.get('authorization').startsWith('Basic '));
  assert.equal(tokenCall.body.includes(CLIENT_SECRET), false);
  assert.equal(inspect(f.client, { showHidden: true }).includes(CLIENT_SECRET), false);
});

test('responses are bounded to 2 MiB', async () => {
  const f = fixture({ toolHandler: () => new Response('x'.repeat(2 * 1024 * 1024 + 1), { headers: { 'Content-Type': 'application/json' } }) });
  await f.connect();
  await assert.rejects(f.client.callTool('get_accounts'), { code: 'RESPONSE_TOO_LARGE' });
});

test('disconnect during authorization prevents an in-flight token from restoring access', async () => {
  let release;
  const f = fixture({ tokenHandler: () => new Promise(resolve => { release = resolve; }) });
  const url = await f.begin();
  const pending = f.client.completeAuth({ code: CODE, state: url.searchParams.get('state') });
  await new Promise(resolve => setImmediate(resolve));
  f.client.disconnect();
  release(json({ access_token: ACCESS, refresh_token: REFRESH, token_type: 'Bearer', expires_in: 3600 }));
  await assert.rejects(pending, { code: 'CONNECTION_CHANGED' });
  assert.equal(f.client.connected(), false);
  assert.deepEqual(f.client.listTools(), []);
});

test('OAuth carries Robinhood’s opaque resource scope into registration and authorization', async () => {
  for (const options of [{}, { baseUrl: 'https://basket.example.com', trustedOrigin: 'https://basket.example.com' }]) {
    const f = fixture(options);
    const url = await f.begin();
    assert.equal(url.searchParams.get('scope'), 'internal');
    assert.equal(f.calls.find(call => call.url === REG).body.scope, 'internal');
  }
});

test('resource scopes are opaque and are not intersected with unrelated authorization-server scopes', async () => {
  const f = fixture({ resource: { scopes_supported: ['portfolio:read', 'trading/v2', 'opaque,scope', 'portfolio:read'] }, metadata: { scopes_supported: ['profile', 'email', 'offline_access'] } });
  const url = await f.begin();
  assert.equal(url.searchParams.get('scope'), 'portfolio:read trading/v2 opaque,scope');
  assert.equal(f.calls.find(call => call.url === REG).body.scope, url.searchParams.get('scope'));
});

test('the initial Bearer challenge scope takes precedence even when it differs from both metadata documents', async () => {
  const f = fixture({
    challenge: `Basic realm="legacy", scope="basic:admin", bEaReR resource_metadata="${RESOURCE}", error_description="Scope guidance, not another challenge", ScOpE="challenge:read challenge,trade", Basic realm="second", scope="second:admin"`,
    resource: { scopes_supported: ['internal'] },
    metadata: { scopes_supported: ['profile', 'email'] },
  });
  const url = await f.begin();
  assert.equal(url.searchParams.get('scope'), 'challenge:read challenge,trade');
  assert.equal(f.calls.find(call => call.url === REG).body.scope, url.searchParams.get('scope'));

  const unquoted = fixture({ challenge: 'Bearer scope=internal', resource: { scopes_supported: undefined } });
  assert.equal((await unquoted.begin()).searchParams.get('scope'), 'internal');
  assert.equal(unquoted.calls.find(call => call.url === REG).body.scope, 'internal');
});

test('scopes in other challenges and quoted descriptions cannot override resource scope metadata', async () => {
  for (const challenge of [
    'Basic realm="legacy", scope="basic:admin"',
    `Basic realm="legacy", scope="basic:admin", Bearer resource_metadata="${RESOURCE}", error_description="Try scope=wrong:admin, Bearer scope=also:wrong"`,
  ]) {
    const f = fixture({ challenge });
    assert.equal((await f.begin()).searchParams.get('scope'), 'internal');
    assert.equal(f.calls.find(call => call.url === REG).body.scope, 'internal');
  }
});

test('absent or empty resource scopes do not fall back to global authorization-server scopes', async () => {
  for (const scopes of [undefined, []]) {
    const f = fixture({ resource: { scopes_supported: scopes }, metadata: { scopes_supported: ['internal', 'profile', 'email', 'offline_access'] } });
    const url = await f.begin();
    assert.equal(url.searchParams.has('scope'), false);
    assert.equal(Object.hasOwn(f.calls.find(call => call.url === REG).body, 'scope'), false);
  }
});

test('malformed or oversized resource scopes fail before client registration', async () => {
  const malformed = [
    null, 'internal', {}, [''], [' '], [7], ['read write'], ['read\twrite'], ['read\nwrite'],
    ['read"write'], ['read\\write'], ['caf\u00e9'], ['x'.repeat(256)],
    Array.from({ length: 129 }, (_, index) => `scope${index}`),
    Array.from({ length: 17 }, (_, index) => `${index}`.padEnd(255, 'x')),
  ];
  for (const scopes_supported of malformed) {
    const f = fixture({ resource: { scopes_supported } });
    await assert.rejects(f.begin(), { code: 'INVALID_METADATA' });
    assert.equal(f.calls.some(call => call.url === REG || call.url === TOKEN), false);
  }
  const challenged = fixture({ resource: { scopes_supported: 'internal' }, challenge: 'Bearer scope="internal"' });
  await assert.rejects(challenged.begin(), { code: 'INVALID_METADATA' });
  assert.equal(challenged.calls.some(call => call.url === REG), false);
});

test('malformed, ambiguous, or oversized challenge scopes cannot silently fall back to metadata', async () => {
  const challenges = [
    'Bearer scope=""', 'Bearer scope=" internal"', 'Bearer scope="internal "',
    'Bearer scope="internal  admin"', 'Bearer scope="internal\tadmin"',
    'Bearer scope="read\\"write"', 'Bearer scope="read\\\\write"', 'Bearer scope="caf\u00e9"',
    'Bearer scope=', 'Bearer scope="internal', 'Bearer scope="internal" extra',
    'Bearer scope="internal", scope="admin"', 'Bearer scope="internal", Bearer scope="admin"',
    `Bearer scope="${'x'.repeat(256)}"`,
    `Bearer scope="${Array.from({ length: 129 }, (_, index) => `scope${index}`).join(' ')}"`,
    `Bearer scope="${'x'.repeat(4097)}"`,
    `Bearer error_description="${'x'.repeat(16_384)}"`,
  ];
  for (const challenge of challenges) {
    const f = fixture({ challenge });
    await assert.rejects(f.begin(), { code: 'INVALID_METADATA' });
    assert.equal(f.calls.some(call => call.url === REG || call.url === TOKEN), false);
  }
});

test('explicit failure envelopes cannot be returned as successful tool results', async () => {
  for (const format of ['structured', 'text', 'result']) {
    const f = fixture({ toolHandler: ({ body }) => {
      const data = { status: 'error', error: `Provider refused ${ACCESS}`, data: { order: { state: 'filled' } } };
      const result = format === 'structured' ? { structuredContent: data } : format === 'text' ? { content: [{ type: 'text', text: JSON.stringify(data) }] } : data;
      return json({ jsonrpc: '2.0', id: body.id, result });
    } });
    await f.connect();
    const error = await f.client.callTool('place_equity_order', order).catch(error => error);
    assert.equal(error.code, 'BROKER_TOOL_ERROR', format);
    assert.equal(error.uncertain, true, format);
    assert.equal(JSON.stringify(error.details).includes(ACCESS), false);
    assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
  }
});

test('hosted OAuth requires a matching explicit server-configured canonical HTTPS origin', async () => {
  const hosted = 'https://basket-studio-xander.nerdygeneral.chatgpt.site';
  assert.throws(() => new RobinhoodMCP({ baseUrl: hosted }), /loopback/);
  for (const options of [
    { baseUrl: hosted, trustedOrigin: 'https://other.chatgpt.site' },
    { baseUrl: `${hosted}/path`, trustedOrigin: hosted },
    { baseUrl: hosted, trustedOrigin: `${hosted}?next=bad` },
    { baseUrl: 'http://example.com', trustedOrigin: 'http://example.com' },
    { baseUrl: hosted, trustedOrigin: 'https://*.chatgpt.site' },
  ]) assert.throws(() => new RobinhoodMCP(options), /trustedOrigin/);
  const f = fixture({ baseUrl: hosted, trustedOrigin: hosted });
  const url = await f.begin();
  assert.equal(url.searchParams.get('redirect_uri'), `${hosted}/oauth/callback`);
  const registration = f.calls.find(call => call.url === REG).body;
  assert.equal(registration.client_name, 'Basket Studio');
  assert.deepEqual(registration.redirect_uris, [`${hosted}/oauth/callback`]);
});

test('pending OAuth state survives hydration and is persisted as consumed before code exchange', async () => {
  let saved;
  const save = async snapshot => { saved = JSON.parse(JSON.stringify(snapshot)); };
  const first = fixture({ onStateChange: save });
  const url = await first.begin();
  assert.equal(saved.auth.state, url.searchParams.get('state'));
  const pendingState = structuredClone(saved);
  const second = fixture({ initialState: saved, onStateChange: save, intercept: ({ url: requested }) => {
    if (requested === TOKEN) {
      assert.equal(saved.auth, null, 'OAuth callback must be consumed durably before exchange');
      assert.equal(saved.tokens, null);
    }
  } });
  await second.client.completeAuth({ code: CODE, state: url.searchParams.get('state') });
  assert.equal(second.client.connected(), true);
  assert.equal(saved.ready, true);
  assert.equal(saved.session, 'fixture-session-id');
  assert.equal(saved.tools.length, 3);
  assert.equal(saved.generation, pendingState.generation);
  assert.ok(saved.sequence > pendingState.sequence);
  const third = fixture({ initialState: saved, onStateChange: save });
  assert.equal(await third.client.prepareForRequest(), true);
  assert.equal(third.calls.length, 0, 'ready sessions hydrate without repeating handshake/catalog');
  await third.client.callTool('get_accounts');
  assert.equal(third.calls.length, 1);
  assert.equal(third.calls[0].body.method, 'tools/call');
  await assert.rejects(third.client.completeAuth({ code: CODE, state: url.searchParams.get('state') }), { code: 'AUTH_NOT_PENDING' });
  await third.client.disconnect();
  assert.equal(saved.tokens, null);
  assert.equal(saved.client, null);
  assert.equal(saved.ready, false);
});

test('exported state is isolated, JSON-safe, bound to origin, and validates secrets on restore', async () => {
  const f = fixture({ token: { expires_in: undefined } });
  await f.connect();
  const snapshot = f.client.exportState();
  assert.equal(snapshot.tokens.expiresAt, null, 'nonexpiring tokens use explicit JSON null');
  const restored = fixture({ initialState: JSON.parse(JSON.stringify(snapshot)) });
  assert.equal(restored.client.connected(), true);
  snapshot.tokens.accessToken = 'changed-in-caller';
  assert.equal(f.client.exportState().tokens.accessToken, ACCESS);
  assert.equal(JSON.stringify(f.client), '{}');
  assert.equal(inspect(f.client, { showHidden: true }).includes(ACCESS), false);
  const original = f.client.exportState();
  const corruptions = [
    state => { state.baseOrigin = 'https://other.example'; },
    state => { state.metadata.tokenEndpoint = 'https://attacker.example/token'; },
    state => { state.tokens.accessToken = 'bad\r\ncredential'; },
    state => { state.tokens.expiresAt = NaN; },
    state => { state.session = 'bad\nsession'; },
    state => { state.sequence = -1; },
    state => { state.client.authMethod = 'invented-method'; },
    state => { state.tools[0].inputSchema = null; },
    state => { state.metadata = null; },
    state => { state.tokens = null; },
    state => { state.extra = 'x'.repeat(1_500_000); },
  ];
  for (const corrupt of corruptions) {
    const altered = structuredClone(original); corrupt(altered);
    assert.throws(() => fixture({ initialState: altered }), { code: 'INVALID_SAVED_STATE' });
  }
});

test('authorization URL is withheld until pending state is durably checkpointed', async () => {
  let release, signalPending;
  const pending = new Promise(resolve => { signalPending = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ onStateChange: async state => { if (state.auth) { signalPending(); await gate; } } });
  let returned = false;
  const begin = f.client.beginAuth().then(result => { returned = true; return result; });
  await pending;
  assert.equal(returned, false);
  release();
  assert.equal(typeof (await begin).authorizationUrl, 'string');
});

test('a failed state-consumption checkpoint prevents token exchange and further network calls', async () => {
  let rejectConsumption = false;
  const f = fixture({ onStateChange: async state => {
    if (rejectConsumption && state.client && !state.auth && !state.tokens) throw new Error('private storage error');
  } });
  const url = await f.begin();
  rejectConsumption = true;
  const before = f.calls.length;
  await assert.rejects(f.client.completeAuth({ code: CODE, state: url.searchParams.get('state') }), { code: 'STATE_PERSISTENCE_FAILED' });
  assert.equal(f.calls.length, before);
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 0);
  await assert.rejects(f.client.prepareForRequest(), { code: 'STATE_PERSISTENCE_FAILED' });
  assert.equal(f.calls.length, before);
});

test('rotated tokens must persist before any subsequent broker request', async () => {
  let saved, rejectRotation = false;
  const f = fixture({ onStateChange: async state => {
    if (rejectRotation && state.tokens?.accessToken === `${ACCESS}-rotated`) throw new Error('storage write failed');
    saved = JSON.parse(JSON.stringify(state));
  }, tokenHandler: ({ tokenCount }) => json({ access_token: tokenCount === 1 ? ACCESS : `${ACCESS}-rotated`, refresh_token: tokenCount === 1 ? REFRESH : `${REFRESH}-rotated`, token_type: 'Bearer', expires_in: tokenCount === 1 ? 60 : 3600 }) });
  await f.connect();
  f.advance(61_000);
  rejectRotation = true;
  await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'STATE_PERSISTENCE_FAILED' });
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 0);
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 2);
  assert.equal(saved.tokens.accessToken, ACCESS, 'a failed rotation is not overwritten by a cleanup disconnect');
  assert.equal(f.client.exportState().tokens.accessToken, `${ACCESS}-rotated`);
  assert.equal(f.client.connected(), false);
  const before = f.calls.length;
  await assert.rejects(f.client.prepareForRequest(), { code: 'STATE_PERSISTENCE_FAILED' });
  assert.equal(f.calls.length, before);
});

test('RPC sequence and session changes are persisted before they are used by later requests', async () => {
  let saved;
  const f = fixture({ onStateChange: async state => { saved = JSON.parse(JSON.stringify(state)); }, intercept: ({ body, headers }) => {
    if (body?.jsonrpc === '2.0' && body.id !== undefined) assert.ok(saved.sequence >= body.id);
    if (headers.get('Mcp-Session-Id')) assert.equal(saved.session, headers.get('Mcp-Session-Id'));
    if (headers.has('Authorization')) assert.equal(saved.tokens.accessToken, ACCESS);
  } });
  await f.connect();
  await f.client.callTool('get_accounts');
  assert.equal(saved.ready, true);
  assert.equal(saved.protocol, '2025-03-26');
  assert.equal(saved.tools.length, 3);
});

test('explicit prepare recovers a persisted expired MCP session without replaying its failed tool call', async () => {
  const first = fixture({ toolHandler: () => new Response(null, { status: 404 }) });
  await first.connect();
  await assert.rejects(first.client.callTool('place_equity_order', order), { code: 'BROKER_HTTP', uncertain: true });
  const second = fixture({ initialState: first.client.exportState() });
  assert.equal(await second.client.prepareForRequest(), true);
  assert.deepEqual(second.calls.map(call => call.body?.method), ['initialize', 'notifications/initialized', 'tools/list']);
  assert.equal(second.calls.some(call => call.body?.method === 'tools/call'), false);
});

test('callback issuer is validated and required when advertised by the authorization server', async () => {
  const f = fixture({ metadata: { authorization_response_iss_parameter_supported: true } });
  const url = await f.begin();
  const args = { code: CODE, state: url.searchParams.get('state') };
  await assert.rejects(f.client.completeAuth(args), { code: 'ISSUER_MISMATCH' });
  await assert.rejects(f.client.completeAuth({ ...args, iss: 'https://other.robinhood.com' }), { code: 'ISSUER_MISMATCH' });
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 0);
  await f.client.completeAuth({ ...args, iss: BROKER });
  assert.equal(f.client.connected(), true);
});

test('malformed optional tool metadata is normalized before persistence and remains restorable', async () => {
  const f = fixture({ tools: tools.map((tool, index) => ({ ...tool, description: index === 0 ? { unexpected: true } : index === 1 ? 42 : 'Valid description', annotations: index === 0 ? ['invalid'] : index === 1 ? 'invalid' : { readOnlyHint: false } })) });
  await f.connect();
  const snapshot = JSON.parse(JSON.stringify(f.client.exportState()));
  assert.equal(snapshot.tools[0].description, '');
  assert.equal(snapshot.tools[1].description, '');
  assert.deepEqual(snapshot.tools[0].annotations, {});
  assert.deepEqual(snapshot.tools[1].annotations, {});
  assert.equal(snapshot.tools[2].description, 'Valid description');
  assert.deepEqual(snapshot.tools[2].annotations, { readOnlyHint: false });
  const restored = fixture({ initialState: snapshot });
  assert.equal(await restored.client.prepareForRequest(), true);
  assert.equal(restored.calls.length, 0);
  assert.deepEqual(await restored.client.callTool('get_accounts'), { data: { accounts: [] } });
});

test('omitted authorization-server fields use RFC defaults without assuming refresh-token support', async () => {
  const f = fixture({
    metadata: { token_endpoint_auth_methods_supported: undefined, grant_types_supported: undefined },
    registration: { token_endpoint_auth_method: 'client_secret_basic', client_secret: CLIENT_SECRET },
  });
  await f.connect();
  const requested = f.calls.find(call => call.url === REG).body;
  assert.equal(requested.token_endpoint_auth_method, 'client_secret_basic');
  assert.deepEqual(requested.grant_types, ['authorization_code']);
  assert.ok(f.calls.find(call => call.url === TOKEN).headers.get('authorization').startsWith('Basic '));
});

test('an omitted registration auth method defaults to Basic instead of echoing a requested public client', async () => {
  const f = fixture({
    metadata: { token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'] },
    registration: { token_endpoint_auth_method: undefined, client_secret: CLIENT_SECRET },
  });
  await f.connect();
  assert.equal(f.calls.find(call => call.url === REG).body.token_endpoint_auth_method, 'none');
  const tokenCall = f.calls.find(call => call.url === TOKEN);
  assert.ok(tokenCall.headers.get('authorization').startsWith('Basic '));
  assert.equal(new URLSearchParams(tokenCall.body).has('client_secret'), false);
  const missingCredential = fixture({
    metadata: { token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'] },
    registration: { token_endpoint_auth_method: undefined },
  });
  await assert.rejects(missingCredential.begin(), { code: 'REGISTRATION_UNAVAILABLE' });
  assert.equal(missingCredential.client.exportState().auth, null);
});

test('authorization discovery falls back to the specified OpenID endpoints in order', async () => {
  const inserted = 'https://agent.robinhood.com/.well-known/openid-configuration/mcp/trading';
  const appended = 'https://agent.robinhood.com/mcp/trading/.well-known/openid-configuration';
  for (const [metadataUrl, expected] of [[inserted, [AS, inserted]], [appended, [AS, inserted, appended]]]) {
    const f = fixture({ metadataUrl });
    await f.begin();
    assert.deepEqual(f.calls.filter(call => call.url.includes('/.well-known/') && call.url !== RESOURCE).map(call => call.url), expected);
  }
  const issuer = 'https://agent.robinhood.com';
  const rootOpenId = `${issuer}/.well-known/openid-configuration`;
  const root = fixture({ resource: { authorization_servers: [issuer] }, metadata: { issuer }, metadataUrl: rootOpenId });
  await root.begin();
  assert.deepEqual(root.calls.filter(call => call.url.includes('/.well-known/') && call.url !== RESOURCE).map(call => call.url), [`${issuer}/.well-known/oauth-authorization-server`, rootOpenId]);
});

test('resource discovery uses the root well-known fallback only when the challenge supplies no URL', async () => {
  const rootMetadata = 'https://agent.robinhood.com/.well-known/oauth-protected-resource';
  const f = fixture({ challenge: 'Bearer', resourceUrl: rootMetadata });
  await f.begin();
  assert.deepEqual(f.calls.filter(call => call.url.includes('oauth-protected-resource')).map(call => call.url), [RESOURCE, rootMetadata]);
  const advertised = fixture({ resourceUrl: rootMetadata });
  await assert.rejects(advertised.begin(), { code: 'AUTH_UNAVAILABLE' });
  assert.equal(advertised.calls.some(call => call.url === rootMetadata), false, 'an explicit metadata URL is not replaced with an unadvertised one');
});

test('issuer metadata must exactly match its selected identifier without URL normalization', async () => {
  for (const issuer of [`${BROKER}/`, 'https://AGENT.ROBINHOOD.COM/mcp/trading', 'https://agent.robinhood.com:443/mcp/trading']) {
    const f = fixture({ metadata: { issuer } });
    await assert.rejects(f.begin(), { code: 'INVALID_METADATA' });
    assert.equal(f.calls.some(call => call.url === REG), false);
  }
  const identifier = `${BROKER}/`;
  const exact = fixture({ resource: { authorization_servers: [identifier] }, metadata: { issuer: identifier } });
  await exact.begin();
  assert.deepEqual(exact.calls.filter(call => call.url.includes('/.well-known/') && call.url !== RESOURCE).map(call => call.url), [AS], 'RFC 8414 discovery removes the trailing slash only from the requested metadata path');
  assert.equal(exact.client.exportState().metadata.issuer, identifier, 'the selected issuer must be preserved verbatim');
});

test('authorization-server response types are required even though registration response types have a default', async () => {
  const f = fixture({ metadata: { response_types_supported: undefined } });
  await assert.rejects(f.begin(), { code: 'INVALID_METADATA' });
  assert.equal(f.calls.some(call => call.url === REG), false);
  assert.equal(f.client.exportState().auth, null);
});

test('malformed capability lists fail before registration rather than matching string substrings', async () => {
  for (const metadata of [
    { code_challenge_methods_supported: 'S256' },
    { grant_types_supported: 'authorization_code' },
    { response_types_supported: 'code' },
    { token_endpoint_auth_methods_supported: 'none' },
    { token_endpoint_auth_methods_supported: null },
  ]) {
    const f = fixture({ metadata });
    await assert.rejects(f.begin(), { code: 'INVALID_METADATA' });
    assert.equal(f.calls.some(call => call.url === REG), false);
  }
});

test('incompatible registered flows, scopes and application types never produce an authorization link', async () => {
  for (const registration of [
    { grant_types: ['client_credentials'] },
    { response_types: ['token'] },
    { grant_types: 'authorization_code' },
    { response_types: null },
    { scope: 'unrelated' },
    { scope: ['internal'] },
    { scope: 'internal  unrelated' },
    { application_type: 'web' },
    { application_type: 'unknown' },
    { redirect_uris: null },
  ]) {
    const f = fixture({ registration });
    await assert.rejects(f.begin(), { code: 'REGISTRATION_UNAVAILABLE' });
    assert.equal(f.client.exportState().auth, null);
    assert.equal(f.calls.some(call => call.url === TOKEN), false);
  }
});

test('registration requests identify the app type while omitted response fields remain interoperable', async () => {
  const local = fixture({ registration: { grant_types: undefined, response_types: undefined, scope: undefined, application_type: undefined } });
  const url = await local.begin();
  assert.equal(local.calls.find(call => call.url === REG).body.application_type, 'native');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'internal');
  const origin = 'https://basket-studio-xander.nerdygeneral.chatgpt.site';
  const hosted = fixture({ baseUrl: origin, trustedOrigin: origin, registration: { application_type: 'web', grant_types: ['authorization_code'], response_types: ['code'], scope: 'internal optional-extra' } });
  const hostedUrl = await hosted.begin();
  assert.equal(hosted.calls.find(call => call.url === REG).body.application_type, 'web');
  assert.equal(hostedUrl.searchParams.get('scope'), 'internal', 'registration must not expand the requested resource permissions');
});

test('success callbacks reject normalized issuer variants before exchanging a code', async () => {
  for (const advertised of [true, false]) {
    const f = fixture({ metadata: { authorization_response_iss_parameter_supported: advertised } });
    const url = await f.begin();
    for (const iss of [`${BROKER}/`, 'https://AGENT.ROBINHOOD.COM/mcp/trading', 'https://agent.robinhood.com:443/mcp/trading']) {
      await assert.rejects(f.client.completeAuth({ code: CODE, state: url.searchParams.get('state'), iss }), { code: 'ISSUER_MISMATCH' });
      assert.equal(f.calls.some(call => call.url === TOKEN), false);
    }
    await f.client.completeAuth({ code: CODE, state: url.searchParams.get('state'), iss: BROKER });
    assert.equal(f.client.connected(), true);
  }
});

test('provider error callbacks validate state and exact issuer before consuming the pending attempt', async () => {
  let saved;
  const f = fixture({ metadata: { authorization_response_iss_parameter_supported: true }, onStateChange: async value => { saved = structuredClone(value); } });
  const url = await f.begin(), state = url.searchParams.get('state');
  const before = f.calls.length;
  await assert.rejects(f.client.completeAuth({ error: 'access_denied', state: 'wrong', iss: BROKER }), { code: 'STATE_MISMATCH' });
  await assert.rejects(f.client.completeAuth({ error: 'access_denied', state }), { code: 'ISSUER_MISMATCH' });
  await assert.rejects(f.client.completeAuth({ error: 'access_denied', state, iss: `${BROKER}/` }), { code: 'ISSUER_MISMATCH' });
  assert.equal(saved.auth.state, state);
  assert.equal(f.calls.length, before);
  await assert.rejects(f.client.completeAuth({ error: 'access_denied', state, iss: BROKER }), { code: 'AUTH_CANCELLED' });
  assert.equal(saved.auth, null);
  assert.equal(saved.client, null);
  assert.equal(saved.tokens, null);
  assert.equal(f.calls.length, before, 'a valid provider error does not exchange a code or call the broker');
  await assert.rejects(f.client.completeAuth({ error: 'access_denied', state, iss: BROKER }), { code: 'AUTH_NOT_PENDING' });
});

test('expired or contradictory provider responses cannot consume a fresh request or exchange tokens', async () => {
  const f = fixture();
  const url = await f.begin(), state = url.searchParams.get('state');
  await assert.rejects(f.client.completeAuth({ error: 'access_denied', code: CODE, state }), { code: 'INVALID_RESPONSE' });
  assert.equal(f.client.exportState().auth.state, state);
  await assert.rejects(f.client.completeAuth({ error: '', state }), { code: 'INVALID_RESPONSE' });
  f.advance(10 * 60_000);
  await assert.rejects(f.client.completeAuth({ error: 'access_denied', state }), { code: 'AUTH_EXPIRED' });
  assert.equal(f.calls.some(call => call.url === TOKEN), false);
});

test('valid provider failures are consumed with safe codes and require a successful checkpoint', async () => {
  const f = fixture();
  const url = await f.begin();
  await assert.rejects(f.client.completeAuth({ error: 'invalid_scope', state: url.searchParams.get('state') }), { code: 'AUTH_FAILED' });
  assert.equal(f.client.exportState().auth, null);
  assert.equal(f.calls.some(call => call.url === TOKEN), false);
  let reject = false;
  const failedSave = fixture({ onStateChange: async () => { if (reject) throw new Error('fixture-only storage failure'); } });
  const pending = await failedSave.begin();
  reject = true;
  await assert.rejects(failedSave.client.completeAuth({ error: 'access_denied', state: pending.searchParams.get('state') }), { code: 'STATE_PERSISTENCE_FAILED' });
  await assert.rejects(failedSave.client.prepareForRequest(), { code: 'STATE_PERSISTENCE_FAILED' });
  assert.equal(failedSave.calls.some(call => call.url === TOKEN), false);
});

test('SSE priming events and every standard line ending work across byte boundaries without waiting for stream close', async () => {
  for (const ending of ['\n', '\r', '\r\n']) {
    let canceled = false;
    const f = fixture({ toolHandler({ body }) {
      const result = { jsonrpc: '2.0', id: body.id, result: { structuredContent: { data: { label: 'fixture €' } } } };
      const text = `id: primer${ending}data:${ending}${ending}: keepalive${ending}${ending}data: ${JSON.stringify(result)}${ending}${ending}`;
      const bytes = new TextEncoder().encode(text);
      return new Response(new ReadableStream({
        start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); },
        cancel() { canceled = true; },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    } });
    await f.connect();
    assert.deepEqual(await f.client.callTool('get_accounts'), { data: { label: 'fixture €' } });
    assert.equal(canceled, true);
  }
});

test('server pings during initialization receive a bounded authenticated reply using the new response session', async () => {
  const replies = [];
  const f = fixture({ intercept({ body, headers }) {
    if (body?.id === 'initial-ping' && Object.hasOwn(body, 'result')) {
      replies.push(body);
      assert.equal(headers.get('Authorization'), `Bearer ${ACCESS}`);
      assert.equal(headers.get('MCP-Protocol-Version'), '2025-03-26');
      assert.equal(headers.get('Mcp-Session-Id'), 'fixture-session-id');
      return new Response(null, { status: 202 });
    }
    if (body?.method === 'initialize' && headers.has('Authorization')) {
      const ping = { jsonrpc: '2.0', id: 'initial-ping', method: 'ping' };
      const initialized = { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } };
      return new Response(`data: ${JSON.stringify(ping)}\n\ndata: ${JSON.stringify(initialized)}\n\n`, { headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'fixture-session-id' } });
    }
  } });
  await f.connect();
  assert.equal(f.client.connected(), true);
  assert.deepEqual(replies, [{ jsonrpc: '2.0', id: 'initial-ping', result: {} }]);
});

test('unsupported server capabilities receive method-not-found without invoking client tools or exposing arguments', async () => {
  let reply;
  const f = fixture({ intercept({ body, headers }) {
    if (body?.id === 'unsupported-capability' && body.error) {
      reply = body;
      assert.equal(headers.get('Mcp-Session-Id'), 'fixture-session-id');
      return new Response(null, { status: 202 });
    }
  }, toolHandler({ body }) {
    const request = { jsonrpc: '2.0', id: 'unsupported-capability', method: 'sampling/createMessage', params: { messages: ['not executed or echoed'] } };
    return new Response(`data: ${JSON.stringify(request)}\n\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { data: {} } } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await f.connect();
  await f.client.callTool('get_accounts');
  assert.deepEqual(reply, { jsonrpc: '2.0', id: 'unsupported-capability', error: { code: -32601, message: 'Method not found' } });
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
});

test('protocol replies are capped per response and a dispatched write is never replayed', async () => {
  let replies = 0;
  const f = fixture({ intercept({ body }) {
    if (typeof body?.id === 'string' && body.id.startsWith('ping-') && Object.hasOwn(body, 'result')) { replies += 1; return new Response(null, { status: 202 }); }
  }, toolHandler() {
    return new Response(Array.from({ length: 17 }, (_, n) => `data: ${JSON.stringify({ jsonrpc: '2.0', id: `ping-${n}`, method: 'ping' })}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await f.connect();
  await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'RESPONSE_TOO_LARGE', uncertain: true });
  assert.equal(replies, 16);
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
});

test('shutdown permits only protocol replies needed to finish the already-dispatched order', async () => {
  let f, replies = 0;
  f = fixture({ intercept({ body }) {
    if (body?.id === 'draining-ping' && Object.hasOwn(body, 'result')) { replies += 1; return new Response(null, { status: 202 }); }
  }, toolHandler({ body }) {
    f.client.beginShutdown();
    return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 'draining-ping', method: 'ping' })}\n\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { data: { order: { id: 'fixture-accepted', state: 'queued' } } } } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await f.connect();
  assert.equal((await f.client.callTool('place_equity_order', order)).data.order.id, 'fixture-accepted');
  assert.equal(replies, 1);
  await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'LOCAL_SHUTDOWN', uncertain: false });
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
});

test('a protocol reply uses the original deadline instead of extending a dispatched order indefinitely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release, entered, replyEntered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const replyStarted = new Promise(resolve => { replyEntered = resolve; });
  const f = fixture({ intercept({ body, init }) {
    if (body?.id === 'deadline-ping' && Object.hasOwn(body, 'result')) {
      replyEntered();
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('fixture abort', 'AbortError')), { once: true }));
    }
  }, async toolHandler() {
    entered(); await gate;
    return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 'deadline-ping', method: 'ping' })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  await f.connect();
  const pending = f.client.callTool('place_equity_order', order);
  const rejected = assert.rejects(pending, { code: 'TIMEOUT', uncertain: true });
  await started;
  t.mock.timers.tick(20_000);
  release(); await replyStarted;
  t.mock.timers.tick(5_000);
  await rejected;
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
});

test('failed protocol authentication cannot mark an already-dispatched order as definitely unsent', async () => {
  for (const write of [true, false]) {
    const f = fixture({ intercept({ body }) {
      if (body?.id === 'rejected-ping' && Object.hasOwn(body, 'result')) return new Response(null, { status: 401 });
    }, toolHandler() {
      return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 'rejected-ping', method: 'ping' })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    } });
    await f.connect();
    await assert.rejects(f.client.callTool(write ? 'place_equity_order' : 'get_accounts', write ? order : {}), { code: 'AUTH_REQUIRED', uncertain: write });
    assert.equal(f.client.connected(), false);
    assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
  }
});

test('refresh failures that clear credentials report an explicit authorization failure without sending a trade', async () => {
  for (const status of [400, 401, 503]) {
    const f = fixture({ tokenHandler({ tokenCount }) {
      return tokenCount === 1 ? json({ access_token: ACCESS, refresh_token: REFRESH, token_type: 'Bearer', expires_in: 3600 }) : json({ error: 'invalid_grant' }, status);
    } });
    await f.connect(); f.advance(3_590_000);
    await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'AUTH_REQUIRED', status, uncertain: false });
    assert.equal(f.client.exportState().tokens, null);
    assert.equal(f.calls.filter(call => call.url === TOKEN).length, 2);
    assert.equal(f.calls.some(call => call.body?.method === 'tools/call'), false);
  }
  const generic = fixture({ toolHandler: () => json({ error: 'ordinary input error' }, 400) });
  await generic.connect();
  await assert.rejects(generic.client.callTool('get_accounts'), { code: 'BROKER_HTTP', status: 400 });
  assert.equal(generic.client.connected(), true, 'an unrelated tool HTTP400 is not reclassified as revoked authorization');
});

test('pre-dispatch state checkpoint failure is not mislabeled as an unknown order outcome', async () => {
  let rejectSave = false;
  const f = fixture({ onStateChange: async () => { if (rejectSave) throw new Error('fixture storage unavailable'); } });
  await f.connect(); rejectSave = true;
  await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'STATE_PERSISTENCE_FAILED', uncertain: false });
  assert.equal(f.calls.some(call => call.body?.method === 'tools/call'), false);
});

test('transient MCP setup after successful OAuth preserves the grant and resumes only on the next account read', async () => {
  for (const status of [404, 429, 503, 'network']) {
    let failed = false, saved;
    const f = fixture({ onStateChange: async state => { saved = structuredClone(state); }, intercept({ body }) {
      if (body?.method === 'tools/list' && !failed) {
        failed = true;
        if (status === 'network') throw new Error('fixture network unavailable');
        return new Response(null, { status });
      }
    } });
    await f.connect();
    assert.equal(f.client.connected(), false);
    assert.ok(saved.tokens);
    assert.equal(saved.auth, null);
    assert.equal(saved.ready, false);
    assert.equal(saved.session, null);
    assert.deepEqual(saved.tools, []);
    assert.equal(f.calls.filter(call => call.body?.method === 'initialize' && call.headers.has('Authorization')).length, 1);
    const restored = fixture({ initialState: saved });
    assert.equal(await restored.client.prepareForRequest(), true);
    assert.deepEqual(await restored.client.callTool('get_accounts'), { data: { accounts: [] } });
    assert.equal(restored.calls.some(call => call.url === TOKEN || call.url === REG), false);
    assert.equal(restored.calls.filter(call => call.body?.method === 'tools/call').length, 1);
  }
});

test('token exchange rejection and permanent MCP initialization failures still fail closed', async () => {
  for (const scenario of ['token', 'authorization', 'schema', 'empty-session']) {
    const f = fixture({ intercept({ url, body, headers }) {
      if (scenario === 'token' && url === TOKEN) return new Response(null, { status: 503 });
      if (body?.method === 'tools/list' && scenario === 'authorization') return new Response(null, { status: 401 });
      if (body?.method === 'tools/list' && scenario === 'schema') return json({ jsonrpc: '2.0', id: body.id, result: { tools: 'invalid' } });
      if (body?.method === 'initialize' && headers.has('Authorization') && scenario === 'empty-session') return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }, 200, { 'Mcp-Session-Id': '' });
    } });
    await assert.rejects(f.connect());
    assert.equal(f.client.exportState().tokens, null, scenario);
    assert.equal(f.client.connected(), false);
    assert.equal(f.calls.some(call => call.body?.method === 'tools/call'), false);
  }
});

test('conflicting JSON-RPC replies do not become successful writes', async () => {
  for (const shape of ['duplicate', 'both']) {
    const f = fixture({ toolHandler: ({ body }) => {
      const success = { jsonrpc: '2.0', id: body.id, result: { structuredContent: { data: { order: { state: 'queued' } } } } };
      const err = { code: -32603, message: 'fixture failure' };
      return json(shape === 'duplicate' ? [success, { jsonrpc: '2.0', id: body.id, error: err }] : { ...success, error: err });
    } });
    await f.connect();
    await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'INVALID_RESPONSE', uncertain: true });
    assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
  }
});

test('an SSE event truncated before its blank line is an uncertain write', async () => {
  for (const ending of ['', '\n', '\r\n']) {
    const f = fixture({ toolHandler: ({ body }) => new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { data: { order: { state: 'queued' } } } } })}${ending}`, { headers: { 'Content-Type': 'text/event-stream' } }) });
    await f.connect();
    await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'INVALID_RESPONSE', uncertain: true });
    assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
  }
});

test('later machine-readable failure blocks cannot be ignored after a successful result', async () => {
  for (const structured of [false, true]) {
    const f = fixture({ toolHandler: ({ body }) => {
      const success = { data: { order: { state: 'queued' } } };
      const failure = { success: false, error: `fixture error ${ACCESS}` };
      const result = { ...(structured ? { structuredContent: success } : {}), content: [success, failure].map(value => ({ type: 'text', text: JSON.stringify(value) })) };
      return json({ jsonrpc: '2.0', id: body.id, result });
    } });
    await f.connect();
    const error = await f.client.callTool('place_equity_order', order).catch(error => error);
    assert.equal(error.code, 'BROKER_TOOL_ERROR'); assert.equal(error.uncertain, true);
    assert.ok(!JSON.stringify(error.details).includes(ACCESS));
    assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
  }
});

test('conflicting unstructured machine-readable results are refused', async () => {
  const f = fixture({ toolHandler: ({ body }) => json({ jsonrpc: '2.0', id: body.id, result: { content: [1, 2].map(id => ({ type: 'text', text: JSON.stringify({ data: { order: { id } } }) })) } }) });
  await f.connect();
  await assert.rejects(f.client.callTool('place_equity_order', order), { code: 'INVALID_RESPONSE', uncertain: true });
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 1);
});

test('sign-in transport failures identify discovery and allowlisted TLS cause without raw messages', async()=>{
 const f=fixture({intercept(){throw new TypeError('secret message',{cause:Object.assign(new Error('private token value'),{code:'UNABLE_TO_VERIFY_LEAF_SIGNATURE'})});}});
 await assert.rejects(f.client.beginAuth(),e=>{assert.equal(e.code,'NETWORK');assert.equal(e.uncertain,false);assert.match(e.message,/connection discovery failed: certificate chain not trusted/);assert.doesNotMatch(e.message,/secret|private token/);return true;});assert.equal(f.calls.length,1);
});
test('registration transport failures identify registration rather than callback',async()=>{
 const f=fixture({intercept({url}){if(url===REG)throw new TypeError('private data',{cause:new AggregateError([Object.assign(new Error('hidden'),{code:'ECONNRESET'})])});}});
 await assert.rejects(f.client.beginAuth(),e=>{assert.equal(e.code,'NETWORK');assert.match(e.message,/client registration failed: connection reset/);assert.doesNotMatch(e.message,/private data|hidden/);return true;});
});
test('connection probe uses only public unauthenticated endpoints and fixed output',async()=>{
 const {checkConnection}=await import('../local/diagnose-connection.mjs');const calls=[];
 const rows=await checkConnection(async(url,init)=>{calls.push({url,init});if(url===BROKER)return new Response(null,{status:401,headers:{'WWW-Authenticate':'secret-looking-value'}});if(url==='https://api.robinhood.com/')return new Response(null,{status:405});throw new TypeError('secret failure',{cause:Object.assign(new Error('secret'),{code:'ENOTFOUND'})});});
 assert.deepEqual(calls.map(c=>c.url),[BROKER,RESOURCE,AS,'https://api.robinhood.com/']);assert.equal(JSON.parse(calls[0].init.body).method,'initialize');assert.ok(calls.every(c=>!new Headers(c.init.headers).has('authorization')&&!new Headers(c.init.headers).has('cookie')&&c.init.redirect==='manual'));assert.match(rows[0],/HTTP 401/);assert.match(rows[1],/DNS lookup failed/);assert.match(rows[2],/DNS lookup failed/);assert.match(rows[3],/HTTP 405.*reachability only/);assert.equal(calls[3].init.method,'HEAD');assert.equal(calls[3].init.body,undefined);assert.ok(!calls.some(c=>c.url===TOKEN||c.url===REG));assert.doesNotMatch(rows.join(' '),/secret/);
});
test('network diagnostics refuse arbitrary codes and cycles',async()=>{
 const {networkReason}=await import('../local/network-diagnostics.mjs');assert.equal(networkReason({code:'token-value',message:'private error'}),'unclassified transport failure');const cyclic={};cyclic.cause=cyclic;assert.equal(networkReason(cyclic),'unclassified transport failure');
});

test('a failed callback token exchange retains its fixed stage and safe transport cause without replay', async () => {
  const { oauthCallbackResult } = await import('../lib/oauth-callback.mjs');
  const { callbackDiagnostic } = await import('../local/network-diagnostics.mjs');
  const f = fixture({ tokenHandler() {
    throw new TypeError(`private provider message ${CODE}`, {
      cause: Object.assign(new Error(`private proxy ${CLIENT_SECRET}`), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }),
    });
  } });
  const error = await f.connect().catch(error => error);
  assert.equal(error.code, 'NETWORK');
  assert.equal(error.callbackStage, 'token_exchange');
  assert.equal(oauthCallbackResult(error), 'token_exchange_network');
  assert.equal(callbackDiagnostic(error), 'Robinhood authorization exchange failed: certificate chain not trusted (UNABLE_TO_VERIFY_LEAF_SIGNATURE).');
  for (const secret of [CODE, CLIENT_SECRET, 'private provider message', 'private proxy']) {
    assert.ok(!`${error.message} ${JSON.stringify(error)} ${callbackDiagnostic(error)}`.includes(secret));
  }
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 1);
  assert.equal(f.calls.filter(call => call.url === BROKER && call.headers.has('Authorization')).length, 0);
  assert.equal(f.client.exportState().tokens, null);
});

test('callback HTTP failures identify token exchange without exposing the provider response', async () => {
  const { oauthCallbackResult } = await import('../lib/oauth-callback.mjs');
  const { callbackDiagnostic } = await import('../local/network-diagnostics.mjs');
  const f = fixture({ tokenHandler: () => json({ error: 'invalid_grant', error_description: CODE }, 400) });
  const error = await f.connect().catch(error => error);
  assert.equal(error.callbackStage, 'token_exchange');
  assert.equal(oauthCallbackResult(error), 'token_exchange_http');
  assert.equal(callbackDiagnostic(error), 'Robinhood authorization exchange failed: HTTP 400.');
  assert.ok(!`${error.message} ${JSON.stringify(error)}`.includes(CODE));
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 1);
  assert.equal(f.client.connected(), false);
});

test('a permanent post-authorization protocol failure is labeled as trading-session setup', async () => {
  const { oauthCallbackResult } = await import('../lib/oauth-callback.mjs');
  const { callbackDiagnostic } = await import('../local/network-diagnostics.mjs');
  const f = fixture({ intercept({ url, headers, body }) {
    if (url === BROKER && headers.has('Authorization') && body.method === 'initialize') {
      return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: 'unsupported-fixture-version' } });
    }
  } });
  const error = await f.connect().catch(error => error);
  assert.equal(error.code, 'UNSUPPORTED_PROTOCOL');
  assert.equal(error.callbackStage, 'mcp_setup');
  assert.equal(oauthCallbackResult(error), 'mcp_setup_failed');
  assert.equal(callbackDiagnostic(error), 'Robinhood trading-session setup failed: the service selected an unsupported protocol version.');
  assert.equal(f.calls.filter(call => call.url === TOKEN).length, 1);
  assert.equal(f.calls.filter(call => call.body?.method === 'tools/call').length, 0);
  assert.equal(f.client.exportState().tokens, null);
});
