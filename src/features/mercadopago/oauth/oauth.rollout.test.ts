import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test, type TestContext } from 'node:test';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { createMpOAuthStore, createFinancialOAuthStore } from './oauth.store';
import { createMpOAuthService } from './oauth.service';
import { createMpOAuthProvider, MP_OAUTH_REDIRECT_URI } from './oauth.provider';
import { MpOAuthError } from './oauth.types';
import { selectPrivateRolloutFixture } from '../../pet/shared/rolloutScope.test-support';
import { adminStore, cipher, fixture, harness, nextGrant, operation, pool, q, type Fixture } from '../../pet/payments/financial.test-support';
import { deferred, waitForLock, watchdog } from '../../pet/publicBooking/publicBooking.turnos.test-support';

harness();
beforeEach(t => {
  assert.ok('mock' in t);
  t.mock.property(process, 'env', { ...process.env, NODE_ENV:'test', PET_FINANCIAL_PROFILE:'disabled',
    PET_BOOKING_MODE:'pilot_compatible', PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false', PET_FINANCIAL_LOCAL_QUERY_ENABLED:'false',
    PET_FINANCIAL_RECONCILIATION_ENABLED:'false', PET_FINANCIAL_PILOT_CREATION_ENABLED:'false' });
});
function selected(t: TestContext, f: Fixture) {
  selectPrivateRolloutFixture(t,f.localId);
  const env:Record<string,string|undefined> = { ...process.env, PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId) };
  delete env.PET_FINANCIAL_PILOT_SELLER_ID;
  return { env, store:createMpOAuthStore(pool,cipher,env) };
}
const code = (expected:string) => (error:unknown) => error instanceof MpOAuthError && error.code===expected;
async function snapshot(f:Fixture) {
  const [row]=await q<RowDataPacket[]>(`SELECT a.credential_revision,a.credential_state,b.disconnected_at,
    (SELECT COUNT(*) FROM mp_oauth_attempts WHERE local_id=?) AS attempts,
    (SELECT COUNT(*) FROM mp_oauth_operations WHERE local_id=?) AS operations
    FROM mp_oauth_bindings b JOIN mp_oauth_accounts a ON a.id=b.account_id WHERE b.id=? AND b.local_id=?`,
    [f.localId,f.localId,f.bindingId,f.localId]);
  return row;
}
function provider(f:Fixture, calls:string[],seller=f.grant.sellerId) {
  const grant=nextGrant(seller);
  return { grant, provider:createMpOAuthProvider(async(url,init)=>{
    calls.push(`${init?.method}:${new URL(String(url)).pathname}`);
    if(String(url).endsWith('/oauth/token'))return Response.json({ user_id:grant.sellerId, token_type:'bearer',
      access_token:grant.accessToken,refresh_token:grant.refreshToken,scope:grant.scopes.join(' '),expires_in:3600,live_mode:false });
    if(String(url).endsWith('/users/me'))return Response.json({id:grant.sellerId});
    throw new Error('UNEXPECTED_SIMULATED_HTTP');
  }) };
}

/** Inspect only these private read transactions; never intercept fixture setup/cleanup. */
function gateFreeReadDb(trace:string[],afterAccess?:()=>Promise<void>):Pick<Pool,'getConnection'>{
  return {getConnection:async()=>{
    const connection=await pool.getConnection(),query=connection.query.bind(connection),release=connection.release.bind(connection);
    connection.query=(async(sql:string,values?:unknown[])=>{
      trace.push(sql);
      assert.doesNotMatch(sql,/mp_oauth_exchange_gates/i,'READ_MUST_NOT_TOUCH_GATE');
      assert.match(sql.trimStart(),/^(SELECT|SET TRANSACTION)\b/i,'READ_MUST_NOT_WRITE');
      const result=await query(sql,values);
      if(sql.includes('SELECT a.credentials_ciphertext'))await afterAccess?.();
      return result;
    }) as PoolConnection['query'];
    connection.release=()=>{connection.query=query;connection.release=release;release();};
    return connection;
  }};
}

