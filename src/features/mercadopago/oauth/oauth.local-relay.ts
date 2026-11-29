import { createServer,type IncomingMessage,type ServerResponse } from 'node:http';
import { isLoopbackHostname,MP_OAUTH_CALLBACK_PATH } from './oauth.redirect';

export interface LocalOAuthRelayConfig{backendOrigin:string;frontendOrigin:string;port:number}
export class LocalOAuthRelayError extends Error{constructor(){super('LOCAL_OAUTH_RELAY_CONFIGURATION_INVALID');}}
function loopbackOrigin(value:string,frontend=false):URL{
  const url=new URL(value);
  if(!(frontend?['http:','https:'].includes(url.protocol):url.protocol==='http:')||!isLoopbackHostname(url.hostname)||url.username||url.password||url.search||url.hash
    ||url.pathname!=='/'||url.origin!==value)throw new LocalOAuthRelayError();
  return url;
}
export function resolveLocalOAuthRelayConfig(env:Readonly<Record<string,string|undefined>>):LocalOAuthRelayConfig{
  try{
    if(!['development','test'].includes(env.NODE_ENV??'')||env.MP_DEPOSITS_LOCAL_SANDBOX!=='true'
      ||env.PET_FINANCIAL_RECONCILIATION_ENABLED==='true')throw new LocalOAuthRelayError();
    const backendPort=env.PORT??'3000',relayPort=env.MP_DEPOSITS_CALLBACK_RELAY_PORT??'3001';
    if(![backendPort,relayPort].every(value=>/^[1-9]\d{0,4}$/.test(value)&&Number(value)<=65535)||backendPort===relayPort)throw new LocalOAuthRelayError();
    const frontend=new URL(env.FRONTEND_URL??'http://localhost:5173');
    if(frontend.username||frontend.password||frontend.search||frontend.hash)throw new LocalOAuthRelayError();
    const frontendOrigin=frontend.origin;loopbackOrigin(frontendOrigin,true);
    return{backendOrigin:`http://127.0.0.1:${backendPort}`,frontendOrigin,port:Number(relayPort)};
  }catch{throw new LocalOAuthRelayError();}
}
function redirectLocation(value:string|null,frontendOrigin:string):string|null{
  if(!value||value.length>2048)return null;
  try{
    const url=new URL(value);
    if(url.origin!==frontendOrigin||url.pathname!=='/admin'||url.username||url.password||url.hash
      ||url.searchParams.get('tab')!=='configuracion'||!['confirmation','denied','blocked','error'].includes(url.searchParams.get('mp_oauth')??''))return null;
    for(const key of url.searchParams.keys())if(!['tab','mp_oauth','attempt_id'].includes(key)||url.searchParams.getAll(key).length!==1)return null;
    const attempt=url.searchParams.get('attempt_id');
    if(attempt!==null&&(!/^[1-9]\d{0,9}$/.test(attempt)||Number(attempt)>2147483647))return null;
    return value;
  }catch{return null;}
}
function callbackQuery(raw:string):URLSearchParams|null{
  if(!raw.startsWith('/')||raw.startsWith('//')||raw.length>8192||raw.split('?')[0]!==MP_OAUTH_CALLBACK_PATH)return null;
  try{
    const url=new URL(raw,'http://127.0.0.1');
    if(url.hash)return null;
    for(const key of url.searchParams.keys())if(!['code','state','error','error_description'].includes(key)||url.searchParams.getAll(key).length!==1)return null;
    const state=url.searchParams.get('state'),code=url.searchParams.get('code'),error=url.searchParams.get('error');
    if(!state||!/^[A-Za-z0-9_-]{43}$/.test(state)||Buffer.from(state,'base64url').toString('base64url')!==state
      ||(code===null)===(error===null))return null;
    if(code!==null&&(!code.length||code.length>4096||/[\s\x00-\x1f\x7f]/.test(code)))return null;
    if(error!==null&&!/^[a-z_]{1,64}$/.test(error))return null;
    const description=url.searchParams.get('error_description');if(description!==null&&description.length>1024)return null;
    const query=new URLSearchParams({state});if(code!==null)query.set('code',code);if(error!==null)query.set('error',error);
    return query;
  }catch{return null;}
}
/** Separate loopback listener for a tunnel. Nothing except the one callback route reaches upstream. */
export function createLocalOAuthCallbackRelay(config:LocalOAuthRelayConfig,fetchImpl:typeof fetch=fetch,timeoutMs=15000){
  try{loopbackOrigin(config.backendOrigin);loopbackOrigin(config.frontendOrigin,true);
    if(!Number.isInteger(config.port)||config.port<1||config.port>65535
      ||new URL(config.backendOrigin).port===String(config.port)||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>20000)throw new LocalOAuthRelayError();
  }catch{throw new LocalOAuthRelayError();}
  async function handle(req:IncomingMessage,res:ServerResponse){
    res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Content-Security-Policy',"default-src 'none'");
    const reply=(status:number)=>{res.statusCode=status;res.setHeader('Content-Type','text/plain; charset=utf-8');res.end('Callback OAuth local no disponible.');};
    if(!req.url||req.url.split('?')[0]!==MP_OAUTH_CALLBACK_PATH){reply(404);return;}
    if(req.method!=='GET'){res.setHeader('Allow','GET');reply(405);return;}
    if(req.headers['transfer-encoding']!==undefined||(req.headers['content-length']!==undefined&&req.headers['content-length']!=='0')){reply(400);return;}
    const query=callbackQuery(req.url);if(!query){reply(400);return;}
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
    let upstream:Response|undefined;
    try{
      const request=fetchImpl(`${config.backendOrigin}${MP_OAUTH_CALLBACK_PATH}?${query}`,{
        method:'GET',redirect:'manual',credentials:'omit',cache:'no-store',signal:controller.signal,headers:{Accept:'text/html'}});
      upstream=await new Promise<Response>((resolve,reject)=>{
        const abort=()=>reject(new LocalOAuthRelayError());controller.signal.addEventListener('abort',abort,{once:true});
        request.then(value=>{controller.signal.removeEventListener('abort',abort);resolve(value);},()=>{
          controller.signal.removeEventListener('abort',abort);reject(new LocalOAuthRelayError());});
        if(controller.signal.aborted)abort();
      });
      const location=redirectLocation(upstream.headers.get('location'),config.frontendOrigin);
      if(upstream.status===303&&location){res.statusCode=303;res.setHeader('Location',location);res.end();return;}
      reply([400,401,403,404,409,410,429,500,503].includes(upstream.status)?upstream.status:502);
    }catch{reply(controller.signal.aborted?504:502);}
    finally{clearTimeout(timer);if(upstream?.body)void upstream.body.cancel().catch(()=>undefined);}
  }
  const server=createServer({maxHeaderSize:8192},(req,res)=>{void handle(req,res).catch(()=>{res.statusCode=502;res.end();});});
  server.requestTimeout=20000;server.headersTimeout=5000;server.maxRequestsPerSocket=20;
  server.on('clientError',(_error,socket)=>{if(socket.writable)socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');else socket.destroy();});
  return server;
}
