import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request,type Server } from 'node:http';
import { test } from 'node:test';
import { createLocalOAuthCallbackRelay,resolveLocalOAuthRelayConfig,LocalOAuthRelayError } from './oauth.local-relay';
import { MP_OAUTH_CALLBACK_PATH } from './oauth.redirect';
const config={backendOrigin:'http://127.0.0.1:3000',frontendOrigin:'http://localhost:5173',port:3001};
const state=randomBytes(32).toString('base64url'),code='FIXTURE_PRIVATE_CODE';
const valid=`${MP_OAUTH_CALLBACK_PATH}?${new URLSearchParams({state,code})}`;
async function serve(fetchImpl:typeof fetch,run:(server:Server,port:number)=>Promise<void>,timeout=15000){
  const server=createLocalOAuthCallbackRelay(config,fetchImpl,timeout);
  try{
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',()=>resolve()));const address=server.address();assert.ok(address&&typeof address!=='string');
    await run(server,address.port);
  }finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
}
function local(port:number,path:string,method='GET',headers:Record<string,string>={}){
  return new Promise<{status:number;headers:Record<string,string|string[]|undefined>;body:string}>((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method,agent:false,headers},res=>{
      let body='';res.on('data',chunk=>{body+=String(chunk);});res.on('end',()=>resolve({status:res.statusCode??0,headers:res.headers,body}));
    });req.on('error',reject);req.end();
  });
}

test('callback relay: explicit local-only profile, loopback backend and distinct port; no credential configuration required to start',()=>{
  assert.deepEqual(resolveLocalOAuthRelayConfig({NODE_ENV:'development',MP_DEPOSITS_LOCAL_SANDBOX:'true'}),config);
  assert.equal(resolveLocalOAuthRelayConfig({NODE_ENV:'development',MP_DEPOSITS_LOCAL_SANDBOX:'true',FRONTEND_URL:'http://localhost:5173/'}).frontendOrigin,config.frontendOrigin);
  for(const env of [{NODE_ENV:'production',MP_DEPOSITS_LOCAL_SANDBOX:'true'},{NODE_ENV:'development'},
    {NODE_ENV:'development',MP_DEPOSITS_LOCAL_SANDBOX:'true',FRONTEND_URL:'https://remote.example.test'},
    {NODE_ENV:'development',MP_DEPOSITS_LOCAL_SANDBOX:'true',PORT:'3001'}])assert.throws(()=>resolveLocalOAuthRelayConfig(env),LocalOAuthRelayError);
  assert.throws(()=>createLocalOAuthCallbackRelay({...config,backendOrigin:'https://remote.example.test'}),LocalOAuthRelayError);
});

test('callback relay exposes only exact GET callback and valid bounded query, never admin/auth/webhook/health paths',async()=>{
  let calls=0;await serve(async()=>{calls++;return new Response(null,{status:503});},async(_server,port)=>{
    for(const path of ['/', '/api/auth/login','/api/mercadopago/oauth/status','/api/mercadopago/webhooks',`${MP_OAUTH_CALLBACK_PATH}/`,
      '/api/mercadopago/oauth/%63allback',`/other/../${MP_OAUTH_CALLBACK_PATH.slice(1)}`])assert.equal((await local(port,path)).status,404);
    for(const method of ['POST','PUT','DELETE','OPTIONS','HEAD'])assert.equal((await local(port,valid,method)).status,405);
    for(const path of [`${MP_OAUTH_CALLBACK_PATH}?state=${state}`,`${valid}&code=another`,`${valid}&state=${state}`,`${valid}&local_id=1`,
      `${valid}&error=access_denied`,`${MP_OAUTH_CALLBACK_PATH}?state=bad&code=x`,`${valid}&error_description=${'a'.repeat(1025)}`]){
      const result=await local(port,path);assert.equal(result.status,400);assert.ok(!result.body.includes(code));
    }
    assert.equal(calls,0);
  });
});

test('callback relay forwards only state/code to fixed loopback, strips credentials/description and returns validated frontend redirect',async()=>{
  const location='http://localhost:5173/admin?tab=configuracion&mp_oauth=confirmation&attempt_id=7';let calls=0;
  await serve(async(input,init)=>{
    calls++;const url=new URL(String(input));assert.equal(url.origin,config.backendOrigin);assert.equal(url.pathname,MP_OAUTH_CALLBACK_PATH);
    assert.ok(url.searchParams.get('state')===state);assert.ok(url.searchParams.get('code')===code);
    assert.equal(url.searchParams.has('error_description'),false);assert.equal(init?.redirect,'manual');
    for(const header of ['authorization','cookie','host','x-forwarded-host'])assert.equal(new Headers(init?.headers).has(header),false);
    return new Response(null,{status:303,headers:{Location:location,'Set-Cookie':'PRIVATE_COOKIE'}});
  },async(_server,port)=>{
    const result=await local(port,`${valid}&error_description=PRIVATE_DESCRIPTION`,'GET',{
      Authorization:'PRIVATE_BEARER',Cookie:'PRIVATE_COOKIE',Host:'evil.example.test','X-Forwarded-Host':'evil.example.test'});
    assert.equal(result.status,303);assert.equal(result.headers.location,location);assert.equal(result.headers['set-cookie'],undefined);
    assert.equal(result.headers['cache-control'],'no-store');assert.equal(result.headers['referrer-policy'],'no-referrer');
    assert.equal(result.body,'');assert.equal(calls,1);
  });
});

test('callback relay rejects unsafe/mis-scoped redirects and never exposes upstream body or secrets',async()=>{
  for(const location of ['https://evil.example.test/admin?tab=configuracion&mp_oauth=error',
    'http://localhost:5173/login','http://localhost:5173/admin?tab=configuracion&mp_oauth=error&code=PRIVATE_SECRET']){
    await serve(async()=>new Response('PRIVATE_UPSTREAM_BODY',{status:303,headers:{Location:location}}),async(_server,port)=>{
      const result=await local(port,valid);assert.equal(result.status,502);assert.equal(result.headers.location,undefined);assert.ok(!result.body.includes('PRIVATE_'));
    });
  }
  await serve(async()=>new Response('PRIVATE_PROVIDER_RESULT',{status:500}),async(_server,port)=>{
    const result=await local(port,valid);assert.equal(result.status,500);assert.ok(!result.body.includes('PRIVATE_'));
  });
});

test('callback relay bounds uncooperative upstream timeout without retry',async()=>{
  let calls=0;await serve(async()=>{calls++;return new Promise<Response>(()=>undefined);},async(_server,port)=>{
    const result=await local(port,valid);assert.equal(result.status,504);assert.equal(calls,1);
  },15);
});