test('rollout OAuth: disabled financial gates still allow scoped authorization/confirmation, fresh refresh and local unlink',async t=>{
  const f=await fixture(),{store}=selected(t,f),calls:string[]=[],fake=provider(f,calls);
  const service=createMpOAuthService(f.config,store,fake.provider);
  assert.ok((await service.status(f.ctx)).binding);
  const state=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  const result=await service.callback({code:'fixture-code',state});
  const attempt=Number(new URL(result.redirectUrl).searchParams.get('attempt_id'));
  assert.equal(new URL(result.redirectUrl).searchParams.get('mp_oauth'),'confirmation');
  assert.equal((await service.confirm(f.ctx,attempt)).status,'confirmed');
  assert.deepEqual(await service.refresh(f.ctx),{status:'ready'});
  assert.deepEqual(calls,['POST:/oauth/token','GET:/users/me']);
  const [money]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=?',[f.localId]);
  assert.equal(Number(money.n),0);
  assert.ok(await service.disconnect(f.ctx));
  assert.equal((await store.getCurrentBinding(f.ctx)),null);
});

test('rollout OAuth: foreign PET/BEAUTY direct admissions and token reads fail before gate/account/attempt mutations',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346'),beauty=await fixture(f.ctx.applicationId,'7712347');
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?",[beauty.localId]);
  const {store}=selected(t,f);
  for(const foreign of [other,beauty]){
    const before=await snapshot(foreign);
    for(const action of [()=>store.createAttempt(foreign.ctx,MP_OAUTH_REDIRECT_URI),()=>store.getOAuthStatus(foreign.ctx),
      ()=>store.prepareRefresh(foreign.ctx),()=>store.dispatchRefresh(foreign.ctx,randomUUID()),
      ()=>store.confirmCallback(foreign.ctx,1),()=>store.disconnectCurrentBinding(foreign.ctx),
      ()=>store.readUsableAccess(foreign.ctx),()=>store.readCredentialsForBinding(foreign.ctx,foreign.bindingId),
      ()=>store.saveVerifiedGrant(foreign.ctx,{...foreign.grant,expectedRevision:1})])await assert.rejects(action(),code('NOT_AUTHORIZED'));
    assert.deepEqual(await snapshot(foreign),before);
  }
});

test('rollout OAuth: callback success and denial for a preexisting foreign state do not consume it or call provider',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346');
  const attempt=await adminStore.createAttempt(other.ctx,MP_OAUTH_REDIRECT_URI),{store}=selected(t,f),calls:string[]=[];
  const service=createMpOAuthService(f.config,store,provider(f,calls).provider),before=await snapshot(other);
  for(const input of [{state:attempt.state,code:'fixture-code'},{state:attempt.state,providerError:'access_denied'}]){
    assert.equal(new URL((await service.callback(input)).redirectUrl).searchParams.get('mp_oauth'),'error');
  }
  const [row]=await q<RowDataPacket[]>('SELECT callback_status,consumed_at FROM mp_oauth_attempts WHERE id=? AND local_id=?',[attempt.attemptId,other.localId]);
  assert.deepEqual({...row},{callback_status:'pending',consumed_at:null});
  assert.deepEqual(await snapshot(other),before);assert.deepEqual(calls,[]);
});

test('rollout OAuth: wrong persisted slug and absent selector never authorize a canje',async()=>{
  const f=await fixture();
  for(const env of [{},{PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId)}]){
    const store=createMpOAuthStore(pool,cipher,env),before=await snapshot(f);
    await assert.rejects(store.createAttempt(f.ctx,MP_OAUTH_REDIRECT_URI),code('NOT_AUTHORIZED'));
    assert.deepEqual(await snapshot(f),before);
  }
});

