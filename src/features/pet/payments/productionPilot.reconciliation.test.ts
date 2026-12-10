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
import { createOrdersGateway,buildProductionPilotOrderPayload,orderPayloadHash } from './orders.gateway';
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
  const {f,env,db,op:own}=await b2(t);
  const policy=resolvePetFinancialPolicy(env);assert.equal(policy.profile,'production_pilot');
  let open=true,entered!:()=>void,finish!:()=>void,posts=0;
  const sent=new Promise<void>(resolve=>{entered=resolve;}),release=new Promise<void>(resolve=>{finish=resolve;});
  const gateway=createOrdersGateway(async()=>{posts++;entered();await release;throw new Error('SIMULATED_CONNECTION_LOST');},
    5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const credentials=createFinancialCredentialResolver(db,credentialCipherFromEnvironment(env),f.config,
    {exchangeAuthorizationCode:async()=>{throw new Error('AUTH_CODE_FORBIDDEN');},refreshCredentials:async()=>{throw new Error('REFRESH_FORBIDDEN');}},()=>open);
  const dispatcher=createPetOrderDispatcher(db,credentials,gateway,()=>open,undefined,policy.pilot);
  const running=dispatcher.dispatchCreation(f.localId,own.id);
  await Promise.race([sent,running.then(result=>{throw new Error(`HTTP_NOT_REACHED:${result.status}`);})]);
  try{
    open=false;env.PET_FINANCIAL_PILOT_CREATION_ENABLED='false';env.PET_FINANCIAL_RECONCILIATION_ENABLED='false';env.PET_FINANCIAL_PILOT_ENDS_AT='2001-01-01T00:00:00.000Z';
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

async function b2(t:TestContext,amount='1.00'){
  const c=await setup(t),{f}=c;
  const env={...c.env,PET_FINANCIAL_PILOT_CREATION_ENABLED:'true',PET_FINANCIAL_PILOT_ENDS_AT:'2099-01-01T00:00:00.000Z',
     PET_FINANCIAL_PILOT_AMOUNT:amount};
  await q('UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount=? WHERE id=?',[amount,f.localId]);
  const original=await operation(f),payload=buildProductionPilotOrderPayload({operationId:original.id,amount,frontendOrigin:'https://fixture.test',slug:'pelu2'});
  const op={...original,payload};await q('UPDATE pet_booking_operations SET amount=?,order_payload=?,order_payload_hash=? WHERE id=? AND local_id=?',
    [amount,payload,orderPayloadHash(payload),op.id,f.localId]);
  return {...c,env,op};
}
test('Orders stage 1: one admitted POST without preflight, then creation OFF still recovers full payment',async t=>{
  const {f,env,db,op}=await b2(t),calls:string[]=[];
  const runtime=createPetFinancialRuntime({db,env,fetchImpl:async(url,init)=>{
    calls.push(`${init?.method} ${String(url)}`);const row=await state(f,op);
    assert.equal(init?.method,'POST');assert.ok(row.create_admitted_at);assert.equal(row.claim_action,'create');assert.equal(init.body,op.payload);
    return Response.json(response(f,op,{processing_mode:'manual',capture_mode:'automatic'}));
  }})!;
  assert.deepEqual(await runtime.dispatcher.dispatchCreation(f.localId,op.id),{status:'ready'});
  assert.deepEqual(calls,['POST https://api.mercadopago.com/v1/orders']);
  assert.equal((await runtime.dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');assert.equal(calls.length,1);
  const before=await state(f,op);assert.equal(before.payment_state,'none');assert.equal(before.estado,'pendiente_pago');
  Object.assign(env,{PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_PILOT_PAYMENT_TYPE_ID:'invalid',PET_FINANCIAL_PILOT_ENDS_AT:'2001-01-01T00:00:00.000Z'});
  await q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);
  await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  const recovery=createPetFinancialRuntime({db,env,fetchImpl:async(url,init)=>{
    calls.push(`${init?.method} ${String(url)}`);assert.equal(init?.method,'GET');assert.ok(String(url).endsWith(`/ORD_${op.id}`));
    return Response.json(response(f,op,{status:'processed',status_detail:'accredited',total_paid_amount:'1.00',
      transactions:{payments:[{id:'PAY1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]}}));
  }})!;
  assert.equal((await recovery.reconciler.runCycle()).processed,1);const after=await state(f,op);
  assert.equal(after.payment_state,'paid');assert.equal(after.estado,'activo');assert.equal(after.mp_idempotency_key,before.mp_idempotency_key);
  assert.equal(calls.length,2);assert.deepEqual(await recovery.dispatcher.dispatchCreation(f.localId,op.id),{status:'disabled'});
});

for(const change of ['settings','unlink','expiry'] as const){
  test(`Orders stage 1: ${change} before admission prevents CREATE`,async t=>{
    const {f,env,db,op}=await b2(t);let calls=0;
    const runtime=createPetFinancialRuntime({db,env,fetchImpl:async()=>{calls++;throw new Error('HTTP_FORBIDDEN');}})!;
    if(change==='settings')await q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);
    else if(change==='unlink')await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
    else{
      await q('UPDATE pet_booking_operations SET created_at=TIMESTAMPADD(SECOND,-901,UTC_TIMESTAMP(3)),expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?',[op.id,f.localId]);
      await q('UPDATE turnos t JOIN pet_booking_operations o ON o.turno_id=t.id AND o.local_id=t.local_id SET t.pet_deposit_expires_at=o.expires_at WHERE o.id=? AND o.local_id=?',[op.id,f.localId]);
    }
    assert.equal((await runtime.dispatcher.dispatchCreation(f.localId,op.id)).status,'not_admitted');const row=await state(f,op);
    assert.equal(row.create_admitted_at,null);assert.equal(calls,0);
  });
}

test('B2 worker: creation capability never lets periodic recovery create prepared work',async t=>{
  const {f,env,db,op}=await b2(t);
  const runtime=createPetFinancialRuntime({db,env,fetchImpl:async()=>{throw new Error('HTTP_FORBIDDEN');}})!;
  assert.equal((await runtime.reconciler.runCycle()).processed,0);const row=await state(f,op);
  assert.equal(row.create_admitted_at,null);assert.equal(row.checkout_state,'prepared');assert.equal(row.financial_evidence,null);
});

test('Orders stage 1: concurrent dispatch permits one POST; pause in-flight retains original uncertainty',async t=>{
  const {f,env,db,op}=await b2(t);let posts=0,entered!:()=>void,release!:()=>void;
  const sent=new Promise<void>(resolve=>{entered=resolve;}),wait=new Promise<void>(resolve=>{release=resolve;});
  const fetchImpl:typeof fetch=async(url,init)=>{
    assert.equal(String(url),'https://api.mercadopago.com/v1/orders');
    assert.equal(init?.method,'POST');posts++;entered();await wait;throw new Error('SIMULATED_ACK_LOST');
  };
  const one=createPetFinancialRuntime({db,env,fetchImpl})!,two=createPetFinancialRuntime({db,env,fetchImpl})!;
  const running=Promise.all([one.dispatcher.dispatchCreation(f.localId,op.id),two.dispatcher.dispatchCreation(f.localId,op.id)]);
  await Promise.race([sent,running.then(()=>{throw new Error('POST_NOT_REACHED');})]);
  try{
    env.PET_FINANCIAL_PILOT_CREATION_ENABLED='false';env.PET_FINANCIAL_RECONCILIATION_ENABLED='false';
    const forbidden={query(){throw new Error('DB_FORBIDDEN');},getConnection(){throw new Error('DB_FORBIDDEN');}} as unknown as Pick<Pool,'query'|'getConnection'>;
    const off=createPetFinancialRuntime({db:forbidden,env,fetchImpl:async()=>{throw new Error('HTTP_FORBIDDEN');}})!;
    const before=await state(f,op);assert.ok(before.create_admitted_at);assert.ok(before.next_reconcile_at);
    assert.equal((await off.reconciler.runCycle()).processed,0);assert.deepEqual(await off.dispatcher.dispatchCreation(f.localId,op.id),{status:'disabled'});
    assert.deepEqual(await state(f,op),before);
    await q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);
    await q('UPDATE mp_oauth_bindings SET disconnected_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[f.bindingId,f.localId]);
  }finally{release();}
  await running;const uncertain=await state(f,op);assert.equal(posts,1);
  assert.ok(uncertain.create_admitted_at);assert.ok(uncertain.next_reconcile_at);assert.equal(uncertain.order_id,null);assert.equal(uncertain.claim_id,null);
  Object.assign(env,{PET_FINANCIAL_RECONCILIATION_ENABLED:'true',PET_FINANCIAL_PILOT_ENDS_AT:'2001-01-01T00:00:00.000Z',PET_FINANCIAL_PILOT_PAYMENT_METHOD_ID:''});
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  let searches=0;
  const recoveredOrder=response(f,op,{processing_mode:'manual',capture_mode:'automatic'});
  const recovery=createPetFinancialRuntime({db,env,fetchImpl:async(url,init)=>{
    searches++;assert.equal(init?.method,'GET');assert.ok(String(url).includes('/v1/orders?'));
    return Response.json({data:[recoveredOrder],paging:{total:'1'}});
  }})!;
  assert.equal((await recovery.reconciler.runCycle()).processed,1);const after=await state(f,op);
  assert.equal(searches,1);assert.equal(posts,1);assert.equal(after.order_id,`ORD_${op.id}`);assert.ok(after.next_reconcile_at);
  assert.equal(after.mp_idempotency_key,uncertain.mp_idempotency_key);
  assert.equal(String(after.create_admitted_at),String(uncertain.create_admitted_at));
  assert.equal(String(after.expires_at),String(uncertain.expires_at));assert.ok(new Date(after.expires_at).getTime()>Date.now());
  assert.equal(after.estado,'pendiente_pago');
  assert.equal(after.checkout_url,recoveredOrder.checkout_url);assert.equal(after.checkout_state,'ready');
  assert.equal(after.payment_state,'none');assert.equal(after.requires_review,0);assert.equal(after.review_reason,null);
});

test('Orders stage 1: lost admission ACK performs no POST and keeps the marker and key',async t=>{
  const c=await b2(t);let lost=false,requests=0;
  const db={...c.db,getConnection:async()=>{
    const connection=await c.db.getConnection();let admission=false;
    return new Proxy(connection,{get(target,property){
      if(property==='query')return (sql:string,args?:unknown[])=>{
        if(sql.includes('create_admitted_at=UTC_TIMESTAMP(3)'))admission=true;return target.query(sql,args);
      };
      if(property==='commit')return async()=>{await target.commit();if(admission&&!lost){lost=true;throw new Error('SIMULATED_ADMISSION_ACK_LOSS');}};
      const value:unknown=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
    }}) as PoolConnection;
  }};
  const runtime=createPetFinancialRuntime({db,env:c.env,fetchImpl:async()=>{requests++;throw new Error('HTTP_FORBIDDEN');}})!;
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,c.op.id)).status,'uncertain');const saved=await state(c.f,c.op);
  assert.equal(lost,true);assert.equal(requests,0);assert.ok(saved.create_admitted_at);assert.ok(saved.next_reconcile_at);
  assert.equal(saved.order_id,null);assert.equal(saved.mp_idempotency_key,c.op.key);
  assert.equal((await runtime.dispatcher.dispatchCreation(c.f.localId,c.op.id)).status,'already_admitted');assert.equal(requests,0);
  await q('UPDATE pet_booking_operations SET claim_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)),next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[c.op.id,c.f.localId]);
  const recovery=createPetFinancialRuntime({db:c.db,env:{...c.env,PET_FINANCIAL_PILOT_CREATION_ENABLED:'false'},fetchImpl:async(url,init)=>{
    requests++;assert.equal(init?.method,'GET');assert.ok(String(url).includes('/v1/orders?'));return Response.json({data:[],paging:{total:'0'}});
  }})!;
  assert.equal((await recovery.reconciler.runCycle()).processed,1);const after=await state(c.f,c.op);
  assert.equal(requests,1);assert.deepEqual(after.create_admitted_at,saved.create_admitted_at);assert.equal(after.payment_state,'none');
  assert.equal(after.order_id,null);assert.ok(after.next_reconcile_at);assert.equal(after.mp_idempotency_key,saved.mp_idempotency_key);
});
