import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { networkMessage, networkReason, safeNetworkReason } from './network-diagnostics.mjs';

// Official endpoint documented at robinhood.com/us/en/support/articles/onboarding-an-external-agent/.
const MCP_URL = 'https://agent.robinhood.com/mcp/trading';
const RESOURCE_METADATA_URL = 'https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading';
const REQUESTED_PROTOCOL = '2025-03-26';
const SUPPORTED_PROTOCOLS = new Set(['2025-03-26', '2025-06-18', '2025-11-25']);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_STATE_BYTES = 1_500_000;
const REQUEST_TIMEOUT_MS = 25_000;
const AUTH_TTL_MS = 10 * 60_000;
const MAX_SCOPE_LENGTH = 4096;
const MAX_SCOPE_TOKENS = 128;
const MAX_SERVER_REQUESTS = 16;
const OAUTH_SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]{1,255}$/;
const SECRET_KEY = /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|code[_-]?verifier|authorization|password)$/i;

export class RobinhoodMCPError extends Error {
  constructor(message, code, { status, uncertain = false, transportReason } = {}) {
    super(message);
    this.name = 'RobinhoodMCPError';
    this.code = code;
    if (status !== undefined) this.status = status;
    this.uncertain = uncertain;
    if (safeNetworkReason(transportReason)) this.transportReason = transportReason;
  }
}

function fail(message, code, options) {
  return new RobinhoodMCPError(message, code, options);
}

function brokerUrl(value, label) {
  let url;
  try { url = new URL(value); } catch { throw fail(`Robinhood supplied an invalid ${label} URL.`, 'UNTRUSTED_ENDPOINT'); }
  if (url.protocol !== 'https:' || (url.port && url.port !== '443') ||
      (url.hostname !== 'robinhood.com' && !url.hostname.endsWith('.robinhood.com')) ||
      url.username || url.password || url.hash) {
    throw fail(`Refused an untrusted ${label} URL. Only HTTPS Robinhood endpoints are allowed.`, 'UNTRUSTED_ENDPOINT');
  }
  return url.toString();
}

function loopbackOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('baseUrl must be an HTTP loopback origin.'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new TypeError('baseUrl must be an HTTP loopback origin, for example http://127.0.0.1:4179.');
  }
  return url.origin;
}

function applicationOrigin(value, trustedOrigin) {
  if (trustedOrigin === undefined) return loopbackOrigin(value);
  if (typeof value !== 'string' || typeof trustedOrigin !== 'string') throw new TypeError('trustedOrigin must be a server-configured canonical HTTPS origin.');
  let configured, supplied;
  try { configured = new URL(trustedOrigin); supplied = new URL(value); }
  catch { throw new TypeError('trustedOrigin must be a server-configured canonical HTTPS origin.'); }
  const valid = url => url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' && !url.port;
  if (!valid(configured) || !valid(supplied) || configured.origin !== supplied.origin || trustedOrigin.replace(/\/$/, '') !== configured.origin) {
    throw new TypeError('baseUrl must exactly match the server-configured trustedOrigin HTTPS origin.');
  }
  return configured.origin;
}

function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function b64url(bytes) { return Buffer.from(bytes).toString('base64url'); }
function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function canonicalResource(value) {
  try { return new URL(value).toString().replace(/\/$/, ''); }
  catch { throw fail('Robinhood returned invalid resource or issuer metadata.', 'INVALID_METADATA'); }
}
function issuerIdentifier(value) {
  if (typeof value !== 'string' || !value || /[\x00-\x20\x7F]/.test(value)) throw fail('Robinhood returned an invalid authorization issuer.', 'INVALID_METADATA');
  brokerUrl(value, 'authorization issuer');
  if (new URL(value).search) throw fail('Robinhood returned an invalid authorization issuer.', 'INVALID_METADATA');
  // RFC 8414 and RFC 9207 require exact string equality. Validation must not
  // fold host case, remove default ports, or change the issuer's trailing slash.
  return value;
}
function metadataList(value, fallback, label, code = 'INVALID_METADATA') {
  const list = value === undefined ? fallback : value;
  if (!Array.isArray(list) || list.length > 128 || list.some(item => typeof item !== 'string' || !/^[\x20-\x7E]{1,255}$/.test(item))) {
    throw fail(`Robinhood returned invalid ${label}.`, code);
  }
  return [...new Set(list)];
}
function usableSecret(value) { return typeof value === 'string' && value.length > 0 && value.length < 65_536 && !/[\r\n]/.test(value); }
function explicitFailure(value) {
  return isRecord(value) && (
    value.isError === true || value.success === false || value.ok === false ||
    (typeof value.status === 'string' && ['error', 'failed', 'failure', 'rejected'].includes(value.status.toLowerCase())) ||
    (Object.hasOwn(value, 'error') && value.error !== null && value.error !== undefined && value.error !== false && value.error !== '')
  );
}