test('rollout OAuth: first binding discovers verified seller without financial seller or money gates and requires confirmation',async t=>{
  const f=await fixture(),{store}=selected(t,f),calls:string[]=[],seller='99887766';
  await q('DELETE FROM mp_oauth_bindings WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  const service=createMpOAuthService(f.config,store,provider(f,calls,seller).provider);
  const state=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  assert.equal((await service.status(f.ctx)).binding,null);
  const callback=await service.callback({state,code:'fixture-code'}),attempt=Number(new URL(callback.redirectUrl).searchParams.get('attempt_id'));
  assert.equal(new URL(callback.redirectUrl).searchParams.get('mp_oauth'),'confirmation');
  const pending=await service.status(f.ctx,attempt);
  assert.equal(pending.binding,null);assert.equal(pending.pendingConfirmation?.sellerId,seller);
  assert.equal((await service.confirm(f.ctx,attempt)).status,'confirmed');
  assert.equal((await service.status(f.ctx)).binding?.sellerId,seller);
  assert.deepEqual(await service.refresh(f.ctx),{status:'ready'});
  assert.deepEqual(calls,['POST:/oauth/token','GET:/users/me']);
  const [money]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=?',[f.localId]);
  assert.equal(Number(money.n),0);
});

test('rollout OAuth: financial seller configuration cannot select or replace the OAuth seller',async t=>{
  const f=await fixture(),{env}=selected(t,f),calls:string[]=[];
  const store=createMpOAuthStore(pool,cipher,{...env,PET_FINANCIAL_PILOT_SELLER_ID:'99887766'});
  const service=createMpOAuthService(f.config,store,provider(f,calls).provider);
  const state=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  const callback=await service.callback({state,code:'fixture-code'}),attempt=Number(new URL(callback.redirectUrl).searchParams.get('attempt_id'));
  assert.equal((await service.confirm(f.ctx,attempt)).status,'confirmed');
  assert.equal((await service.status(f.ctx)).binding?.sellerId,f.grant.sellerId);
});

test('rollout OAuth: first discovery rejects a disconnected foreign seller after exchange and retains uncertain encrypted result',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346'),{store}=selected(t,f);
  await q('DELETE FROM mp_oauth_bindings WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  await adminStore.disconnectCurrentBinding(other.ctx);
  const before=await snapshot(other),calls:string[]=[],service=createMpOAuthService(f.config,store,provider(f,calls,other.grant.sellerId).provider);
  const state=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  assert.equal(new URL((await service.callback({state,code:'fixture-code'})).redirectUrl).searchParams.get('mp_oauth'),'blocked');
  const [op]=await q<RowDataPacket[]>('SELECT seller_id,result_ciphertext,state FROM mp_oauth_operations WHERE local_id=?',[f.localId]);
  assert.equal(op.seller_id,other.grant.sellerId);assert.ok(op.result_ciphertext);assert.equal(op.state,'uncertain');
  assert.equal((await service.status(f.ctx)).binding,null);assert.deepEqual(await snapshot(other),before);
});

test('rollout OAuth: first discovery never stages mismatched provider identity',async t=>{
  const f=await fixture(),{store}=selected(t,f),calls:string[]=[],fake=provider(f,calls);
  await q('DELETE FROM mp_oauth_bindings WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  const service=createMpOAuthService(f.config,store,createMpOAuthProvider(async(url)=>{
    if(String(url).endsWith('/users/me'))return Response.json({id:'99887766'});
    assert.ok(String(url).endsWith('/oauth/token'));
    return Response.json({user_id:fake.grant.sellerId,token_type:'bearer',
      access_token:fake.grant.accessToken,refresh_token:fake.grant.refreshToken,scope:'read write offline_access',expires_in:3600,live_mode:false});
  }));
  const state=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  assert.equal(new URL((await service.callback({state,code:'fixture-code'})).redirectUrl).searchParams.get('mp_oauth'),'error');
  const [op]=await q<RowDataPacket[]>('SELECT result_ciphertext,verified_at,state FROM mp_oauth_operations WHERE local_id=?',[f.localId]);
  assert.ok(op.result_ciphertext);assert.equal(op.verified_at,null);assert.equal(op.state,'uncertain');
  assert.equal((await service.status(f.ctx)).binding,null);
});

