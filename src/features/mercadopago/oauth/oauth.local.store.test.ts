import assert from 'node:assert/strict';
import { after,beforeEach,test } from 'node:test';
import { randomBytes,randomUUID } from 'node:crypto';
import type { QueryResult,ResultSetHeader,RowDataPacket } from 'mysql2/promise';
import { pool } from '../../../config/db';
import { createMpOAuthRuntime } from './oauth.service';
import { createMpOAuthStore } from './oauth.store';
import { CredentialCipher } from './credentialCipher';
import { MP_OAUTH_REDIRECT_URI } from './oauth.provider';
import { MpOAuthError,type ExchangedOAuthGrant,type OAuthContext } from './oauth.types';
const callback='https://local-callback.example.test/api/mercadopago/oauth/callback';
const key=randomBytes(32).toString('base64');
async function q<T extends QueryResult=RowDataPacket[]>(sql:string,values:unknown[]=[]):Promise<T>{
  try{return(await pool.query<T>(sql,values))[0];}catch(error){
    const code=error&&typeof error==='object'&&'code'in error?String(error.code):'UNKNOWN';
    const message=error&&typeof error==='object'&&'sqlMessage'in error?String(error.sqlMessage):'';
    const constraint=/CONSTRAINT ['`]?([A-Za-z0-9_]+)['`]?/i.exec(message)?.[1]??'';
    throw new Error(`LOCAL_OAUTH_FIXTURE_QUERY_FAILED:${/^[A-Z0-9_]{1,48}$/.test(code)?code:'UNKNOWN'}${constraint?`:${constraint}`:''}`);
  }
}
beforeEach(t=>{assert.ok('mock'in t);t.mock.method(globalThis,'fetch',async()=>{throw new Error('REAL_NETWORK_FORBIDDEN');});});
after(async()=>{await pool.end();});
const hasCode=(code:string)=>(error:unknown)=>error instanceof MpOAuthError&&error.code===code;

async function fixture(run:(ctx:OAuthContext,env:Record<string,string>,grant:ExchangedOAuthGrant)=>Promise<void>){
  const label=`oauth-local-${randomUUID()}`,appId=`9${BigInt(`0x${randomBytes(10).toString('hex')}`).toString()}`;
  const local=await q<ResultSetHeader>("INSERT INTO locales(nombre,slug,business_type) VALUES (?,?,'PET_GROOMING')",[label,label]);
  try{
    const actor=await q<ResultSetHeader>("INSERT INTO usuarios(local_id,email,rol) VALUES (?,?,'admin')",[local.insertId,`${label}@test.invalid`]);
    const ctx:OAuthContext={localId:local.insertId,userId:actor.insertId,applicationId:appId,environment:'production'};
    const env={NODE_ENV:'development',DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db',MP_DEPOSITS_LOCAL_SANDBOX:'true',
      MP_DEPOSITS_CLIENT_ID:appId,MP_DEPOSITS_CLIENT_SECRET:'FIXTURE_CLIENT_SECRET',MP_DEPOSITS_ENVIRONMENT:'production',
      MP_DEPOSITS_REDIRECT_URI:callback,FRONTEND_URL:'http://localhost:5173',MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:key};
    const grant:ExchangedOAuthGrant={sellerId:'9812345',accessToken:`fixture-access-${randomUUID()}`,refreshToken:`fixture-refresh-${randomUUID()}`,
      scopes:['read','write','offline_access'],expiresInSeconds:3600};
    await run(ctx,env,grant);
  }finally{
    await q('DELETE FROM mp_oauth_exchange_gates WHERE application_id=?',[appId]);
    await q('DELETE FROM mp_oauth_operations WHERE application_id=?',[appId]);
    await q('DELETE FROM usuarios WHERE local_id=?',[local.insertId]);await q('DELETE FROM locales WHERE id=?',[local.insertId]);
    await q('DELETE FROM mp_oauth_accounts WHERE application_id=?',[appId]);
  }
}
function fakeProvider(grant:ExchangedOAuthGrant,identity:Record<string,unknown>,called:()=>void):typeof fetch{
  return async(url,init)=>{
    called();
    if(String(url)==='https://api.mercadopago.com/oauth/token'){
      const body=JSON.parse(String(init?.body));assert.equal(body.redirect_uri,callback);assert.equal(body.test_token,'false');
      return Response.json({access_token:grant.accessToken,refresh_token:grant.refreshToken,expires_in:grant.expiresInSeconds,
        token_type:'bearer',scope:grant.scopes.join(' '),user_id:grant.sellerId,live_mode:true});
    }
    assert.equal(String(url),'https://api.mercadolibre.com/users/me');return Response.json(identity);
  };
}

test('Docker local OAuth: runtime wires callback/sandbox guard through start, encrypted retention and initiating-admin confirmation',async()=>{
  await fixture(async(ctx,env,grant)=>{
    let calls=0;const runtime=createMpOAuthRuntime(pool,env,fakeProvider(grant,{id:grant.sellerId,site_id:'MLA',tags:['test_user']},()=>{calls++;}));
    const result=await runtime.service.start(ctx),url=new URL(result.authorizationUrl),state=url.searchParams.get('state')!;
    assert.equal(url.searchParams.get('redirect_uri'),callback);assert.equal(url.searchParams.get('code_challenge_method'),'S256');
    const callbackResult=await runtime.service.callback({state,code:'FIXTURE_CODE'});
    assert.equal(new URL(callbackResult.redirectUrl).searchParams.get('mp_oauth'),'confirmation');assert.equal(calls,2);
    const [attempt]=await q<RowDataPacket[]>('SELECT id,redirect_uri,pending_grant_ciphertext FROM mp_oauth_attempts WHERE local_id=? AND application_id=?',[ctx.localId,ctx.applicationId]);
    assert.equal(attempt.redirect_uri,callback);assert.ok(attempt.pending_grant_ciphertext);assert.ok(!String(attempt.pending_grant_ciphertext).includes(grant.accessToken));
    const confirmed=await runtime.service.confirm(ctx,attempt.id);assert.equal(confirmed.status,'confirmed');
    const status=await runtime.service.status(ctx);assert.equal(status.binding?.environment,'production');assert.equal(status.binding?.sellerId,grant.sellerId);
    const [audit]=await q<RowDataPacket[]>('SELECT state,verified_at,actor_user_id FROM mp_oauth_operations WHERE local_id=? AND application_id=?',[ctx.localId,ctx.applicationId]);
    assert.equal(audit.state,'committed');assert.ok(audit.verified_at);assert.equal(audit.actor_user_id,ctx.userId);assert.equal(calls,2);
  });
});

test('Docker RFC scopes survive encrypted staging, ASCII persistence, credential reads and CAS refresh',async()=>{
  await fixture(async(ctx,env,grant)=>{
    const extras=['https://example.test/Scope','9Custom',"!#$%&'()*+,-./:;<=>?@[]^_`{|}~"];
    const scopes=[...grant.scopes,...extras].sort();
    let tokenCalls=0,identityCalls=0;
    const transport:typeof fetch=async(url,init)=>{
      if(String(url).endsWith('/oauth/token')){
        const body=JSON.parse(String(init?.body));tokenCalls++;
        assert.equal(body.grant_type,tokenCalls===1?'authorization_code':'refresh_token');
        if(tokenCalls===2)assert.equal(body.refresh_token,grant.refreshToken);
        return Response.json({access_token:tokenCalls===1?grant.accessToken:'fixture-rotated-access',
          refresh_token:tokenCalls===1?grant.refreshToken:'fixture-rotated-refresh',token_type:'Bearer',
          expires_in:3600,scope:scopes.join(' '),user_id:grant.sellerId,live_mode:true});
      }
      assert.equal(String(url),'https://api.mercadolibre.com/users/me');identityCalls++;
      return Response.json({id:grant.sellerId,site_id:'MLA',tags:['test_user']});
    };
    const runtime=createMpOAuthRuntime(pool,env,transport),store=createMpOAuthStore(pool,runtime.cipher);
    const started=await runtime.service.start(ctx),state=new URL(started.authorizationUrl).searchParams.get('state')!;
    const returned=await runtime.service.callback({state,code:'FIXTURE_CODE'}),url=new URL(returned.redirectUrl);
    assert.equal(url.searchParams.get('mp_oauth'),'confirmation');
    const attemptId=Number(url.searchParams.get('attempt_id'));
    const [pending]=await q<RowDataPacket[]>('SELECT pending_scopes FROM mp_oauth_attempts WHERE id=? AND local_id=?',[attemptId,ctx.localId]);
    assert.equal(pending.pending_scopes,scopes.join(' '));
    const confirmed=await runtime.service.confirm(ctx,attemptId);
    assert.equal(confirmed.status,'confirmed');if(confirmed.status!=='confirmed')return;
    const binding=confirmed.binding;
    assert.deepEqual((await store.readCredentialsForBinding(ctx,binding.id)).scopes,scopes);
    await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=? AND application_id=? AND environment=?',
      [binding.accountId,ctx.applicationId,ctx.environment]);
    assert.equal((await runtime.service.refresh(ctx)).status,'renewed');
    const refreshed=await store.readCredentialsForBinding(ctx,binding.id);
    assert.deepEqual(refreshed.scopes,scopes);assert.equal(refreshed.binding.credentialRevision,binding.credentialRevision+1);
    assert.ok(refreshed.accessToken==='fixture-rotated-access'&&refreshed.refreshToken==='fixture-rotated-refresh');
    const [account]=await q<RowDataPacket[]>('SELECT scopes FROM mp_oauth_accounts WHERE id=? AND application_id=? AND environment=?',
      [binding.accountId,ctx.applicationId,ctx.environment]);
    assert.equal(account.scopes,scopes.join(' '));assert.equal(tokenCalls,2);assert.equal(identityCalls,2);
  });
});

