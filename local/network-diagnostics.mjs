// Fixed labels only; no raw exception messages, stack traces or credentials.
const categories = new Map(Object.entries({
 ENOTFOUND:'DNS lookup failed', EAI_AGAIN:'DNS temporarily unavailable', ECONNREFUSED:'connection refused', ECONNRESET:'connection reset', ENETUNREACH:'network unreachable', EHOSTUNREACH:'host unreachable', EACCES:'connection denied by operating system', EPERM:'connection denied by operating system', ETIMEDOUT:'connection timed out', UND_ERR_CONNECT_TIMEOUT:'connection timed out', UND_ERR_HEADERS_TIMEOUT:'response headers timed out', UND_ERR_BODY_TIMEOUT:'response body timed out', UND_ERR_SOCKET:'connection closed unexpectedly', CERT_HAS_EXPIRED:'certificate expired', CERT_NOT_YET_VALID:'certificate not yet valid', SELF_SIGNED_CERT_IN_CHAIN:'certificate chain not trusted', DEPTH_ZERO_SELF_SIGNED_CERT:'certificate not trusted', UNABLE_TO_VERIFY_LEAF_SIGNATURE:'certificate chain not trusted', UNABLE_TO_GET_ISSUER_CERT:'certificate issuer not trusted', UNABLE_TO_GET_ISSUER_CERT_LOCALLY:'certificate issuer not trusted', ERR_TLS_CERT_ALTNAME_INVALID:'certificate hostname mismatch', ERR_TLS_HANDSHAKE_TIMEOUT:'TLS handshake timed out', ERR_SSL_WRONG_VERSION_NUMBER:'TLS protocol mismatch', UND_ERR_PRX_TLS:'proxy TLS negotiation failed', ERR_PROXY_CONNECTION_FAILED:'proxy connection failed', AbortError:'request timed out or was aborted', TimeoutError:'request timed out'
}));
const safeReasons = new Set([
 ...[...categories].map(([code,label])=>`${label} (${code})`),
 'unclassified transport failure',
 'request timed out or was aborted',
]);
const callbackStages = new Map([
 ['token_exchange','Robinhood authorization exchange'],
 ['mcp_setup','Robinhood trading-session setup'],
]);
const callbackFailures = new Map([
 ['UNTRUSTED_REDIRECT','the service redirected a request; the redirect was refused'],
 ['UNTRUSTED_ENDPOINT','the service supplied an untrusted endpoint'],
 ['INVALID_TOKEN','the authorization response was invalid'],
 ['INVALID_RESPONSE','the service response could not be verified'],
 ['RESPONSE_TOO_LARGE','the service response exceeded the supported size'],
 ['UNSUPPORTED_PROTOCOL','the service selected an unsupported protocol version'],
 ['INVALID_SCHEMA','the service tool catalog could not be verified'],
 ['UNSUPPORTED_SCHEMA','the service tool catalog uses an unsupported schema'],
 ['MCP_ERROR','the service rejected trading-session setup'],
 ['AUTH_REQUIRED','the service requires a fresh authorization'],
 ['STATE_PERSISTENCE_FAILED','the connection state could not be saved'],
 ['STATE_TOO_LARGE','the connection state exceeded the supported size'],
 ['CONNECTION_CHANGED','the connection attempt was replaced or cancelled'],
 ['LOCAL_SHUTDOWN','the local app was shutting down'],
]);
/** Accept only a reason produced by this module; never copy an exception string. */
export function safeNetworkReason(value) {
 return safeReasons.has(value)?value:null;
}
export function networkReason(error) {
 const pending=[error], seen=new Set();
 while(pending.length && seen.size<32){
  const e=pending.shift();if(!e||typeof e!=='object'||seen.has(e))continue;seen.add(e);
  for(const key of [e.code,e.name])if(categories.has(key))return `${categories.get(key)} (${key})`;
  if(e.cause)pending.push(e.cause);if(Array.isArray(e.errors))pending.push(...e.errors.slice(0,16));
 }
 return 'unclassified transport failure';
}
export function networkMessage(stage,error,timedOut=false){
 const reason=timedOut?'request timed out or was aborted':networkReason(error);
 const auth=['Robinhood connection discovery','Robinhood resource discovery','Robinhood authorization discovery','Robinhood client registration','Robinhood authorization'].includes(stage);
 return auth?`${stage} failed: ${reason}. Run diagnose-windows.cmd for a connection check.`:`Could not reach Robinhood: ${reason}. Check order status before retrying a submitted trade.`;
}

/** Safe post-callback details for the local console, without codes, URLs or tokens. */
export function callbackDiagnostic(error) {
 const stage=callbackStages.get(error?.callbackStage);
 if(!stage)return null;
 let reason;
 if(error.code==='NETWORK'||error.code==='TIMEOUT') {
  reason=safeNetworkReason(error.transportReason)??(error.code==='TIMEOUT'?'request timed out or was aborted':'unclassified transport failure');
 } else if(error.code==='BROKER_HTTP') {
  reason=Number.isInteger(error.status)&&error.status>=400&&error.status<=599?`HTTP ${error.status}`:'the service returned an HTTP error';
 } else reason=callbackFailures.get(error.code)??'the connection step could not be completed';
 return `${stage} failed: ${reason}.`;
}