test('rollout OAuth: first discovery rejects foreign journal subject without binding and preserves both remote results',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346'),seller='99887766';
  await q('DELETE FROM mp_oauth_bindings WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  const foreignAttempt=await adminStore.createAttempt(other.ctx,MP_OAUTH_REDIRECT_URI);
  await adminStore.claimCallback(other.ctx.applicationId,other.ctx.environment,foreignAttempt.state);
  await adminStore.receiveAuthorizationSubject(other.ctx,foreignAttempt.attemptId,seller);
  await q('UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE application_id=? AND environment=?',
    [other.ctx.applicationId,other.ctx.environment]);
  await adminStore.getOAuthStatus(other.ctx);
  const before=await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE local_id=?',[other.localId]);
  const {store}=selected(t,f),calls:string[]=[],service=createMpOAuthService(f.config,store,provider(f,calls,seller).provider);
  const state=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  assert.equal(new URL((await service.callback({state,code:'fixture-code'})).redirectUrl).searchParams.get('mp_oauth'),'blocked');
  const [own]=await q<RowDataPacket[]>('SELECT result_ciphertext,seller_id,state FROM mp_oauth_operations WHERE local_id=?',[f.localId]);
  assert.ok(own.result_ciphertext);assert.equal(own.seller_id,seller);assert.equal(own.state,'uncertain');
  assert.deepEqual(await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE local_id=?',[other.localId]),before);
  assert.equal((await service.status(f.ctx)).binding,null);
});

test('rollout OAuth: unlink does not allow discovery of a different seller even when financial seller matches it',async t=>{
  const f=await fixture(),{env}=selected(t,f),seller='99887766';
  const store=createMpOAuthStore(pool,cipher,{...env,PET_FINANCIAL_PILOT_SELLER_ID:seller});
  await store.disconnectCurrentBinding(f.ctx);
  const calls:string[]=[],service=createMpOAuthService(f.config,store,provider(f,calls,seller).provider);
  const state=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  assert.equal(new URL((await service.callback({state,code:'fixture-code'})).redirectUrl).searchParams.get('mp_oauth'),'blocked');
  assert.equal((await store.getCurrentBinding(f.ctx)),null);
  const own=await snapshot(f);assert.equal(own.credential_revision,1);assert.ok(own.disconnected_at);
  const [op]=await q<RowDataPacket[]>('SELECT seller_id,result_ciphertext,state FROM mp_oauth_operations WHERE local_id=?',[f.localId]);
  assert.equal(op.seller_id,seller);assert.ok(op.result_ciphertext);assert.equal(op.state,'uncertain');
});

test('rollout OAuth: shared seller including disconnected foreign history blocks fresh access, refresh and authorization unchanged',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,f.grant.sellerId),{store}=selected(t,f);
  await adminStore.disconnectCurrentBinding(other.ctx);
  const before=await snapshot(other),own=await snapshot(f);
  for(const action of [()=>store.createAttempt(f.ctx,MP_OAUTH_REDIRECT_URI),()=>store.prepareRefresh(f.ctx),
    ()=>store.readUsableAccess(f.ctx),()=>store.rewrapCredentials(f.ctx,f.bindingId,2)]){
    await assert.rejects(action(),code('SELLER_CHANGE_UNAVAILABLE'));
  }
  assert.deepEqual(await snapshot(other),before);assert.deepEqual(await snapshot(f),own);
});