test('Docker local OAuth: real or unverifiable seller keeps encrypted outcome for review but creates no binding',async()=>{
  for(const identity of [{id:'9812345',site_id:'MLA',tags:[]},{id:'9812345',site_id:'MLB',tags:['test_user']},
    {id:'9812346',site_id:'MLA',tags:['test_user']}]){
    await fixture(async(ctx,env,grant)=>{
      let calls=0;const runtime=createMpOAuthRuntime(pool,env,fakeProvider(grant,identity,()=>{calls++;}));
      const start=await runtime.service.start(ctx),state=new URL(start.authorizationUrl).searchParams.get('state')!;
      const returned=await runtime.service.callback({state,code:'FIXTURE_CODE'});
      assert.equal(new URL(returned.redirectUrl).searchParams.get('mp_oauth'),'error');assert.equal(calls,2);
      const [binding]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM mp_oauth_bindings WHERE local_id=? AND application_id=?',[ctx.localId,ctx.applicationId]);
      assert.equal(Number(binding.n),0);
      const [audit]=await q<RowDataPacket[]>('SELECT state,verified_at,result_ciphertext FROM mp_oauth_operations WHERE local_id=? AND application_id=?',[ctx.localId,ctx.applicationId]);
      assert.equal(audit.state,'uncertain');assert.equal(audit.verified_at,null);assert.ok(audit.result_ciphertext);
      assert.ok(!String(audit.result_ciphertext).includes(grant.accessToken));
    });
  }
});

