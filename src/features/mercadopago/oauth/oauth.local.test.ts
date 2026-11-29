import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CredentialCipher,credentialCipherFromEnvironment } from './credentialCipher';
import { inspectLocalOAuthConfiguration,resolveMpOAuthRuntimeConfig,shouldReportLocalOAuth,assertLocalOAuthDatabase,MpOAuthConfigurationError } from './oauth.config';
import { createMpOAuthProvider,MpOAuthProviderError,MP_OAUTH_REDIRECT_URI } from './oauth.provider';

const redirect='https://callback-local.example.test/api/mercadopago/oauth/callback';
const env={NODE_ENV:'development',MP_DEPOSITS_LOCAL_SANDBOX:'true',MP_DEPOSITS_CLIENT_ID:'123456789',
  MP_DEPOSITS_CLIENT_SECRET:'FIXTURE_CLIENT_SECRET',MP_DEPOSITS_ENVIRONMENT:'production',FRONTEND_URL:'http://localhost:5173',
  MP_DEPOSITS_REDIRECT_URI:redirect,DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db',
  MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:Buffer.alloc(32,19).toString('base64')};
const token={token_type:'bearer',access_token:'FIXTURE_ACCESS',refresh_token:'FIXTURE_REFRESH',expires_in:3600,
  user_id:'9812345',scope:'read write offline_access',live_mode:true};
const input={clientId:env.MP_DEPOSITS_CLIENT_ID,clientSecret:env.MP_DEPOSITS_CLIENT_SECRET,code:'FIXTURE_CODE',state:'A'.repeat(43),
  codeVerifier:'V'.repeat(43),redirectUri:redirect,environment:'production' as const};

test('local OAuth config: production keeps the exact default callback and cannot enable the sandbox profile',()=>{
  const production={NODE_ENV:'production',MP_DEPOSITS_CLIENT_ID:env.MP_DEPOSITS_CLIENT_ID,
    MP_DEPOSITS_CLIENT_SECRET:env.MP_DEPOSITS_CLIENT_SECRET,MP_DEPOSITS_ENVIRONMENT:'production',FRONTEND_URL:'https://app.example.test/'};
  const config=resolveMpOAuthRuntimeConfig(production);assert.equal(config.redirectUri,MP_OAUTH_REDIRECT_URI);assert.equal(config.localSandbox,false);
  assert.equal(config.frontendUrl,'https://app.example.test');assert.equal(shouldReportLocalOAuth(production),false);
  assert.throws(()=>resolveMpOAuthRuntimeConfig({...production,MP_DEPOSITS_LOCAL_SANDBOX:'true'}),MpOAuthConfigurationError);
  assert.throws(()=>resolveMpOAuthRuntimeConfig({...production,MP_DEPOSITS_REDIRECT_URI:redirect}),MpOAuthConfigurationError);
  assert.doesNotThrow(()=>assertLocalOAuthDatabase(production));
});

test('local OAuth config: local callback requires sandbox, false-token credential type, loopback Docker and disabled financial scheduler',()=>{
  const config=resolveMpOAuthRuntimeConfig(env);assert.equal(config.localSandbox,true);assert.equal(config.environment,'production');assert.equal(config.redirectUri,redirect);
  for(const patch of [{MP_DEPOSITS_LOCAL_SANDBOX:'false'},{NODE_ENV:'production'},{NODE_ENV:undefined},
    {MP_DEPOSITS_ENVIRONMENT:'test'},{DB_HOST:'remote.example.test'},{DB_PORT:'3306'},{DB_NAME:'other'},
    {FRONTEND_URL:'https://app.example.test'},{MP_DEPOSITS_REDIRECT_URI:undefined},{MP_DEPOSITS_REDIRECT_URI:MP_OAUTH_REDIRECT_URI},
    {MP_DEPOSITS_REDIRECT_URI:'http://callback.example.test/api/mercadopago/oauth/callback'},
    {MP_DEPOSITS_REDIRECT_URI:`${redirect}?x=1`},{MP_DEPOSITS_REDIRECT_URI:redirect.replace('/oauth/callback','/oauth/status')},
    {PET_FINANCIAL_RECONCILIATION_ENABLED:'true'}]){
    assert.throws(()=>resolveMpOAuthRuntimeConfig({...env,...patch}),MpOAuthConfigurationError);
  }
  assert.throws(()=>assertLocalOAuthDatabase({...env,DB_HOST:'remote.example.test'}),MpOAuthConfigurationError);
  assert.equal(shouldReportLocalOAuth(env),true);
});