function bearerChallenge(header) {
  const invalid = () => { throw fail('Robinhood returned an invalid authentication challenge.', 'INVALID_METADATA'); };
  if (header.length > 16_384 || /[\r\n]/.test(header)) invalid();
  // Commas delimit parameters and challenges, but may also occur inside a
  // quoted value. Keep those values intact before recognizing auth schemes.
  const parts = [];
  let start = 0, quoted = false, escaped = false;
  for (let index = 0; index < header.length; index += 1) {
    const character = header[index];
    if (escaped) { escaped = false; continue; }
    if (quoted && character === '\\') { escaped = true; continue; }
    if (character === '"') quoted = !quoted;
    if (!quoted && character === ',') { parts.push(header.slice(start, index).trim()); start = index + 1; }
  }
  if (quoted || escaped) invalid();
  parts.push(header.slice(start).trim());
  let scheme, bearer;
  for (const part of parts) {
    if (!part) continue;
    let parameter = part;
    if (!/^[!#$%&'*+.^_`|~\w-]+\s*=/.test(part)) {
      const challenge = part.match(/^([!#$%&'*+.^_`|~\w-]+)(?:[ \t]+(.*))?$/);
      if (!challenge) invalid();
      scheme = challenge[1].toLowerCase();
      parameter = challenge[2] ?? '';
      if (scheme === 'bearer') {
        if (bearer) invalid(); // Multiple Bearer challenges are ambiguous.
        bearer = Object.create(null);
      }
    }
    if (scheme !== 'bearer' || !parameter) continue;
    const matched = parameter.match(/^([!#$%&'*+.^_`|~\w-]+)[ \t]*=[ \t]*(?:"((?:[^"\\\r\n]|\\[\x20-\x7E])*)"|([!#$%&'*+.^_`|~\w-]+))$/);
    if (!matched) invalid();
    const name = matched[1].toLowerCase();
    if (Object.hasOwn(bearer, name)) invalid();
    bearer[name] = matched[2] === undefined ? matched[3] : matched[2].replace(/\\([\x20-\x7E])/g, '$1');
  }
  return bearer ?? Object.create(null);
}

function tradingScopes(resource, challenge) {
  const invalid = () => { throw fail('Robinhood returned invalid OAuth scope metadata.', 'INVALID_METADATA'); };
  const validate = scopes => {
    if (!Array.isArray(scopes) || scopes.length > MAX_SCOPE_TOKENS ||
        scopes.some(scope => typeof scope !== 'string' || !OAUTH_SCOPE_TOKEN.test(scope)) ||
        scopes.join(' ').length > MAX_SCOPE_LENGTH) invalid();
    return [...new Set(scopes)].join(' ');
  };
  const available = resource.scopes_supported === undefined ? '' : validate(resource.scopes_supported);
  // MCP scope selection treats the resource challenge as authoritative, even
  // if its scopes differ from resource metadata. Otherwise use only the PRM
  // scopes; authorization-server scopes may describe unrelated resources.
  // Scope names are opaque: Robinhood currently advertises only "internal".
  if (challenge.scope !== undefined) {
    if (challenge.scope.length > MAX_SCOPE_LENGTH) invalid();
    return validate(challenge.scope.split(' '));
  }
  return available;
}

function restoredState(input, baseOrigin) {
  let state;
  try {
    if (input?.tokens && input.tokens.expiresAt !== null && !Number.isFinite(input.tokens.expiresAt)) throw new Error('expiry');
    const encoded = JSON.stringify(input);
    if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > MAX_STATE_BYTES) throw new Error('size');
    state = JSON.parse(encoded);
  } catch { throw fail('The saved Robinhood connection state is invalid or too large. Reconnect to continue.', 'INVALID_SAVED_STATE'); }
  const invalid = () => { throw fail('The saved Robinhood connection state is invalid. Reconnect to continue.', 'INVALID_SAVED_STATE'); };
  const authMethods = ['none', 'client_secret_basic', 'client_secret_post'];
  const epoch = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
  if (!isRecord(state) || state.version !== 1 || state.endpoint !== MCP_URL || state.baseOrigin !== baseOrigin ||
      !Number.isSafeInteger(state.sequence) || state.sequence < 0 || !Number.isSafeInteger(state.generation) || state.generation < 0 ||
      typeof state.ready !== 'boolean' || !SUPPORTED_PROTOCOLS.has(state.protocol)) invalid();
  if (state.metadata !== null) {
    const metadata = state.metadata;
    if (!isRecord(metadata) || !authMethods.includes(metadata.authMethod) || typeof metadata.scope !== 'string' || metadata.scope.length > 4096 ||
        /[\r\n]/.test(metadata.scope) || typeof metadata.refreshSupported !== 'boolean' || typeof metadata.issuerParameterSupported !== 'boolean') invalid();
    try {
      for (const field of ['authorizationEndpoint', 'tokenEndpoint', 'registrationEndpoint']) brokerUrl(metadata[field], `saved ${field}`);
      issuerIdentifier(metadata.issuer);
      if (metadata.authMethods !== undefined) metadataList(metadata.authMethods, [], 'saved token authentication methods');
    } catch { invalid(); }
  }
  if (state.client !== null) {
    if (!isRecord(state.client) || !usableSecret(state.client.id) || !authMethods.includes(state.client.authMethod) || !state.metadata) invalid();
    if (state.client.secret !== undefined && state.client.secret !== null && !usableSecret(state.client.secret)) invalid();
    if (state.client.authMethod !== 'none' && !usableSecret(state.client.secret)) invalid();
  }
  if (state.tokens !== null) {
    if (!isRecord(state.tokens) || !usableSecret(state.tokens.accessToken) ||
        (state.tokens.refreshToken !== null && !usableSecret(state.tokens.refreshToken)) ||
        (state.tokens.expiresAt !== null && !epoch(state.tokens.expiresAt)) || !state.client || !state.metadata) invalid();
    state.tokens.expiresAt = state.tokens.expiresAt === null ? Infinity : state.tokens.expiresAt;
  }
  if (state.auth !== null) {
    if (!isRecord(state.auth) || typeof state.auth.state !== 'string' || typeof state.auth.verifier !== 'string' ||
        !/^[A-Za-z0-9_-]{32,128}$/.test(state.auth.state) || !/^[A-Za-z0-9_-]{43,128}$/.test(state.auth.verifier) ||
        state.auth.redirectUri !== `${baseOrigin}/oauth/callback` || !epoch(state.auth.expiresAt) ||
        state.auth.generation !== state.generation || !state.client || !state.metadata || state.tokens || state.ready) invalid();
  }
  if (state.session !== null && (typeof state.session !== 'string' || !/^[\x21-\x7E]{1,2048}$/.test(state.session) || !state.tokens)) invalid();
  if (!Array.isArray(state.tools) || state.tools.length > 2000) invalid();
  const names = new Set();
  for (const tool of state.tools) {
    if (!isRecord(tool) || typeof tool.name !== 'string' || !/^[A-Za-z0-9_.-]{1,200}$/.test(tool.name) ||
        names.has(tool.name) || !isRecord(tool.inputSchema) || typeof tool.description !== 'string' || !isRecord(tool.annotations)) invalid();
    names.add(tool.name);
  }
  if (state.ready && (!state.tokens || !state.client || !state.metadata || state.auth)) invalid();
  return state;
}

function checkSchema(value, schema, path = 'arguments', root = schema, depth = 0) {
  if (depth > 30) throw fail('The broker tool schema is too deeply nested.', 'UNSUPPORTED_SCHEMA');
  if (schema === true || schema == null) return;
  if (schema === false) throw fail(`${path} is not permitted by the broker.`, 'INVALID_ARGUMENTS');
  if (!isRecord(schema)) throw fail('Robinhood returned an invalid tool schema.', 'INVALID_SCHEMA');
  if (schema.$ref) {
    if (typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#/')) throw fail('Remote tool schema references are not supported.', 'UNSUPPORTED_SCHEMA');
    let target = root;
    for (const token of schema.$ref.slice(2).split('/')) target = target?.[token.replace(/~1/g, '/').replace(/~0/g, '~')];
    if (!target) throw fail('Robinhood returned an unresolved tool schema reference.', 'INVALID_SCHEMA');
    checkSchema(value, target, path, root, depth + 1);
  }
  for (const child of schema.allOf ?? []) checkSchema(value, child, path, root, depth + 1);
  for (const kind of ['anyOf', 'oneOf']) {
    if (!schema[kind]) continue;
    const matches = schema[kind].filter(child => {
      try { checkSchema(value, child, path, root, depth + 1); return true; } catch (error) {
        if (error.code !== 'INVALID_ARGUMENTS') throw error;
        return false;
      }
    }).length;
    if (matches === 0 || (kind === 'oneOf' && matches !== 1)) throw fail(`${path} does not match the broker's accepted types.`, 'INVALID_ARGUMENTS');
  }
  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) throw fail(`${path} is not an accepted value.`, 'INVALID_ARGUMENTS');
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) throw fail(`${path} is not an accepted value.`, 'INVALID_ARGUMENTS');
  const types = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : [];
  const fits = type => ({
    null: value === null, object: isRecord(value), array: Array.isArray(value),
    string: typeof value === 'string', boolean: typeof value === 'boolean',
    number: typeof value === 'number' && Number.isFinite(value),
    integer: Number.isSafeInteger(value),
  })[type] === true;
  if (types.length && !types.some(fits)) throw fail(`${path} has the wrong type.`, 'INVALID_ARGUMENTS');
  if (isRecord(value)) {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key) || value[key] === undefined) throw fail(`${path}.${key} is required by Robinhood.`, 'INVALID_ARGUMENTS');
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') throw fail('Unsafe argument property.', 'INVALID_ARGUMENTS');
      if (schema.properties && Object.hasOwn(schema.properties, key)) checkSchema(item, schema.properties[key], `${path}.${key}`, root, depth + 1);
      else if (schema.additionalProperties === false) throw fail(`${path}.${key} is not accepted by Robinhood.`, 'INVALID_ARGUMENTS');
      else if (isRecord(schema.additionalProperties)) checkSchema(item, schema.additionalProperties, `${path}.${key}`, root, depth + 1);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) throw fail(`${path} has too few items.`, 'INVALID_ARGUMENTS');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw fail(`${path} has too many items.`, 'INVALID_ARGUMENTS');
    if (schema.items) value.forEach((item, index) => checkSchema(item, schema.items, `${path}[${index}]`, root, depth + 1));
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (schema.minimum !== undefined && value < schema.minimum) ||
        (schema.maximum !== undefined && value > schema.maximum)) throw fail(`${path} is outside the broker's allowed range.`, 'INVALID_ARGUMENTS');
  }
  if (typeof value === 'string') {
    if ((schema.minLength !== undefined && value.length < schema.minLength) ||
        (schema.maxLength !== undefined && value.length > schema.maxLength)) throw fail(`${path} has an invalid length.`, 'INVALID_ARGUMENTS');
  }
}

/**
 * Official MCP transport. It neither chooses investments nor authorizes trades.
 * Local use defaults to loopback. Hosted use requires an explicit trustedOrigin
 * from server configuration, authenticated per-user isolation, and Origin/CSRF
 * checks. The caller owns reviewed confirmations and stable order references.
 * exportState() is SENSITIVE SERVER-ONLY data: encrypt it at rest, never return it
 * to a browser or log it. This module itself writes neither logs nor files.
 */
export class RobinhoodMCP {
  #baseUrl; #hosted; #fetch; #now; #metadata = null; #client = null; #tokens = null;
  #auth = null; #session = null; #protocol = REQUESTED_PROTOCOL; #tools = new Map();
  #sequence = 0; #generation = 0; #ready = false; #refreshPromise = null;
  #secrets = new Set();
  #onStateChange; #stateQueue = Promise.resolve(); #persistenceFailed = false;
  #shuttingDown = false;

  constructor({ baseUrl, trustedOrigin, initialState, onStateChange, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    this.#baseUrl = applicationOrigin(baseUrl, trustedOrigin);
    this.#hosted = trustedOrigin !== undefined;
    if (typeof fetchImpl !== 'function' || typeof now !== 'function') throw new TypeError('fetchImpl and now must be functions.');
    if (onStateChange !== undefined && typeof onStateChange !== 'function') throw new TypeError('onStateChange must be an async server persistence function.');
    this.#fetch = fetchImpl;
    this.#now = now;
    this.#onStateChange = onStateChange;
    if (initialState !== undefined && initialState !== null) {
      const state = restoredState(initialState, this.#baseUrl);
      this.#metadata = state.metadata; this.#client = state.client; this.#tokens = state.tokens;
      this.#auth = state.auth; this.#session = state.session; this.#protocol = state.protocol;
      this.#sequence = state.sequence; this.#generation = state.generation; this.#ready = state.ready;
      for (const secret of [this.#client?.secret, this.#tokens?.accessToken, this.#tokens?.refreshToken, this.#auth?.state, this.#auth?.verifier, this.#session]) if (typeof secret === 'string') this.#secrets.add(secret);
      this.#tools = new Map(state.tools.map(tool => [tool.name, this.#sanitize(tool)]));
    }
  }

  connected() {
    return !this.#persistenceFailed && this.#ready && !!this.#tokens && (this.#tokens.expiresAt > this.#now() || !!this.#tokens.refreshToken);
  }

  /** Sensitive credentials. Only pass this value to encrypted, per-user server storage. */
  exportState() {
    const state = structuredClone({ version: 1, endpoint: MCP_URL, baseOrigin: this.#baseUrl,
      metadata: this.#metadata, client: this.#client,
      tokens: this.#tokens ? { ...this.#tokens, expiresAt: Number.isFinite(this.#tokens.expiresAt) ? this.#tokens.expiresAt : null } : null,
      auth: this.#auth, session: this.#session, protocol: this.#protocol,
      tools: [...this.#tools.values()], sequence: this.#sequence, generation: this.#generation, ready: this.#ready,
    });
    if (Buffer.byteLength(JSON.stringify(state)) > MAX_STATE_BYTES) throw fail('The Robinhood connection state is too large to save safely.', 'STATE_TOO_LARGE');
    return state;
  }

  #requirePersistence() {
    if (this.#persistenceFailed) throw fail('The Robinhood connection could not be checkpointed safely. No further broker requests are allowed in this request.', 'STATE_PERSISTENCE_FAILED');
  }

  async #checkpoint() {
    this.#requirePersistence();
    if (!this.#onStateChange) return;
    let snapshot;
    try { snapshot = this.exportState(); }
    catch { this.#persistenceFailed = true; throw fail('The Robinhood connection state could not be saved safely.', 'STATE_PERSISTENCE_FAILED'); }
    const write = this.#stateQueue.then(async () => {
      this.#requirePersistence();
      await this.#onStateChange(snapshot);
    });
    this.#stateQueue = write.catch(() => {});
    try { await write; }
    catch {
      this.#persistenceFailed = true;
      throw fail('The Robinhood connection checkpoint failed. No further broker requests were sent after that failure.', 'STATE_PERSISTENCE_FAILED');
    }
  }

  /** Stop new dispatches while allowing an already-sent request to settle. */
  beginShutdown() { this.#shuttingDown = true; }

  /** Clear memory synchronously; await the returned promise when using durable persistence. */
  disconnect() {
    this.#generation += 1;
    this.#ready = false;
    this.#tokens = this.#auth = this.#client = this.#metadata = this.#session = null;
    this.#refreshPromise = null;
    this.#tools.clear();
    this.#secrets.clear();
    this.#protocol = REQUESTED_PROTOCOL;
    return this.#checkpoint();
  }

  /** Restore readiness without replaying a prior tools/call. Normally makes no network request. */
  async prepareForRequest() {
    this.#requirePersistence();
    if (!this.#tokens) return false;
    const generation = this.#generation;
    await this.#ensureToken();
    this.#current(generation);
    if (!this.#ready) {
      this.#session = null; this.#protocol = REQUESTED_PROTOCOL; this.#tools.clear();
      await this.#checkpoint();
      await this.#initialize(generation);
      this.#current(generation);
      this.#ready = true;
      await this.#checkpoint();
    }
    return this.connected();
  }

  listTools() {
    return [...this.#tools.values()].map(tool => structuredClone(tool));
  }

  getToolSchema(name) {
    const resolved = this.#resolve(name);
    return resolved ? structuredClone(this.#tools.get(resolved).inputSchema) : null;
  }

  #resolve(name) {
    if (typeof name !== 'string') return null;
    if (this.#tools.has(name)) return name;
    const prefixed = `robinhood_${name}`;
    return this.#tools.has(prefixed) ? prefixed : null;
  }

  #current(generation) {
    this.#requirePersistence();
    if (generation !== this.#generation) throw fail('This connection attempt was cancelled. Reconnect to continue.', 'CONNECTION_CHANGED');
  }

  #sanitize(value, depth = 0) {
    if (depth > 50) return '[Nested content omitted]';
    if (typeof value === 'string') {
      let text = value;
      for (const secret of this.#secrets) if (secret.length >= 8) text = text.split(secret).join('[REDACTED]');
      return text.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]');
    }
    if (Array.isArray(value)) return value.map(item => this.#sanitize(item, depth + 1));
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_KEY.test(key) ? '[REDACTED]' : this.#sanitize(item, depth + 1)]));
    return value;
  }

  async #request(url, init, consume, { parentSignal, onDispatch, protocolReply = false, stage } = {}) {
    this.#requirePersistence();
    // This code is deliberately excluded from callTool's uncertain-result codes:
    // it is raised before fetch, so no request was sent by this invocation.
    if (this.#shuttingDown && !protocolReply) throw fail('The local server is shutting down. This request was not sent.', 'LOCAL_SHUTDOWN', { status: 503, uncertain: false });
    const trusted = brokerUrl(url, 'broker');
    const controller = new AbortController();
    const abortWithParent = () => controller.abort();
    if (parentSignal?.aborted) controller.abort();
    else parentSignal?.addEventListener('abort', abortWithParent, { once: true });
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      if (controller.signal.aborted) throw fail(networkMessage(stage, null, true), 'TIMEOUT', { transportReason: 'request timed out or was aborted' });
      // This marks entry into the fetch adapter, not proof of network delivery.
      // An opaque adapter failure after this point remains an uncertain write.
      onDispatch?.();
      const response = await this.#fetch(trusted, { ...init, redirect: 'manual', signal: controller.signal });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw fail('Robinhood redirected a server request; the redirect was refused to protect credentials.', 'UNTRUSTED_REDIRECT');
      }
      if (response.redirected) throw fail('Unexpected broker redirect.', 'UNTRUSTED_REDIRECT');
      return await consume(response, controller.signal);
    } catch (error) {
      if (error instanceof RobinhoodMCPError) throw error;
      if (controller.signal.aborted) throw fail(networkMessage(stage, null, true), 'TIMEOUT', { transportReason: 'request timed out or was aborted' });
      throw fail(networkMessage(stage, error), 'NETWORK', { transportReason: networkReason(error) });
    } finally { clearTimeout(timer); parentSignal?.removeEventListener('abort', abortWithParent); }
  }

  async #readJson(response) {
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw fail('Robinhood returned an oversized response.', 'RESPONSE_TOO_LARGE');
    }
    if (!response.body) throw fail('Robinhood returned an empty response.', 'INVALID_RESPONSE');
    const reader = response.body.getReader();
    let size = 0;
    const chunks = [];
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) throw fail('Robinhood returned an oversized response.', 'RESPONSE_TOO_LARGE');
        chunks.push(value);
      }
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw fail('Robinhood returned malformed JSON.', 'INVALID_RESPONSE'); }
    } finally { await reader.cancel().catch(() => {}); }
  }

  async #json(url, init, label) {
    return this.#request(url, init, async response => {
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw fail(`${label} failed (HTTP ${response.status}). Reconnect or check Robinhood's account access requirements.`, 'BROKER_HTTP', { status: response.status });
      }
      return this.#readJson(response);
    }, { stage: label });
  }

  async #discover() {
    const id = ++this.#sequence;
    await this.#checkpoint();
    const challenge = await this.#request(MCP_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': REQUESTED_PROTOCOL },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: REQUESTED_PROTOCOL, capabilities: {}, clientInfo: { name: this.#hosted ? 'basket-studio' : 'basket-studio-local', version: '1.0.0' } } }),
    }, async response => {
      const header = response.headers.get('www-authenticate') ?? '';
      await response.body?.cancel().catch(() => {});
      if (response.status !== 401 && !response.ok) throw fail(`Robinhood connection discovery failed (HTTP ${response.status}).`, 'BROKER_HTTP', { status: response.status });
      return header;
    }, { stage: 'Robinhood connection discovery' });
    const bearer = bearerChallenge(challenge);
    const headers = { Accept: 'application/json', 'MCP-Protocol-Version': REQUESTED_PROTOCOL };
    const resourceCandidates = bearer.resource_metadata !== undefined
      ? [brokerUrl(bearer.resource_metadata, 'resource metadata')]
      : [RESOURCE_METADATA_URL, `${new URL(MCP_URL).origin}/.well-known/oauth-protected-resource`];
    let resource;
    for (const candidate of resourceCandidates) {
      try { resource = await this.#json(candidate, { headers }, 'Robinhood resource discovery'); break; }
      catch (error) { if (![404, 405].includes(error.status)) throw error; }
    }
    if (!resource) throw fail('Robinhood protected resource metadata is unavailable.', 'AUTH_UNAVAILABLE');
    if (!isRecord(resource) || canonicalResource(resource.resource ?? '') !== canonicalResource(MCP_URL)) throw fail('Robinhood metadata did not identify the expected trading resource.', 'INVALID_METADATA');
    if (!Array.isArray(resource.authorization_servers) || !resource.authorization_servers.length) throw fail('Robinhood has not published a usable authorization server.', 'INVALID_METADATA');
    const issuers = resource.authorization_servers.map(issuerIdentifier);
    const issuer = new URL(issuers[0]);
    const path = issuer.pathname.replace(/\/$/, '');
    const candidates = [...new Set([
      `${issuer.origin}/.well-known/oauth-authorization-server${path}`,
      `${issuer.origin}/.well-known/openid-configuration${path}`,
      `${issuer.origin}${path}/.well-known/openid-configuration`,
    ])];
    let metadata;
    for (const candidate of candidates) {
      try { metadata = await this.#json(candidate, { headers }, 'Robinhood authorization discovery'); break; }
      catch (error) { if (![404, 405].includes(error.status)) throw error; }
    }
    if (!metadata) throw fail('Robinhood authorization metadata is unavailable. No undocumented sign-in endpoints will be used.', 'AUTH_UNAVAILABLE');
    if (!isRecord(metadata) || metadata.issuer !== issuers[0]) throw fail('Robinhood authorization metadata has an unexpected issuer.', 'INVALID_METADATA');
    if (!metadata.registration_endpoint) throw fail('Robinhood does not advertise dynamic client registration for this connection. A supported registered client is required.', 'REGISTRATION_UNAVAILABLE');
    const authorizationEndpoint = brokerUrl(metadata.authorization_endpoint, 'authorization');
    const tokenEndpoint = brokerUrl(metadata.token_endpoint, 'token');
    const registrationEndpoint = brokerUrl(metadata.registration_endpoint, 'registration');
    if (!metadataList(metadata.code_challenge_methods_supported, [], 'PKCE methods').includes('S256')) throw fail('Robinhood did not advertise the required PKCE S256 authentication method.', 'AUTH_UNAVAILABLE');
    // RFC 8414 defaults omit refresh_token and require Basic client auth when
    // the corresponding metadata fields are absent.
    const grants = metadataList(metadata.grant_types_supported, ['authorization_code', 'implicit'], 'supported grant types');
    if (!grants.includes('authorization_code')) throw fail('Robinhood does not support this authorization-code connection.', 'AUTH_UNAVAILABLE');
    if (!metadataList(metadata.response_types_supported, undefined, 'supported response types').includes('code')) throw fail('Robinhood does not support authorization-code responses.', 'AUTH_UNAVAILABLE');
    const methods = metadataList(metadata.token_endpoint_auth_methods_supported, ['client_secret_basic'], 'token authentication methods');
    const authMethod = ['none', 'client_secret_basic', 'client_secret_post'].find(method => methods.includes(method));
    if (!authMethod) throw fail('Robinhood requires an unsupported client-authentication method.', 'AUTH_UNAVAILABLE');
    const scope = tradingScopes(resource, bearer);
    return { authorizationEndpoint, tokenEndpoint, registrationEndpoint, authMethod, authMethods: methods, scope,
      issuer: issuers[0], issuerParameterSupported: metadata.authorization_response_iss_parameter_supported === true,
      refreshSupported: grants.includes('refresh_token') };
  }

  async beginAuth() {
    await this.disconnect();
    const generation = this.#generation;
    const metadata = await this.#discover();
    this.#current(generation);
    const redirectUri = `${this.#baseUrl}/oauth/callback`;
    const applicationType = this.#hosted ? 'web' : 'native';
    const registration = await this.#json(metadata.registrationEndpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_name: this.#hosted ? 'Basket Studio' : 'Basket Studio (local)', application_type: applicationType, redirect_uris: [redirectUri], response_types: ['code'], grant_types: metadata.refreshSupported ? ['authorization_code', 'refresh_token'] : ['authorization_code'], token_endpoint_auth_method: metadata.authMethod, ...(metadata.scope ? { scope: metadata.scope } : {}) }),
    }, 'Robinhood client registration');
    this.#current(generation);
    if (!isRecord(registration) || !usableSecret(registration.client_id)) throw fail('Robinhood did not issue a usable client registration.', 'REGISTRATION_UNAVAILABLE');
    // RFC 7591 metadata defaults apply to responses as well as requests. An
    // omitted auth method is Basic, not an echo of our requested method.
    const authMethod = registration.token_endpoint_auth_method === undefined ? 'client_secret_basic' : registration.token_endpoint_auth_method;
    if (!['none', 'client_secret_basic', 'client_secret_post'].includes(authMethod) || !metadata.authMethods.includes(authMethod)) throw fail('Robinhood registered an unsupported client-authentication method.', 'REGISTRATION_UNAVAILABLE');
    if (authMethod !== 'none' && !usableSecret(registration.client_secret)) throw fail('Robinhood did not return the required client credential.', 'REGISTRATION_UNAVAILABLE');
    if (registration.redirect_uris !== undefined && (!Array.isArray(registration.redirect_uris) || !registration.redirect_uris.includes(redirectUri))) throw fail('Robinhood did not register this callback address.', 'REGISTRATION_UNAVAILABLE');
    if (!metadataList(registration.grant_types, ['authorization_code'], 'registered grant types', 'REGISTRATION_UNAVAILABLE').includes('authorization_code') ||
        !metadataList(registration.response_types, ['code'], 'registered response types', 'REGISTRATION_UNAVAILABLE').includes('code')) {
      throw fail('Robinhood did not register the required authorization-code flow.', 'REGISTRATION_UNAVAILABLE');
    }
    if (registration.application_type !== undefined && registration.application_type !== applicationType) throw fail('Robinhood registered a different application type for this callback.', 'REGISTRATION_UNAVAILABLE');
    if (registration.scope !== undefined) {
      const registeredScopes = typeof registration.scope === 'string' && registration.scope.length <= MAX_SCOPE_LENGTH
        ? registration.scope.split(' ') : null;
      if (!registeredScopes || registeredScopes.length > MAX_SCOPE_TOKENS || registeredScopes.some(scope => !OAUTH_SCOPE_TOKEN.test(scope)) ||
          (metadata.scope && metadata.scope.split(' ').some(scope => !registeredScopes.includes(scope)))) {
        throw fail('Robinhood did not register the scopes required by its trading resource.', 'REGISTRATION_UNAVAILABLE');
      }
    }
    const verifier = b64url(randomBytes(48));
    const state = b64url(randomBytes(32));
    this.#metadata = metadata;
    this.#client = { id: registration.client_id, secret: registration.client_secret, authMethod };
    this.#auth = { state, verifier, redirectUri, expiresAt: this.#now() + AUTH_TTL_MS, generation };
    this.#secrets.add(verifier);
    this.#secrets.add(state);
    if (registration.client_secret) this.#secrets.add(registration.client_secret);
    await this.#checkpoint();
    this.#current(generation);
    const authorizationUrl = new URL(metadata.authorizationEndpoint);
    const values = { response_type: 'code', client_id: this.#client.id, redirect_uri: redirectUri, state, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', resource: MCP_URL };
    if (metadata.scope) values.scope = metadata.scope;
    for (const [key, value] of Object.entries(values)) authorizationUrl.searchParams.set(key, value);
    return { authorizationUrl: authorizationUrl.toString(), authorizationExpiresAt: new Date(this.#auth.expiresAt).toISOString() };
  }

  async #tokenRequest(values) {
    const params = new URLSearchParams({ ...values, resource: MCP_URL });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    if (this.#client.authMethod === 'client_secret_basic') headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(this.#client.id)}:${encodeURIComponent(this.#client.secret)}`).toString('base64')}`;
    else {
      params.set('client_id', this.#client.id);
      if (this.#client.authMethod === 'client_secret_post') params.set('client_secret', this.#client.secret);
    }
    return this.#json(this.#metadata.tokenEndpoint, { method: 'POST', headers, body: params.toString() }, 'Robinhood authorization');
  }

  async #storeToken(data, previousRefreshToken) {
    if (!isRecord(data) || !usableSecret(data.access_token) || String(data.token_type).toLowerCase() !== 'bearer') throw fail('Robinhood returned an invalid access token response.', 'INVALID_TOKEN');
    const expiresIn = data.expires_in === undefined ? Infinity : Number(data.expires_in);
    if (!(expiresIn > 0) || (data.expires_in !== undefined && !Number.isFinite(expiresIn))) throw fail('Robinhood returned an invalid token expiry.', 'INVALID_TOKEN');
    const refreshToken = data.refresh_token ?? previousRefreshToken ?? null;
    if (refreshToken !== null && !usableSecret(refreshToken)) throw fail('Robinhood returned an invalid refresh token.', 'INVALID_TOKEN');
    this.#secrets.add(data.access_token);
    if (refreshToken) this.#secrets.add(refreshToken);
    this.#tokens = { accessToken: data.access_token, refreshToken, expiresAt: Number.isFinite(expiresIn) ? this.#now() + expiresIn * 1000 : Infinity };
    await this.#checkpoint();
  }

  async completeAuth({ code, state, iss, error } = {}) {
    this.#requirePersistence();
    const auth = this.#auth;
    if (!auth) throw fail('No sign-in is pending. Start a new Robinhood connection.', 'AUTH_NOT_PENDING');
    if (this.#now() >= auth.expiresAt) { this.#auth = null; await this.#checkpoint(); throw fail('Robinhood sign-in expired. Start a new connection.', 'AUTH_EXPIRED'); }
    if (!sameString(state, auth.state)) throw fail('Robinhood sign-in state did not match. The callback was refused.', 'STATE_MISMATCH');
    if (iss !== undefined && iss !== null) {
      if (typeof iss !== 'string' || iss !== this.#metadata.issuer) throw fail('Robinhood sign-in returned an unexpected authorization issuer.', 'ISSUER_MISMATCH');
    } else if (this.#metadata.issuerParameterSupported) throw fail('Robinhood sign-in omitted its required authorization issuer.', 'ISSUER_MISMATCH');
    if (error !== undefined && error !== null) {
      if ((code !== undefined && code !== null) || typeof error !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(error)) throw fail('Robinhood returned an invalid authorization response.', 'INVALID_RESPONSE');
      // Validate success and error callbacks identically before consuming the
      // pending attempt. Do not surface provider-supplied descriptions or URLs.
      this.#current(auth.generation);
      await this.disconnect();
      throw fail(error === 'access_denied' ? 'Robinhood sign-in was canceled. Start a new sign-in when you are ready.' : 'Robinhood did not complete authorization. Start a new sign-in or check account access.', error === 'access_denied' ? 'AUTH_CANCELLED' : 'AUTH_FAILED');
    }
    if (!usableSecret(code) || code.length > 8192) throw fail('Robinhood did not provide a valid authorization code.', 'INVALID_CODE');
    this.#auth = null; // Consume before exchanging; the callback cannot be replayed.
    await this.#checkpoint();
    this.#current(auth.generation);
    this.#secrets.add(code);
    let tokenStored = false;
    let callbackStage = 'token_exchange';
    try {
      const token = await this.#tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: auth.redirectUri, code_verifier: auth.verifier });
      this.#current(auth.generation);
      await this.#storeToken(token);
      tokenStored = true;
      callbackStage = 'mcp_setup';
      await this.#initialize(auth.generation);
      this.#current(auth.generation);
      this.#ready = true;
      await this.#checkpoint();
    } catch (error) {
      // Keep only fixed stage/reason metadata for the callback UI and console.
      // Raw provider errors, authorization codes and tokens are never attached.
      if (error instanceof RobinhoodMCPError) error.callbackStage = callbackStage;
      if (auth.generation === this.#generation && !this.#persistenceFailed) {
        const transientSetup = tokenStored && !!this.#tokens &&
          (['NETWORK', 'TIMEOUT'].includes(error.code) ||
            (error.code === 'BROKER_HTTP' && (error.status === 404 || error.status === 429 || error.status >= 500)));
        if (transientSetup) {
          // OAuth succeeded. Preserve that grant and let the next account read
          // retry MCP setup; no tools/call is replayed and no new MFA is needed.
          this.#ready = false; this.#session = null; this.#tools.clear();
          this.#protocol = REQUESTED_PROTOCOL;
          await this.#checkpoint();
          return;
        }
        await this.disconnect();
      }
      throw error;
    }
  }

  async #ensureToken() {
    this.#requirePersistence();
    if (!this.#tokens) throw fail('Connect your Robinhood account first.', 'NOT_CONNECTED');
    if (this.#tokens.expiresAt > this.#now() + 30_000) return;
    if (!this.#tokens.refreshToken) {
      if (this.#tokens.expiresAt > this.#now()) return;
      await this.disconnect();
      throw fail('Robinhood authorization expired. Reconnect to continue.', 'AUTH_EXPIRED');
    }
    if (this.#refreshPromise) return this.#refreshPromise;
    const generation = this.#generation;
    const oldRefresh = this.#tokens.refreshToken;
    const promise = (async () => {
      try {
        const token = await this.#tokenRequest({ grant_type: 'refresh_token', refresh_token: oldRefresh });
        this.#current(generation);
        await this.#storeToken(token, oldRefresh);
      } catch (error) {
        if (generation === this.#generation && !this.#persistenceFailed) {
          const detail = error instanceof RobinhoodMCPError ? this.#sanitize(error.message) : 'The renewal request failed.';
          await this.disconnect();
          // A lost/rotated refresh response is not replayed. Once credentials
          // are cleared, make that fact explicit to every caller, including UI.
          throw fail(`Robinhood authorization could not be renewed. Sign in again. ${detail}`, 'AUTH_REQUIRED', { status: error.status });
        }
        throw error;
      } finally { if (generation === this.#generation) this.#refreshPromise = null; }
    })();
    this.#refreshPromise = promise;
    return promise;
  }

  async #replyToServer(message, { generation, headers, signal, writeRequest }) {
    this.#current(generation);
    const reply = message.method === 'ping'
      ? { jsonrpc: '2.0', id: message.id, result: {} }
      : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
    try {
      // A protocol reply can let an already-dispatched operation finish while
      // shutdown drains it. It cannot call a tool, refresh OAuth, or invoke a
      // capability. Reuse the original authenticated context and deadline.
      await this.#request(MCP_URL, { method: 'POST', headers, body: JSON.stringify(reply) }, async response => {
        this.#current(generation);
        await response.body?.cancel().catch(() => {});
        if ([401, 403].includes(response.status)) {
          await this.disconnect();
          throw fail('Robinhood authorization ended while acknowledging a server request. Sign in again and check any submitted order.', 'AUTH_REQUIRED', { status: response.status });
        }
        if (!response.ok) {
          if (response.status === 404) { this.#ready = false; this.#session = null; await this.#checkpoint(); }
          throw fail(`Robinhood did not acknowledge a protocol response (HTTP ${response.status}).`, 'BROKER_HTTP', { status: response.status });
        }
      }, { parentSignal: signal, protocolReply: true });
    } catch (error) {
      // Unlike a 401 on the original tools/call, failure of this later reply
      // cannot establish whether the original operation already succeeded.
      if (writeRequest && error instanceof RobinhoodMCPError) error.uncertain = true;
      throw error;
    }
  }

  async #readRpc(response, id, context) {
    const contentType = response.headers.get('content-type') ?? '';
    let serverRequests = 0;
    const matching = async payload => {
      const messages = Array.isArray(payload) ? payload : [payload];
      let result;
      for (const message of messages) {
        if (!isRecord(message) || message.jsonrpc !== '2.0') continue;
        if (typeof message.method === 'string') {
          if (!Object.hasOwn(message, 'id')) continue; // Notifications have no reply.
          if (!((typeof message.id === 'string' && message.id.length <= 1024) ||
                (typeof message.id === 'number' && Number.isFinite(message.id)))) {
            throw fail('Robinhood returned an invalid server request identifier.', 'INVALID_RESPONSE');
          }
          if (++serverRequests > MAX_SERVER_REQUESTS) throw fail('Robinhood exceeded the protocol request limit for one response.', 'RESPONSE_TOO_LARGE');
          await this.#replyToServer(message, context);
        } else if (message.id === id && ('result' in message || 'error' in message)) {
          // A JSON-RPC reply must have exactly one outcome. Do not silently
          // select the last of conflicting replies for the same request.
          if (result || ('result' in message && 'error' in message)) {
            throw fail('Robinhood returned conflicting responses for one request.', 'INVALID_RESPONSE');
          }
          result = message;
        }
      }
      return result;
    };
    if (/^application\/json(?:\s*;|$)/i.test(contentType)) {
      const found = await matching(await this.#readJson(response));
      if (!found) throw fail('Robinhood returned a response for an unexpected request.', 'INVALID_RESPONSE');
      return found;
    }
    if (!/^text\/event-stream(?:\s*;|$)/i.test(contentType) || !response.body) throw fail('Robinhood returned an unsupported response format.', 'INVALID_RESPONSE');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0, buffer = '', data = [], skipLF = false;
    const event = async () => {
      if (!data.length) return null;
      const text = data.join('\n'); data = [];
      // MCP permits an id with empty data to prime a resumable SSE stream.
      if (text === '') return null;
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw fail('Robinhood returned malformed streaming JSON.', 'INVALID_RESPONSE'); }
      return matching(parsed);
    };
    const line = async value => {
      if (value === '') return event();
      if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''));
      return null;
    };
    try {
      while (true) {
        const chunk = await reader.read();
        if (!chunk.done) {
          size += chunk.value.byteLength;
          if (size > MAX_BYTES) throw fail('Robinhood returned an oversized stream.', 'RESPONSE_TOO_LARGE');
        }
        let decoded = chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
        if (skipLF && decoded) { if (decoded.startsWith('\n')) decoded = decoded.slice(1); skipLF = false; }
        buffer += decoded;
        let newline;
        while ((newline = buffer.search(/[\r\n]/)) >= 0) {
          const value = buffer.slice(0, newline), separator = buffer[newline];
          buffer = buffer.slice(newline + 1);
          if (separator === '\r') {
            if (buffer.startsWith('\n')) buffer = buffer.slice(1);
            else if (!buffer) skipLF = true;
          }
          const found = await line(value);
          if (found) return found;
        }
        if (chunk.done) {
          // SSE dispatch requires an empty line. At EOF an unterminated event
          // is discarded, even if its partial data happens to be valid JSON.
          throw fail('Robinhood closed the stream before returning a complete response. Check status before retrying.', 'INVALID_RESPONSE');
        }
      }
    } finally { await reader.cancel().catch(() => {}); }
  }

  async #rpc(method, params, { notification = false, initializing = false, onDispatch, writeRequest = false } = {}) {
    const generation = this.#generation;
    await this.#ensureToken();
    this.#current(generation);
    const id = notification ? undefined : ++this.#sequence;
    if (id !== undefined) await this.#checkpoint();
    this.#current(generation);
    const headers = { Authorization: `Bearer ${this.#tokens.accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': this.#protocol };
    if (this.#session && !initializing) headers['Mcp-Session-Id'] = this.#session;
    return this.#request(MCP_URL, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) }) }, async (response, signal) => {
      this.#current(generation);
      if ([401, 403].includes(response.status)) {
        await response.body?.cancel().catch(() => {});
        await this.disconnect();
        throw fail(`Robinhood authorization is no longer valid (HTTP ${response.status}). Reconnect; the request was not retried.`, 'AUTH_REQUIRED', { status: response.status });
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 404) { this.#ready = false; this.#session = null; await this.#checkpoint(); }
        throw fail(`Robinhood returned HTTP ${response.status}. Check order status before retrying a trade.`, 'BROKER_HTTP', { status: response.status });
      }
      if (notification) { await response.body?.cancel().catch(() => {}); return undefined; }
      const session = initializing ? response.headers.get('mcp-session-id') : this.#session;
      if (session !== null && !/^[\x21-\x7E]{1,2048}$/.test(session)) throw fail('Robinhood returned an invalid session identifier.', 'INVALID_RESPONSE');
      const replyHeaders = { ...headers, ...(session ? { 'Mcp-Session-Id': session } : {}) };
      const message = await this.#readRpc(response, id, { generation, headers: replyHeaders, signal, writeRequest });
      this.#current(generation);
      if (message.error) throw fail(`Robinhood rejected the MCP request (${Number.isSafeInteger(message.error.code) ? message.error.code : 'protocol error'}). Check the connection and broker account permissions.`, 'MCP_ERROR');
      if (initializing) {
        this.#session = session;
        if (session) this.#secrets.add(session);
        await this.#checkpoint();
      }
      return message.result;
    }, { onDispatch });
  }

  async #initialize(generation) {
    const initialized = await this.#rpc('initialize', { protocolVersion: REQUESTED_PROTOCOL, capabilities: {}, clientInfo: { name: this.#hosted ? 'basket-studio' : 'basket-studio-local', version: '1.0.0' } }, { initializing: true });
    if (!SUPPORTED_PROTOCOLS.has(initialized?.protocolVersion)) throw fail('Robinhood negotiated an unsupported MCP protocol version.', 'UNSUPPORTED_PROTOCOL');
    this.#protocol = initialized.protocolVersion;
    await this.#checkpoint();
    await this.#rpc('notifications/initialized', undefined, { notification: true });
    const discovered = new Map();
    const cursors = new Set();
    let cursor;
    for (let page = 0; page < 30; page += 1) {
      const result = await this.#rpc('tools/list', cursor ? { cursor } : {});
      this.#current(generation);
      if (!Array.isArray(result?.tools)) throw fail('Robinhood did not provide a tool catalog.', 'INVALID_SCHEMA');
      for (const tool of result.tools) {
        if (!isRecord(tool) || typeof tool.name !== 'string' || !/^[A-Za-z0-9_.-]{1,200}$/.test(tool.name) || !isRecord(tool.inputSchema)) throw fail('Robinhood returned an invalid tool definition.', 'INVALID_SCHEMA');
        if (discovered.has(tool.name) || discovered.size >= 2000) throw fail('Robinhood returned a duplicate or oversized tool catalog.', 'INVALID_SCHEMA');
        // Optional provider metadata must have the same normalized shape that
        // persisted-state validation accepts on the next Worker request.
        discovered.set(tool.name, this.#sanitize({ name: tool.name, description: typeof tool.description === 'string' ? tool.description : '', inputSchema: tool.inputSchema, annotations: isRecord(tool.annotations) ? tool.annotations : {} }));
      }
      if (!result.nextCursor) { this.#tools = discovered; await this.#checkpoint(); return; }
      if (typeof result.nextCursor !== 'string' || cursors.has(result.nextCursor)) throw fail('Robinhood returned an invalid tool-catalog cursor.', 'INVALID_RESPONSE');
      cursor = result.nextCursor;
      cursors.add(cursor);
    }
    throw fail('Robinhood tool catalog exceeded the page limit.', 'RESPONSE_TOO_LARGE');
  }

  async callTool(name, args = {}) {
    if (!this.connected()) throw fail('Connect your Robinhood account first.', 'NOT_CONNECTED');
    const resolved = this.#resolve(name);
    if (!resolved) throw fail('This tool is not available in the connected Robinhood account. Reconnect to refresh supported tools.', 'TOOL_UNAVAILABLE');
    if (!isRecord(args)) throw fail('Tool arguments must be an object.', 'INVALID_ARGUMENTS');
    checkSchema(args, this.#tools.get(resolved).inputSchema);
    const readOnly = /^(?:robinhood_)?(?:get_|review_|preview_)/.test(resolved) || /^(?:robinhood_)?search$/.test(resolved);
    let dispatched = false;
    try {
      // Intentionally exactly one send. Never replay a tools/call after a timeout,
      // HTTP error, expired session, or ambiguous broker response.
      const result = await this.#rpc('tools/call', { name: resolved, arguments: args }, { onDispatch: () => { dispatched = true; }, writeRequest: !readOnly });
      if (!isRecord(result)) throw fail('Robinhood returned an invalid tool result.', 'INVALID_RESPONSE');
      const rejectFailed = value => {
        if (!explicitFailure(value) && !explicitFailure(value?.data)) return;
        const error = fail('Robinhood rejected this request. Review the broker message and refresh the account before continuing.', 'BROKER_TOOL_ERROR');
        error.details = this.#sanitize(value);
        throw error;
      };
      rejectFailed(result);
      const blocks = Array.isArray(result.content) ? result.content.filter(item => item?.type === 'text' && typeof item.text === 'string') : [];
      const parsedBlocks = [];
      // Validate all machine-readable blocks before accepting any success.
      // An explicit error after a successful-looking block is still an error.
      for (const block of blocks) {
        let parsed;
        try { parsed = JSON.parse(block.text); } catch { continue; }
        rejectFailed(parsed);
        if (isRecord(parsed)) parsedBlocks.push(parsed);
      }
      if (result.structuredContent !== undefined) {
        rejectFailed(result.structuredContent);
        return this.#sanitize(result.structuredContent);
      }
      if (parsedBlocks.length > 1 && parsedBlocks.some(value => JSON.stringify(value) !== JSON.stringify(parsedBlocks[0]))) {
        throw fail('Robinhood returned multiple conflicting tool results. Check Activity before retrying.', 'INVALID_RESPONSE');
      }
      if (parsedBlocks.length) return this.#sanitize(parsedBlocks[0]);
      if (blocks.length) return { content: this.#sanitize(blocks) };
      return this.#sanitize(result);
    } catch (error) {
      if (!readOnly && dispatched && error instanceof RobinhoodMCPError && ['NETWORK', 'TIMEOUT', 'BROKER_HTTP', 'INVALID_RESPONSE', 'RESPONSE_TOO_LARGE', 'MCP_ERROR', 'BROKER_TOOL_ERROR', 'CONNECTION_CHANGED', 'UNTRUSTED_REDIRECT', 'STATE_PERSISTENCE_FAILED'].includes(error.code)) error.uncertain = true;
      throw error;
    }
  }
}