test('Docker local OAuth: a changed callback cannot consume or confirm old attempts, and does not mutate old envelope/context',async()=>{
  await fixture(async(ctx,env,grant)=>{
    let calls=0;const runtime=createMpOAuthRuntime(pool,env,async()=>{calls++;throw new Error('NO_PROVIDER_CALL_EXPECTED');});
    const store=createMpOAuthStore(pool,runtime.cipher),old=await store.createAttempt(ctx,MP_OAUTH_REDIRECT_URI);
    const wrong=await runtime.service.callback({state:old.state,code:'FIXTURE_CODE'});
    assert.equal(new URL(wrong.redirectUrl).searchParams.get('mp_oauth'),'error');assert.equal(calls,0);
    await runtime.service.callback({state:old.state,providerError:'access_denied'});assert.equal(calls,0);
    let [row]=await q<RowDataPacket[]>('SELECT callback_status,consumed_at,redirect_uri FROM mp_oauth_attempts WHERE id=? AND local_id=?',[old.attemptId,ctx.localId]);
    assert.equal(row.callback_status,'pending');assert.equal(row.consumed_at,null);assert.equal(row.redirect_uri,MP_OAUTH_REDIRECT_URI);
    const claim=await store.claimCallback(ctx.applicationId,ctx.environment,old.state);
    await store.stageCallbackGrant(claim.context,claim.attemptId,grant);
    const [before]=await q<RowDataPacket[]>('SELECT pending_grant_ciphertext FROM mp_oauth_attempts WHERE id=? AND local_id=?',[old.attemptId,ctx.localId]);
    await assert.rejects(runtime.service.confirm(ctx,old.attemptId),hasCode('ATTEMPT_UNAVAILABLE'));
    [row]=await q<RowDataPacket[]>('SELECT callback_status,pending_grant_ciphertext FROM mp_oauth_attempts WHERE id=? AND local_id=?',[old.attemptId,ctx.localId]);
    assert.equal(row.callback_status,'awaiting_confirmation');assert.ok(row.pending_grant_ciphertext===before.pending_grant_ciphertext);
    assert.equal((await store.confirmCallback(ctx,old.attemptId)).status,'confirmed');assert.equal(calls,0);
  });
});