test('rollout OAuth: pilot status never expires, quarantines or releases a foreign historical gate even past its deadline',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346');
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[other.accountId]);
  const prepared=await adminStore.prepareRefresh(other.ctx);assert.equal(prepared.status,'prepared');if(prepared.status!=='prepared')return;
  await adminStore.dispatchRefresh(other.ctx,prepared.operationId);
  await q('UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE application_id=? AND environment=?',
    [other.ctx.applicationId,other.ctx.environment]);
  const foreign=await snapshot(other),before=await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE id=?',[prepared.operationId]);
  const gate=await q<RowDataPacket[]>('SELECT * FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',[other.ctx.applicationId,other.ctx.environment]);
  const {store}=selected(t,f);assert.ok((await store.getOAuthStatus(f.ctx)).binding);
  assert.deepEqual(await snapshot(other),foreign);
  assert.deepEqual(await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE id=?',[prepared.operationId]),before);
  assert.deepEqual(await q<RowDataPacket[]>('SELECT * FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',[other.ctx.applicationId,other.ctx.environment]),gate);
});

test('rollout OAuth: known foreign seller journal without a binding is not an exclusive seller and is never superseded',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346');
  const attempt=await adminStore.createAttempt(other.ctx,MP_OAUTH_REDIRECT_URI);
  await adminStore.claimCallback(other.ctx.applicationId,other.ctx.environment,attempt.state);
  await adminStore.receiveAuthorizationSubject(other.ctx,attempt.attemptId,f.grant.sellerId);
  // Simulate the DB deadline, then use the existing owner recovery (not the pilot) to release its gate.
  await q('UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE application_id=? AND environment=?',
    [other.ctx.applicationId,other.ctx.environment]);
  await adminStore.getOAuthStatus(other.ctx);
  const before=await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE local_id=?',[other.localId]);
  const {store}=selected(t,f);
  await assert.rejects(store.createAttempt(f.ctx,MP_OAUTH_REDIRECT_URI),code('SELLER_CHANGE_UNAVAILABLE'));
  // The read preflight may reject the retained remote impact before the exclusivity check.
  await assert.rejects(store.prepareRefresh(f.ctx),error=>code('SELLER_CHANGE_UNAVAILABLE')(error)||code('EXCHANGE_REVIEW_REQUIRED')(error));
  assert.deepEqual(await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE local_id=?',[other.localId]),before);
  assert.equal((await snapshot(f)).operations,0);
});

test('rollout OAuth: status cannot quarantine a historical own refresh of a shared seller as incidental deadline cleanup',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,f.grant.sellerId);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[f.accountId]);
  const prepared=await adminStore.prepareRefresh(f.ctx);assert.equal(prepared.status,'prepared');if(prepared.status!=='prepared')return;
  await adminStore.dispatchRefresh(f.ctx,prepared.operationId);
  await q('UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE application_id=? AND environment=?',
    [f.ctx.applicationId,f.ctx.environment]);
  const foreign=await snapshot(other),before=await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE id=?',[prepared.operationId]);
  const {store}=selected(t,f);assert.ok((await store.getOAuthStatus(f.ctx)).binding);
  assert.deepEqual(await snapshot(other),foreign);
  assert.deepEqual(await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE id=?',[prepared.operationId]),before);
});