test('local OAuth diagnostics: field names/status only, no files/network/key rotation, existing key versions and envelopes preserved',()=>{
  const values={...env,MP_CREDENTIALS_ENCRYPTION_KEY_V2:Buffer.alloc(32,23).toString('base64')},before=JSON.stringify(values);
  const old=new CredentialCipher('v1',new Map([['v1',Buffer.from(values.MP_CREDENTIALS_ENCRYPTION_KEY_V1,'base64')]]));
  const capsule=old.encrypt('FIXTURE_PERSISTED_PAIR','fixture-aad');
  const report=inspectLocalOAuthConfiguration(values);assert.equal(report.configurationReady,true);assert.equal(report.remoteCallsPerformed,false);
  assert.equal(JSON.stringify(values),before);assert.ok(credentialCipherFromEnvironment(values).decrypt(capsule,'fixture-aad')==='FIXTURE_PERSISTED_PAIR');
  const text=JSON.stringify(report);for(const value of [values.MP_DEPOSITS_CLIENT_SECRET,values.MP_CREDENTIALS_ENCRYPTION_KEY_V1,
    values.MP_CREDENTIALS_ENCRYPTION_KEY_V2,redirect])assert.ok(!text.includes(value));
  const missing=inspectLocalOAuthConfiguration({...values,MP_DEPOSITS_CLIENT_SECRET:undefined,MP_CREDENTIALS_ENCRYPTION_KEY_V1:'bad'});
  assert.equal(missing.configurationReady,false);assert.ok(missing.checks.some(item=>item.variable==='MP_DEPOSITS_CLIENT_SECRET'&&item.status==='missing'));
  assert.ok(missing.checks.some(item=>item.variable==='MP_CREDENTIALS_ENCRYPTION_KEY_V1'&&item.status==='invalid'));
});

test('local OAuth provider: test_token=false plus remotely matched test_user/MLA, retained before identity verification',async()=>{
  let calls=0,retained=false;
  const provider=createMpOAuthProvider(async(url,init)=>{
    calls++;
    if(String(url).endsWith('/oauth/token')){
      const body=JSON.parse(String(init?.body));assert.equal(body.test_token,'false');assert.equal(body.redirect_uri,redirect);
      assert.equal(body.code_verifier,input.codeVerifier);return Response.json(token);
    }
    assert.equal(String(url),'https://api.mercadolibre.com/users/me');assert.equal(retained,true);
    return Response.json({id:token.user_id,site_id:'MLA',tags:['test_user'],email:'IGNORED_PRIVATE_FIELD'});
  },5000,{redirectUri:redirect,sandboxOnly:true});
  const grant=await provider.exchangeAuthorizationCode(input,async result=>{retained=true;assert.equal(result.environment,'production');});
  assert.equal(calls,2);assert.equal(grant.sellerId,token.user_id);assert.ok(!JSON.stringify(grant).includes('IGNORED_PRIVATE_FIELD'));
});

test('local OAuth provider: real/foreign/unverifiable seller rejected after retention, never inferred from live_mode',async()=>{
  for(const identity of [{id:token.user_id,site_id:'MLA',tags:[]},{id:token.user_id,site_id:'MLB',tags:['test_user']},
    {id:token.user_id,site_id:'MLA',tags:'test_user'},{id:token.user_id,tags:['test_user']},
    {id:'9812346',site_id:'MLA',tags:['test_user']}]){
    let retained=false,calls=0;
    const provider=createMpOAuthProvider(async()=>Response.json(++calls===1?token:identity),5000,{redirectUri:redirect,sandboxOnly:true});
    await assert.rejects(provider.exchangeAuthorizationCode(input,async()=>{retained=true;}),MpOAuthProviderError);
    assert.equal(retained,true);assert.equal(calls,2);
  }
});

test('local OAuth provider: wrong callback or test_token=true fails before HTTP; refresh enforces the same remote identity guard',async()=>{
  let calls=0;
  const provider=createMpOAuthProvider(async()=>{calls++;return Response.json(token);},5000,{redirectUri:redirect,sandboxOnly:true});
  await assert.rejects(provider.exchangeAuthorizationCode({...input,redirectUri:MP_OAUTH_REDIRECT_URI}),MpOAuthProviderError);
  await assert.rejects(provider.exchangeAuthorizationCode({...input,environment:'test'}),MpOAuthProviderError);assert.equal(calls,0);
  let retained=false;
  const refresh=createMpOAuthProvider(async()=>Response.json(++calls===1?token:{id:token.user_id,site_id:'MLA',tags:[]}),5000,{redirectUri:redirect,sandboxOnly:true});
  await assert.rejects(refresh.refreshCredentials!({clientId:input.clientId,clientSecret:input.clientSecret,environment:'production',
    sellerId:token.user_id,refreshToken:'FIXTURE_REFRESH'},async()=>{retained=true;}),MpOAuthProviderError);
  assert.equal(retained,true);assert.equal(calls,2);
});
