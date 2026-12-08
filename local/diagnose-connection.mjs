import {writeFile} from 'node:fs/promises';
import {networkReason} from './network-diagnostics.mjs';
import {APP_VERSION} from '../lib/app-version.mjs';
import {pathToFileURL} from 'node:url';
const trading='https://agent.robinhood.com/mcp/trading';
const metadata='https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading';
const authorizationMetadata='https://agent.robinhood.com/.well-known/oauth-authorization-server/mcp/trading';
const authorizationHost='https://api.robinhood.com/';
export async function checkConnection(fetchImpl=globalThis.fetch){
 const probes=[
  ['Trading endpoint (unauthenticated initialize)',trading,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-03-26'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'basket-studio-connection-check',version:'1.0'}}})}],
  ['Public resource metadata',metadata,{headers:{Accept:'application/json'}}],
  ['Public authorization metadata',authorizationMetadata,{headers:{Accept:'application/json'}}],
  // Check the separate authorization host without calling its token endpoint.
  ['Authorization API host (unauthenticated HEAD)',authorizationHost,{method:'HEAD'}],
 ];
 return Promise.all(probes.map(async([label,url,init])=>{
  try{
   const r=await fetchImpl(url,{...init,redirect:'manual',signal:AbortSignal.timeout(15000)});
   const status=r.status;await r.body?.cancel().catch(()=>{});
   return `${label}: HTTP ${status} (${status===401?'server reached; authentication required':'HTTP response received; reachability only'})`;
  }catch(e){return `${label}: ${networkReason(e)}`;}
 }));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const report=[`Basket Studio ${APP_VERSION} connection check`,`Node ${process.versions.node}; ${process.platform} ${process.arch}`,`System CA mode requested: ${process.env.NODE_USE_SYSTEM_CA==='1'?'yes':'no'}`,`Proxy environment variables present: ${['HTTPS_PROXY','HTTP_PROXY','https_proxy','http_proxy'].some(k=>Boolean(process.env[k]))?'yes':'no'}`,'No credentials, OAuth tokens, account data, proxy addresses or trade requests are collected. No registration or token exchange is attempted.',...(await checkConnection()),'HTTP 401 on the first probe normally means the endpoint is reachable. Any HTTP status, including 404 or 405 on the API host HEAD, establishes a response only; it does not verify account eligibility or sign-in.'].join('\n')+'\n';
 console.log(report);try{await writeFile('connection-diagnostics.txt',report,{mode:0o600});console.log('Saved connection-diagnostics.txt in the Basket Studio folder.');}catch{console.log('Could not save the report. Copy the displayed text instead.');}
}