test('rollout OAuth: concurrent first bindings serialize by the existing gate; exactly one local owns the seller',async t=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346');
  for(const f of [a,b])await q('DELETE FROM mp_oauth_bindings WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  const seller='99887766',grant=nextGrant(seller);
  const first=selected(t,a),second=selected(t,b);
  const sa=createMpOAuthStore(pool,cipher,first.env);
  const sb=createMpOAuthStore(pool,cipher,second.env);
  const blocker=await pool.getConnection();let pending:Promise<PromiseSettledResult<unknown>[]>|undefined;
  try{
    await blocker.beginTransaction();
    const [[owner]]=await blocker.query<(RowDataPacket&{id:number})[]>('SELECT CONNECTION_ID() AS id');
    await blocker.query('SELECT generation FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=? FOR UPDATE',[a.ctx.applicationId,a.ctx.environment]);
    pending=Promise.allSettled([sa.saveVerifiedGrant(a.ctx,{...grant,expectedRevision:0}),sb.saveVerifiedGrant(b.ctx,{...grant,expectedRevision:0})]);
    await waitForLock(owner.id,null,'mp_oauth_exchange_gates');await blocker.commit();
    const results=await pending;assert.equal(results.filter(row=>row.status==='fulfilled').length,1);
    const denied=results.find(row=>row.status==='rejected') as PromiseRejectedResult;
    assert.ok(code('SELLER_CHANGE_UNAVAILABLE')(denied.reason));
    const [rows]=await q<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM mp_oauth_bindings b JOIN mp_oauth_accounts a ON a.id=b.account_id
      WHERE b.application_id=? AND b.environment=? AND a.seller_id=?`,[a.ctx.applicationId,a.ctx.environment,seller]);
    assert.equal(Number(rows.n),1);
  }finally{await blocker.rollback();blocker.release();if(pending)await pending;}
});

test('rollout OAuth: confirmation refuses newly shared seller without purging the staged encrypted result',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346'),{store}=selected(t,f),calls:string[]=[],service=createMpOAuthService(f.config,store,provider(f,calls).provider);
  const state=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  const callback=await service.callback({state,code:'fixture-code'}),id=Number(new URL(callback.redirectUrl).searchParams.get('attempt_id'));
  // Simulate out-of-band legacy association on PRIVATE fixtures; normal admission is fenced by the retained result.
  await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[other.bindingId,other.localId]);
  await q(`INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at)
    VALUES (?,?,?,?,?,UTC_TIMESTAMP(3))`,[other.localId,f.accountId,f.ctx.applicationId,f.ctx.environment,other.ctx.userId]);
  const before=await snapshot(other);
  const [retained]=await q<RowDataPacket[]>('SELECT result_ciphertext FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[id,f.localId]);
  await assert.rejects(service.confirm(f.ctx,id),code('SELLER_CHANGE_UNAVAILABLE'));
  const [after]=await q<RowDataPacket[]>('SELECT result_ciphertext,state FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[id,f.localId]);
  assert.equal(after.result_ciphertext,retained.result_ciphertext);assert.equal(after.state,'result_retained');
  assert.deepEqual(await snapshot(other),before);
});

test('rollout OAuth: scope removal after dispatch retains subject/pair/verification but cannot stage or activate a binding',async t=>{
  const f=await fixture(),{store,env}=selected(t,f),attempt=await store.createAttempt(f.ctx,MP_OAUTH_REDIRECT_URI);
  await store.claimCallback(f.ctx.applicationId,f.ctx.environment,attempt.state);
  const late=createMpOAuthStore(pool,cipher,{...env,PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId+1)}),grant=nextGrant(f.grant.sellerId);
  await late.receiveAuthorizationSubject(f.ctx,attempt.attemptId,grant.sellerId);
  await late.retainAuthorizationResult(f.ctx,attempt.attemptId,{...grant,environment:f.ctx.environment});
  await late.verifyAuthorizationResult(f.ctx,attempt.attemptId,grant);
  await assert.rejects(late.stageCallbackGrant(f.ctx,attempt.attemptId,grant),code('NOT_AUTHORIZED'));
  await late.failCallback(f.ctx,attempt.attemptId);
  const [op]=await q<RowDataPacket[]>('SELECT result_ciphertext,verified_at,state,seller_id FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attempt.attemptId,f.localId]);
  assert.ok(op.result_ciphertext);assert.ok(op.verified_at);assert.equal(op.seller_id,grant.sellerId);assert.equal(op.state,'result_retained');
  assert.equal((await snapshot(f)).credential_revision,1);
});

for(const removed of [false,true])test(`rollout OAuth: refresh in flight preserves pair after unlink; scope removed=${removed}`,async t=>{
  const f=await fixture(),{store,env}=selected(t,f);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,299,UTC_TIMESTAMP(3)) WHERE id=?',[f.accountId]);
  const prepared=await store.prepareRefresh(f.ctx);assert.equal(prepared.status,'prepared');if(prepared.status!=='prepared')return;
  await store.dispatchRefresh(f.ctx,prepared.operationId);await store.disconnectCurrentBinding(f.ctx);
  const receiver=createMpOAuthStore(pool,cipher,removed?{...env,PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId+1)}:env);
  const grant=nextGrant(f.grant.sellerId);
  await receiver.retainRefreshResult(f.ctx,prepared.operationId,{...grant,environment:f.ctx.environment});
  await receiver.verifyRefreshResult(f.ctx,prepared.operationId,grant);
  if(removed)await assert.rejects(receiver.commitRefresh(f.ctx,prepared.operationId),code('NOT_AUTHORIZED'));
  else await receiver.commitRefresh(f.ctx,prepared.operationId);
  const [op]=await q<RowDataPacket[]>('SELECT result_ciphertext,state FROM mp_oauth_operations WHERE id=? AND local_id=?',[prepared.operationId,f.localId]);
  assert.equal(op.state,removed?'result_retained':'committed');assert.equal(Boolean(op.result_ciphertext),removed);
  assert.equal((await snapshot(f)).credential_revision,removed?1:2);assert.ok((await snapshot(f)).disconnected_at);
});

test('rollout OAuth: unexpected returned seller retains H1 subject and encrypted evidence, never activates its credentials',async t=>{
  const f=await fixture(),{store}=selected(t,f),calls:string[]=[],service=createMpOAuthService(f.config,store,provider(f,calls,'99887766').provider);
  const state=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  assert.equal(new URL((await service.callback({code:'fixture-code',state})).redirectUrl).searchParams.get('mp_oauth'),'blocked');
  const [op]=await q<RowDataPacket[]>('SELECT seller_id,result_ciphertext,state FROM mp_oauth_operations WHERE local_id=?',[f.localId]);
  assert.equal(op.seller_id,'99887766');assert.ok(op.result_ciphertext);assert.equal(op.state,'uncertain');
  assert.equal((await snapshot(f)).credential_revision,1);
});

test('review correction: scoped access and ready refresh never create/query a missing gate or journal operation',async t=>{
  const f=await fixture(),{env}=selected(t,f),trace:string[]=[];
  await q('DELETE FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',[f.ctx.applicationId,f.ctx.environment]);
  const before=await snapshot(f),store=createMpOAuthStore(gateFreeReadDb(trace),cipher,env);
  assert.equal((await store.readUsableAccess(f.ctx))?.credentialRevision,1);
  assert.deepEqual(await store.prepareRefresh(f.ctx),{status:'ready'});
  const [count]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',
    [f.ctx.applicationId,f.ctx.environment]);
  assert.equal(Number(count.n),0);assert.deepEqual(await snapshot(f),before);
  assert.ok(trace.includes('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'));
});

test('review correction: scoped access and ready refresh complete while another transaction holds gate X',async t=>{
  const f=await fixture(),{env}=selected(t,f),trace:string[]=[],store=createMpOAuthStore(gateFreeReadDb(trace),cipher,env);
  const before=await q<RowDataPacket[]>('SELECT * FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',[f.ctx.applicationId,f.ctx.environment]);
  const blocker=await pool.getConnection();
  try{
    await blocker.beginTransaction();
    await blocker.query('SELECT generation FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=? FOR UPDATE',
      [f.ctx.applicationId,f.ctx.environment]);
    assert.ok(await watchdog(store.readUsableAccess(f.ctx)));
    assert.deepEqual(await watchdog(store.prepareRefresh(f.ctx)),{status:'ready'});
  }finally{await blocker.rollback();blocker.release();}
  assert.deepEqual(await q<RowDataPacket[]>('SELECT * FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',[f.ctx.applicationId,f.ctx.environment]),before);
});

test('review correction: fast reads do not expire an OWN stale authorization or alter its fence/evidence',async t=>{
  const f=await fixture(),attempt=await adminStore.createAttempt(f.ctx,MP_OAUTH_REDIRECT_URI);
  await adminStore.claimCallback(f.ctx.applicationId,f.ctx.environment,attempt.state);
  await q('UPDATE mp_oauth_exchange_gates SET deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE application_id=? AND environment=?',
    [f.ctx.applicationId,f.ctx.environment]);
  await q(`UPDATE mp_oauth_attempts SET created_at=TIMESTAMPADD(MINUTE,-2,UTC_TIMESTAMP(3)),
    consumed_at=TIMESTAMPADD(MINUTE,-1,UTC_TIMESTAMP(3)),exchange_deadline_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))
    WHERE id=? AND local_id=?`,[attempt.attemptId,f.localId]);
  const before=await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE local_id=?',[f.localId]);
  const gate=await q<RowDataPacket[]>('SELECT * FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',[f.ctx.applicationId,f.ctx.environment]);
  const {env}=selected(t,f),trace:string[]=[],store=createMpOAuthStore(gateFreeReadDb(trace),cipher,env);
  assert.ok(await store.readUsableAccess(f.ctx));assert.deepEqual(await store.prepareRefresh(f.ctx),{status:'ready'});
  assert.deepEqual(await q<RowDataPacket[]>('SELECT * FROM mp_oauth_operations WHERE local_id=?',[f.localId]),before);
  assert.deepEqual(await q<RowDataPacket[]>('SELECT * FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',[f.ctx.applicationId,f.ctx.environment]),gate);
  // Recovery is explicit, coordinated write work; removing read-side cleanup must not disable it.
  const calls:string[]=[],service=createMpOAuthService(f.config,createMpOAuthStore(pool,cipher,env),provider(f,calls).provider);
  const nextState=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  const callback=await service.callback({state:nextState,code:'fixture-code'});
  const nextAttempt=Number(new URL(callback.redirectUrl).searchParams.get('attempt_id'));
  assert.equal((await service.confirm(f.ctx,nextAttempt)).status,'confirmed');
  assert.equal((await snapshot(f)).credential_revision,2);assert.deepEqual(calls,['POST:/oauth/token','GET:/users/me']);
  const [previous]=await q<RowDataPacket[]>('SELECT state,fence FROM mp_oauth_operations WHERE oauth_attempt_id=? AND local_id=?',[attempt.attemptId,f.localId]);
  assert.equal(previous.state,'uncertain');assert.equal(previous.fence,before[0].fence);
});

test('review correction: financial fast read sees a newly known foreign seller after origin lookup without gate or foreign-row locks',async t=>{
  const f=await fixture(),other=await fixture(f.ctx.applicationId,'7712346'),op=await operation(f);
  const attempt=await adminStore.createAttempt(other.ctx,MP_OAUTH_REDIRECT_URI);
  await adminStore.claimCallback(other.ctx.applicationId,other.ctx.environment,attempt.state);
  const {env}=selected(t,f),entered=deferred(),resume=deferred(),trace:string[]=[];
  const store=createFinancialOAuthStore(gateFreeReadDb(trace,async()=>{entered.resolve();await resume.promise;}),cipher,
    {applicationId:f.ctx.applicationId,environment:f.ctx.environment},f.localId,op.id,'reconciliation',env);
  const pending=store.readUsableAccess(300);
  // Attach a handler immediately while the controlled read is paused.
  const denied=assert.rejects(pending,code('SELLER_CHANGE_UNAVAILABLE'));
  try{
    await watchdog(entered.promise);
    await watchdog(adminStore.receiveAuthorizationSubject(other.ctx,attempt.attemptId,f.grant.sellerId));
    resume.resolve();await denied;
  }finally{resume.resolve();await denied;}
  const metadataReads=trace.filter(sql=>sql.includes('b.local_id<>?')||sql.includes('NOT (o.local_id <=> ?)'));
  assert.equal(metadataReads.length,2);
  assert.ok(metadataReads.every(sql=>!sql.includes('FOR SHARE')&&!sql.includes('FOR UPDATE')));
  assert.ok(trace.some(sql=>sql.includes('SELECT turno_id FROM pet_booking_operations')));
});
