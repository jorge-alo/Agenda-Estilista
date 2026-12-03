import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test,type TestContext } from 'node:test';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import type { Pool, PoolConnection, ResultSetHeader } from 'mysql2/promise';
import { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import { createMpOAuthStore } from '../../mercadopago/oauth/oauth.store';
import { fixture, harness, operation, pool, q, response, state } from './financial.test-support';
import { createPetFinancialRuntime } from './financial.runtime';
import { resolvePetFinancialPolicy } from './financial.policy';
import { createPetOrderWebhookQueue } from './webhook.service';
import { credentialCipherFromEnvironment } from '../../mercadopago/oauth/credentialCipher';
import { createFinancialCredentialResolver } from './credentials';
import { createOrdersGateway } from './orders.gateway';
import { createPetOrderDispatcher } from './orders.dispatch';

harness();
async function setup(t:TestContext){
  const base=await fixture(),key=randomBytes(32),cipher=new CredentialCipher('v1',new Map([['v1',key]]));
  const ctx={...base.ctx,environment:'production' as const};
  const binding=await createMpOAuthStore(pool,cipher).saveVerifiedGrant(ctx,{...base.grant,expectedRevision:0});
  const f={...base,ctx,accountId:binding.accountId,bindingId:binding.id,config:{...base.config,environment:ctx.environment}};
  selectPrivateRolloutFixture(t,f.localId);
  const env={NODE_ENV:'production',PET_FINANCIAL_PROFILE:'production_pilot',PET_BOOKING_MODE:'pilot_compatible',
    MP_DEPOSITS_LOCAL_SANDBOX:'false',MP_DEPOSITS_CLIENT_ID:ctx.applicationId,MP_DEPOSITS_ENVIRONMENT:'production',
    MP_DEPOSITS_CLIENT_SECRET:'fixture-only',FRONTEND_URL:'https://fixture.test',
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:key.toString('base64'),
    PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId),PET_FINANCIAL_PILOT_CLIENT_ID:String(f.clienteId),
    PET_FINANCIAL_PILOT_BINDING_ID:String(binding.id),PET_FINANCIAL_PILOT_SELLER_ID:f.grant.sellerId,
    PET_FINANCIAL_PILOT_AMOUNT:'1.00',PET_FINANCIAL_PILOT_STARTS_AT:'2000-01-01T00:00:00.000Z',
    PET_FINANCIAL_PILOT_ENDS_AT:'2001-01-01T00:00:00.000Z',PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',
    PET_FINANCIAL_RECONCILIATION_ENABLED:'true',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false'};
  // Keep existing Docker pelu2 untouched. Substitute only the fixed slug parameter for this private
  // fixture; all discovery, customer/receiver/amount predicates, claims, CAS and application are real SQL.
  const args=(sql:string,values:unknown[]|undefined)=>sql.includes('local_id IN (SELECT id FROM locales WHERE slug=')
    ? values?.map(value=>value==='pelu2'?f.slug:value):values;
  const query=((sql:string,values?:unknown[])=>pool.query(sql,args(sql,values))) as Pool['query'];
  const db={query,getConnection:async()=>{
    const connection=await pool.getConnection(),original=connection.query.bind(connection);
    connection.query=((sql:string,values?:unknown[])=>original(sql,args(sql,values))) as PoolConnection['query'];
    const release=connection.release.bind(connection);
    connection.release=()=>{connection.query=original;connection.release=release;release();};return connection;
  }};
  return {f,env,db};
}
async function admitted(localId:number,id:string){
  await q(`UPDATE pet_booking_operations SET create_admitted_at=created_at,checkout_state='ready',order_id=?,
    next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[`ORD_${id}`,id,localId]);
}
async function anotherCustomer(localId:number){
  const row=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Private fixture','1123452001')",[localId]);
  return row.insertId;
}

test('production pilot recovery: only admitted original customer is reconciled; creation OFF/window expired/unlink do not abandon exposure',async t=>{
  const {f,env,db}=await setup(t),own=await operation(f),otherCustomer=await operation({...f,clienteId:await anotherCustomer(f.localId)});
  const prepared=await operation(f),foreignFixture=await fixture(f.ctx.applicationId,f.grant.sellerId),foreign=await operation(foreignFixture);
  await admitted(f.localId,own.id);await admitted(f.localId,otherCustomer.id);await admitted(foreignFixture.localId,foreign.id);
  await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  await q("UPDATE locales SET pet_deposit_enabled=0,pet_deposit_amount='2.00' WHERE id=?",[f.localId]);
  const beforeOther=await state(f,otherCustomer),beforePrepared=await state(f,prepared),beforeForeign=await state(foreignFixture,foreign);
  const requests:string[]=[];
  const runtime=createPetFinancialRuntime({db,env,fetchImpl:async(url,init)=>{
    requests.push(String(url));assert.equal(init?.method,'GET');assert.ok(String(url).endsWith(`/ORD_${own.id}`));
    return Response.json(response(f,own,{status:'processed',status_detail:'accredited',total_paid_amount:'1.00',transactions:{
      payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',currency:'ARS'}],refunds:[],chargebacks:[]}}));
  }})!;
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(f.localId,prepared.id),{status:'disabled'});
  const cycle=await runtime.reconciler.runCycle();assert.equal(cycle.processed,1);assert.equal(requests.length,1);
  assert.equal((await state(f,own)).payment_state,'paid');assert.equal((await state(f,own)).estado,'activo');
  assert.equal((await state(f,otherCustomer)).version,beforeOther.version);
  assert.equal((await state(f,prepared)).version,beforePrepared.version);
  assert.equal((await state(foreignFixture,foreign)).version,beforeForeign.version);
  assert.deepEqual(await runtime.reconciler.runOperation(f.localId,prepared.id),{status:'deferred'});
  assert.deepEqual(await runtime.reconciler.runOperation(f.localId,otherCustomer.id),{status:'deferred'});
  assert.equal(requests.length,1);
});

test('production pilot webhook queue: only the admitted pilot tuple can change durable generation',async t=>{
  const {f,env,db}=await setup(t),own=await operation(f),other=await operation({...f,clienteId:await anotherCustomer(f.localId)}),prepared=await operation(f);
  await admitted(f.localId,own.id);await admitted(f.localId,other.id);
  const policy=resolvePetFinancialPolicy(env);assert.equal(policy.profile,'production_pilot');
  const queue=createPetOrderWebhookQueue(db,env),before=await state(f,other),draft=await state(f,prepared);
  assert.equal(await queue.enqueue(f.ctx.applicationId,'production',`ORD_${other.id}`,policy.scope),false);
  assert.equal(await queue.enqueue(f.ctx.applicationId,'production',`ORD_${prepared.id}`,policy.scope),false);
  assert.equal(await queue.enqueue(f.ctx.applicationId,'production',`ORD_${own.id}`,policy.scope),true);
  assert.equal((await state(f,other)).version,before.version);assert.equal((await state(f,prepared)).version,draft.version);
  assert.ok(Number((await state(f,own)).reconcile_generation)>0);
});

test('evidence: production recovery keeps incomplete admitted work due without touching other customers, tenants or prepared rows',async t=>{
  const {f,env,db}=await setup(t),own=await operation(f),otherCustomer=await operation({...f,clienteId:await anotherCustomer(f.localId)});
  const prepared=await operation(f),foreignFixture=await fixture(),foreign=await operation(foreignFixture);
  await admitted(f.localId,own.id);await admitted(f.localId,otherCustomer.id);await admitted(foreignFixture.localId,foreign.id);
  const beforeOther=await state(f,otherCustomer),beforePrepared=await state(f,prepared),beforeForeign=await state(foreignFixture,foreign);
  let calls=0;
  const runtime=createPetFinancialRuntime({db,env,fetchImpl:async(url,init)=>{
    calls++;assert.equal(init?.method,'GET');assert.ok(String(url).endsWith(`/ORD_${own.id}`));
    return Response.json(response(f,own,{status:'canceled',status_detail:'expired'}));
  }})!;
  assert.equal((await runtime.reconciler.runCycle()).processed,1);assert.equal(calls,1);
  const row=await state(f,own);assert.equal(row.payment_state,'none');assert.equal(row.requires_review,1);assert.ok(row.next_reconcile_at);
  assert.deepEqual(await state(f,otherCustomer),beforeOther);assert.deepEqual(await state(f,prepared),beforePrepared);
  assert.deepEqual(await state(foreignFixture,foreign),beforeForeign);
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(f.localId,prepared.id),{status:'disabled'});
  assert.equal(calls,1);
});

test('stage A recovery: gates closing during uncertain dispatch preserve exposure through OFF and later scoped recovery',async t=>{
  const {f,env,db}=await setup(t);env.PET_FINANCIAL_PILOT_ENDS_AT='2099-01-01T00:00:00.000Z';
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  const own=await operation(f),policy=resolvePetFinancialPolicy(env);assert.equal(policy.profile,'production_pilot');
  let open=true,entered!:()=>void,finish!:()=>void,posts=0;
  const sent=new Promise<void>(resolve=>{entered=resolve;}),release=new Promise<void>(resolve=>{finish=resolve;});
  const gateway=createOrdersGateway(async()=>{posts++;entered();await release;throw new Error('SIMULATED_CONNECTION_LOST');});
  // Protocol-only injected dispatcher, not a production runtime override or a certified payload.
  const credentials=createFinancialCredentialResolver(db,credentialCipherFromEnvironment(env),f.config,
    {exchangeAuthorizationCode:async()=>{throw new Error('AUTH_CODE_FORBIDDEN');},refreshCredentials:async()=>{throw new Error('REFRESH_FORBIDDEN');}},()=>open);
  const dispatcher=createPetOrderDispatcher(db,credentials,gateway,()=>open,undefined,policy.pilot);
  const running=dispatcher.dispatchCreation(f.localId,own.id);
  await Promise.race([sent,running.then(result=>{throw new Error(`HTTP_NOT_REACHED:${result.status}`);})]);
  try{
    open=false;env.PET_FINANCIAL_RECONCILIATION_ENABLED='false';env.PET_FINANCIAL_PILOT_ENDS_AT='2001-01-01T00:00:00.000Z';
    await q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);
    await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  }finally{finish();}
  assert.equal((await running).status,'uncertain');const uncertain=await state(f,own);
  assert.ok(uncertain.create_admitted_at);assert.ok(uncertain.next_reconcile_at);assert.equal(uncertain.order_id,null);assert.equal(uncertain.claim_id,null);
  const offDb={query(){throw new Error('DB_FORBIDDEN');},getConnection(){throw new Error('DB_FORBIDDEN');}} as unknown as Pick<Pool,'query'|'getConnection'>;
  const off=createPetFinancialRuntime({db:offDb,env,fetchImpl:async()=>{throw new Error('HTTP_FORBIDDEN');}})!;
  assert.equal((await off.reconciler.runCycle()).processed,0);assert.deepEqual(await off.dispatcher.dispatchCreation(f.localId,own.id),{status:'disabled'});
  assert.deepEqual(await state(f,own),uncertain);
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[own.id,f.localId]);
  env.PET_FINANCIAL_RECONCILIATION_ENABLED='true';let gets=0;
  const recovering=createPetFinancialRuntime({db,env,fetchImpl:async(url,init)=>{
    gets++;assert.equal(init?.method,'GET');assert.ok(String(url).includes('/v1/orders?'));
    return Response.json({data:[response(f,own,{status:'canceled',status_detail:'expired'})],paging:{total:'1'}});
  }})!;
  assert.equal((await recovering.reconciler.runCycle()).processed,1);const after=await state(f,own);
  assert.equal(posts,1);assert.equal(gets,1);assert.equal(after.order_id,`ORD_${own.id}`);assert.ok(after.next_reconcile_at);
  assert.equal(after.review_reason,'UNKNOWN_PROVIDER_STATE');assert.equal(after.mp_idempotency_key,uncertain.mp_idempotency_key);
  assert.deepEqual(after.create_admitted_at,uncertain.create_admitted_at);assert.equal(after.binding_id,uncertain.binding_id);
  open=true;assert.equal((await dispatcher.dispatchCreation(f.localId,own.id)).status,'already_admitted');assert.equal(posts,1);
});
