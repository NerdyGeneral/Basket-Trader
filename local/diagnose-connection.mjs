import {writeFile} from 'node:fs/promises';
import {networkReason} from './network-diagnostics.mjs';
import {APP_VERSION} from '../lib/app-version.mjs';
import {pathToFileURL} from 'node:url';
const trading='https://agent.robinhood.com/mcp/trading';
const metadata='https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading';
export async function checkConnection(fetchImpl=globalThis.fetch){
 const rows=[];
 const probes=[['Trading endpoint (unauthenticated initialize)',trading,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-03-26'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'basket-studio-connection-check',version:'1.0'}}})}],['Public resource metadata',metadata,{headers:{Accept:'application/json'}}]];
 for(const [label,url,init] of probes){try{const r=await fetchImpl(url,{...init,redirect:'manual',signal:AbortSignal.timeout(15000)});const status=r.status;await r.body?.cancel().catch(()=>{});rows.push(`${label}: HTTP ${status} (${status===401?'server reached; authentication required':'HTTP response received'})`);}catch(e){rows.push(`${label}: ${networkReason(e)}`);}}
 return rows;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const report=[`Basket Studio ${APP_VERSION} connection check`,`Node ${process.versions.node}; ${process.platform} ${process.arch}`,`System CA mode requested: ${process.env.NODE_USE_SYSTEM_CA==='1'?'yes':'no'}`,`Proxy environment variables present: ${['HTTPS_PROXY','HTTP_PROXY','https_proxy','http_proxy'].some(k=>Boolean(process.env[k]))?'yes':'no'}`,'No credentials, OAuth tokens, account data, proxy addresses or trade requests are collected.',...(await checkConnection()),'HTTP 401 on the first probe normally means the endpoint is reachable. An HTTP response does not verify account eligibility or sign-in.'].join('\n')+'\n';
 console.log(report);try{await writeFile('connection-diagnostics.txt',report,{mode:0o600});console.log('Saved connection-diagnostics.txt in the Basket Studio folder.');}catch{console.log('Could not save the report. Copy the displayed text instead.');}
}