test('sanitized exchange diagnostics are append-only stage codes and cannot mutate a quarantined attempt',async()=>{
  await fixture(async(ctx,env)=>{
    const cipher=new CredentialCipher('v1',new Map([['v1',Buffer.from(key,'base64')]])),store=createMpOAuthStore(pool,cipher);
    const attempt=await store.createAttempt(ctx,callback),claim=await store.claimCallback(ctx.applicationId,ctx.environment,attempt.state,callback);
    await store.receiveAuthorizationSubject(ctx,attempt.attemptId,'9812345');
    await store.recordAuthorizationDiagnostic(ctx,attempt.attemptId,'token_type_invalid');
    let [op]=await q<RowDataPacket[]>('SELECT id,state,result_ciphertext,impact_scope,affected_seller_id FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attempt.attemptId,ctx.localId]);
    assert.equal(op.state,'dispatched');assert.equal(op.result_ciphertext,null);assert.equal(op.impact_scope,'seller');assert.equal(op.affected_seller_id,'9812345');
    await store.failCallback(ctx,attempt.attemptId);
    [op]=await q<RowDataPacket[]>('SELECT id,state,result_ciphertext,impact_scope,affected_seller_id FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attempt.attemptId,ctx.localId]);
    assert.equal(op.state,'uncertain');assert.equal(op.result_ciphertext,null);assert.equal(op.impact_scope,'seller');
    const events=await q<RowDataPacket[]>('SELECT event_type,reason_code FROM mp_oauth_operation_events WHERE operation_id=? ORDER BY id',[op.id]);
    assert.deepEqual(events.map(event=>`${event.event_type}:${event.reason_code}`),[
      'prepared:authorized_demand','dispatched:single_dispatch','subject_received:token_response_user_id',
      'exchange_diagnostic:token_type_invalid','uncertain:authorization_interrupted']);
    await assert.rejects(store.recordAuthorizationDiagnostic(ctx,attempt.attemptId,'retention_failed'),hasCode('ATTEMPT_UNAVAILABLE'));
    const [after]=await q<RowDataPacket[]>('SELECT state,impact_scope,affected_seller_id FROM mp_oauth_operations WHERE id=?',[op.id]);
    assert.equal(after.state,'uncertain');assert.equal(after.impact_scope,'seller');assert.equal(after.affected_seller_id,'9812345');
    assert.equal(claim.redirectUri,callback);
  });
});

test('sandbox callback records a field-only token_type diagnostic before generic failure and never calls identity',async()=>{
  await fixture(async(ctx,env)=>{
    let calls=0;
    const provider:typeof fetch=async()=>{calls++;return Response.json({token_type:'Bearer?',access_token:'FIXTURE_ACCESS',
      refresh_token:'FIXTURE_REFRESH',expires_in:3600,scope:'read write offline_access',user_id:'9812345',live_mode:true});};
    const runtime=createMpOAuthRuntime(pool,env,provider),started=await runtime.service.start(ctx),state=new URL(started.authorizationUrl).searchParams.get('state')!;
    const result=await runtime.service.callback({state,code:'FIXTURE_CODE'}),url=new URL(result.redirectUrl);
    assert.equal(url.searchParams.get('mp_oauth'),'error');assert.equal(calls,1);
    const attemptId=Number(url.searchParams.get('attempt_id'));
    const [op]=await q<RowDataPacket[]>('SELECT id,state,result_ciphertext,impact_scope,verified_at FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attemptId,ctx.localId]);
    assert.equal(op.state,'uncertain');assert.equal(op.result_ciphertext,null);assert.equal(op.impact_scope,'seller');assert.equal(op.verified_at,null);
    const events=await q<RowDataPacket[]>('SELECT event_type,reason_code FROM mp_oauth_operation_events WHERE operation_id=? ORDER BY id',[op.id]);
    assert.equal(events.find(event=>event.event_type==='exchange_diagnostic')?.reason_code,'token_type_invalid');
    const serialized=JSON.stringify(events);for(const secret of ['FIXTURE_ACCESS','FIXTURE_REFRESH','Bearer?','FIXTURE_CODE',state])assert.ok(!serialized.includes(secret));
  });
});

test('sandbox callback journals scope-absence diagnosis after retaining the token response without inferring grants',async()=>{
  await fixture(async(ctx,env)=>{
    let calls=0;
    const provider:typeof fetch=async()=>{calls++;return Response.json({token_type:'Bearer',access_token:'FIXTURE_ACCESS',
      refresh_token:'FIXTURE_REFRESH',expires_in:3600,user_id:'9812345',live_mode:true});};
    const runtime=createMpOAuthRuntime(pool,env,provider),started=await runtime.service.start(ctx),state=new URL(started.authorizationUrl).searchParams.get('state')!;
    const result=await runtime.service.callback({state,code:'FIXTURE_CODE'}),url=new URL(result.redirectUrl);
    assert.equal(url.searchParams.get('mp_oauth'),'error');assert.equal(calls,1);
    const attemptId=Number(url.searchParams.get('attempt_id'));
    const [op]=await q<RowDataPacket[]>('SELECT id,state,result_ciphertext,impact_scope,verified_at FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attemptId,ctx.localId]);
    assert.equal(op.state,'uncertain');assert.ok(op.result_ciphertext);assert.equal(op.impact_scope,'seller');assert.equal(op.verified_at,null);
    const events=await q<RowDataPacket[]>('SELECT event_type,reason_code FROM mp_oauth_operation_events WHERE operation_id=? ORDER BY id',[op.id]);
    assert.equal(events.find(event=>event.event_type==='exchange_diagnostic')?.reason_code,'scope_absent');
    const serialized=JSON.stringify(events);for(const secret of ['FIXTURE_ACCESS','FIXTURE_REFRESH','FIXTURE_CODE',state])assert.ok(!serialized.includes(secret));
  });
});

test('sandbox identity rejection is diagnostically separated after retention without storing /users/me fields',async()=>{
  await fixture(async(ctx,env,grant)=>{
    let calls=0;
    const fake:typeof fetch=async url=>{
      calls++;
      if(String(url)==='https://api.mercadopago.com/oauth/token')return Response.json({access_token:grant.accessToken,
        refresh_token:grant.refreshToken,token_type:'Bearer',expires_in:grant.expiresInSeconds,scope:grant.scopes.join(' '),
        user_id:grant.sellerId,live_mode:true});
      return Response.json({id:grant.sellerId,site_id:'MLA',tags:[],email:'PRIVATE_EMAIL'});
    };
    const runtime=createMpOAuthRuntime(pool,env,fake),start=await runtime.service.start(ctx),state=new URL(start.authorizationUrl).searchParams.get('state')!;
    const result=await runtime.service.callback({state,code:'FIXTURE_CODE'}),url=new URL(result.redirectUrl);
    assert.equal(url.searchParams.get('mp_oauth'),'error');assert.equal(calls,2);
    const attemptId=Number(url.searchParams.get('attempt_id'));
    const [op]=await q<RowDataPacket[]>('SELECT id,state,result_ciphertext,verified_at,impact_scope FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attemptId,ctx.localId]);
    assert.equal(op.state,'uncertain');assert.ok(op.result_ciphertext);assert.equal(op.verified_at,null);assert.equal(op.impact_scope,'seller');
    const events=await q<RowDataPacket[]>('SELECT event_type,reason_code FROM mp_oauth_operation_events WHERE operation_id=? ORDER BY id',[op.id]);
    assert.ok(events.some(event=>event.event_type==='result_retained'));
    assert.ok(events.some(event=>event.event_type==='exchange_diagnostic'&&event.reason_code==='sandbox_test_user_missing'));
    assert.ok(!JSON.stringify(events).includes('PRIVATE_EMAIL'));
  });
});

test('post-retention confirmation block adds one safe journal reason and preserves closed-unconfirmed seller impact',async()=>{
  await fixture(async(ctx,env,grant)=>{
    const fake:typeof fetch=async url=>String(url)==='https://api.mercadopago.com/oauth/token'
      ?Response.json({access_token:grant.accessToken,refresh_token:grant.refreshToken,token_type:'Bearer',expires_in:grant.expiresInSeconds,
        scope:grant.scopes.join(' '),user_id:grant.sellerId,live_mode:true})
      :Response.json({id:grant.sellerId,site_id:'MLA',tags:['test_user']});
    const runtime=createMpOAuthRuntime(pool,env,fake),started=await runtime.service.start(ctx),state=new URL(started.authorizationUrl).searchParams.get('state')!;
    const callback=await runtime.service.callback({state,code:'FIXTURE_CODE'}),attemptId=Number(new URL(callback.redirectUrl).searchParams.get('attempt_id'));
    assert.equal(new URL(callback.redirectUrl).searchParams.get('mp_oauth'),'confirmation');
    await q('UPDATE locales SET mp_access_token=? WHERE id=?',['FIXTURE_MANUAL_BLOCKER',ctx.localId]);
    assert.deepEqual(await runtime.service.confirm(ctx,attemptId),{status:'blocked',code:'LEGACY_REQUIRES_REVIEW'});
    const [attempt]=await q<RowDataPacket[]>('SELECT callback_status FROM mp_oauth_attempts WHERE id=? AND local_id=?',[attemptId,ctx.localId]);
    const [op]=await q<RowDataPacket[]>('SELECT state,impact_scope,affected_seller_id,result_ciphertext FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attemptId,ctx.localId]);
    assert.equal(attempt.callback_status,'failed');assert.equal(op.state,'closed_unconfirmed');
    assert.equal(op.impact_scope,'seller');assert.equal(op.affected_seller_id,grant.sellerId);assert.equal(op.result_ciphertext,null);
    const events=await q<RowDataPacket[]>('SELECT event_type,reason_code FROM mp_oauth_operation_events WHERE operation_id=(SELECT id FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?) ORDER BY id',[attemptId,ctx.localId]);
    assert.ok(events.some(event=>event.event_type==='exchange_diagnostic'&&event.reason_code==='confirmation_policy_blocked'));
  });
});

test('confirmation rejection adds only a policy code and preserves remote impact without binding',async()=>{
  await fixture(async(ctx,env,grant)=>{
    const fake:typeof fetch=async url=>String(url)==='https://api.mercadopago.com/oauth/token'
      ?Response.json({access_token:grant.accessToken,refresh_token:grant.refreshToken,token_type:'bearer',
        expires_in:grant.expiresInSeconds,scope:grant.scopes.join(' '),user_id:grant.sellerId,live_mode:true})
      :Response.json({id:grant.sellerId,site_id:'MLA',tags:['test_user']});
    const runtime=createMpOAuthRuntime(pool,env,fake),start=await runtime.service.start(ctx),state=new URL(start.authorizationUrl).searchParams.get('state')!;
    const callback=await runtime.service.callback({state,code:'FIXTURE_CODE'}),attemptId=Number(new URL(callback.redirectUrl).searchParams.get('attempt_id'));
    assert.equal(new URL(callback.redirectUrl).searchParams.get('mp_oauth'),'confirmation');
    await q('UPDATE locales SET mp_access_token=? WHERE id=?',['FIXTURE_MANUAL_BLOCKER',ctx.localId]);
    const result=await runtime.service.confirm(ctx,attemptId);assert.deepEqual(result,{status:'blocked',code:'LEGACY_REQUIRES_REVIEW'});
    const [attempt]=await q<RowDataPacket[]>('SELECT callback_status,pending_grant_ciphertext FROM mp_oauth_attempts WHERE id=? AND local_id=?',[attemptId,ctx.localId]);
    assert.equal(attempt.callback_status,'failed');assert.equal(attempt.pending_grant_ciphertext,null);
    const [op]=await q<RowDataPacket[]>('SELECT state,impact_scope,affected_seller_id,result_ciphertext FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attemptId,ctx.localId]);
    assert.equal(op.state,'closed_unconfirmed');assert.equal(op.impact_scope,'seller');assert.equal(op.affected_seller_id,grant.sellerId);
    assert.equal(op.result_ciphertext,null);
    const events=await q<RowDataPacket[]>('SELECT event_type,reason_code FROM mp_oauth_operation_events WHERE operation_id=(SELECT id FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?) ORDER BY id',[attemptId,ctx.localId]);
    assert.ok(events.some(event=>event.event_type==='exchange_diagnostic'&&event.reason_code==='confirmation_policy_blocked'));
    const accounts=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM mp_oauth_accounts WHERE application_id=? AND seller_id=?',[ctx.applicationId,grant.sellerId]);
    assert.equal(Number(accounts[0].n),0);
  });
});

test('expired pending confirmation records only expiry code and preserves seller impact without binding',async()=>{
  await fixture(async(ctx,env,grant)=>{
    const fake:typeof fetch=async url=>String(url)==='https://api.mercadopago.com/oauth/token'
      ?Response.json({access_token:grant.accessToken,refresh_token:grant.refreshToken,token_type:'bearer',expires_in:grant.expiresInSeconds,
        scope:grant.scopes.join(' '),user_id:grant.sellerId,live_mode:true})
      :Response.json({id:grant.sellerId,site_id:'MLA',tags:['test_user']});
    const runtime=createMpOAuthRuntime(pool,env,fake),started=await runtime.service.start(ctx),state=new URL(started.authorizationUrl).searchParams.get('state')!;
    const callback=await runtime.service.callback({state,code:'FIXTURE_CODE'}),attemptId=Number(new URL(callback.redirectUrl).searchParams.get('attempt_id'));
    assert.equal(new URL(callback.redirectUrl).searchParams.get('mp_oauth'),'confirmation');
    await q(`UPDATE mp_oauth_attempts SET created_at=TIMESTAMPADD(SECOND,-5,UTC_TIMESTAMP(3)),
      consumed_at=TIMESTAMPADD(SECOND,-2,UTC_TIMESTAMP(3)),
      confirmation_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?`,[attemptId,ctx.localId]);
    await runtime.service.status(ctx,attemptId);
    const events=await q<RowDataPacket[]>('SELECT event_type,reason_code FROM mp_oauth_operation_events WHERE operation_id=(SELECT id FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?) ORDER BY id',[attemptId,ctx.localId]);
    assert.ok(events.some(event=>event.event_type==='exchange_diagnostic'&&event.reason_code==='confirmation_expired'));
    const [attempt]=await q<RowDataPacket[]>('SELECT callback_status FROM mp_oauth_attempts WHERE id=? AND local_id=?',[attemptId,ctx.localId]);
    const [op]=await q<RowDataPacket[]>('SELECT state,impact_scope,affected_seller_id,result_ciphertext FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attemptId,ctx.localId]);
    assert.equal(attempt.callback_status,'failed');assert.equal(op.state,'closed_unconfirmed');
    assert.equal(op.impact_scope,'seller');assert.equal(op.affected_seller_id,grant.sellerId);assert.equal(op.result_ciphertext,null);
  });
});
