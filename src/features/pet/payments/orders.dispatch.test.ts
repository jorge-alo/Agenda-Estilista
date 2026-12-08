import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createFinancialCredentialResolver } from './credentials';
import { createOrdersGateway,buildProductionPilotOrderPayload,orderPayloadHash,financialEvidenceObject } from './orders.gateway';
import { createPetOrderDispatcher } from './orders.dispatch';
import { cancelarTurnoPet } from '../turnos/turnos.service';
import { adminStore,cipher,fixture,harness,operation,pool,q,response,state,type Fixture,type Operation } from './financial.test-support';
import type { ProductionPilotContract } from './financial.policy';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';

harness();
function resolver(f:Fixture) {
  return createFinancialCredentialResolver(pool,cipher,f.config,
    {exchangeAuthorizationCode:async()=>{throw new Error('AUTH_EXCHANGE_FORBIDDEN');},refreshCredentials:async()=>{throw new Error('UNEXPECTED_REFRESH');}},()=>true);
}
function runtime(f:Fixture,op:Operation,hook?:(init?:RequestInit)=>Promise<Response>) {
  const seen:{body:unknown;key:string|null}[]=[];
  const productionPilot=f.ctx.environment==='production';
  const gateway=createOrdersGateway(async(input,init)=>{
    assert.equal(String(input),'https://api.mercadopago.com/v1/orders');
    seen.push({body:init?.body,key:new Headers(init?.headers).get('X-Idempotency-Key')});
    const persisted=await state(f,op);
    assert.ok(persisted.create_admitted_at); assert.equal(persisted.credential_revision_used,1);
    return hook?hook(init):Response.json(response(f,op,productionPilot?{processing_mode:'manual',capture_mode:'automatic'}:{}));
  },5000,undefined,undefined,productionPilot?{payloadProfile:'production_pilot'}:{});
  const credentials=resolver(f);
  return {seen,gateway,credentials,dispatcher:createPetOrderDispatcher(pool,credentials,gateway,()=>true)};
}
function faultDatabase(hooks:{commitAck?:boolean;association?:boolean}):Pick<Pool,'query'|'getConnection'> {
  let fail=true;
  return {query:pool.query.bind(pool),getConnection:async()=>{
    const connection=await pool.getConnection();
    return new Proxy(connection,{get(target,property){
      if(property==='commit'&&hooks.commitAck)return async()=>{
        await target.commit(); if(fail){fail=false;throw new Error('FIXTURE_COMMIT_ACK_LOST');}
      };
      if(property==='query'&&hooks.association)return async(sql:string,args?:unknown[])=>{
        if(fail&&sql.includes('SET order_id=COALESCE')){fail=false;throw new Error('FIXTURE_ASSOCIATION_WRITE_FAILED');}
        return target.query(sql,args);
      };
      const value:unknown=Reflect.get(target,property);
      return typeof value==='function'?value.bind(target):value;
    }});
  }};
}
function deferred(){let resolve!:()=>void;const wait=new Promise<void>(done=>{resolve=done;});return{wait,resolve};}

async function pilotFixture(){
  const base=await fixture(),ctx={...base.ctx,environment:'production' as const};
  const binding=await adminStore.saveVerifiedGrant(ctx,{...base.grant,expectedRevision:0});
  const f={...base,ctx,config:{...base.config,environment:ctx.environment},accountId:binding.accountId,bindingId:binding.id};
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  const pilot:ProductionPilotContract={localId:f.localId,clienteId:f.clienteId,bindingId:f.bindingId,sellerId:f.grant.sellerId,
    applicationId:f.ctx.applicationId,slug:'pelu2',amount:'1.00',operationLimit:1,
    startsAt:'2000-01-01T00:00:00.000Z',endsAt:'2099-01-01T00:00:00.000Z'};
  return {f,pilot};
}
function pilotDatabase(f:Fixture,afterFirstCommit?:()=>Promise<void>):Pick<Pool,'query'|'getConnection'>{
  const args=(sql:string,values:unknown[]|undefined)=>sql.includes('local_id IN (SELECT id FROM locales WHERE slug=')
    ?values?.map(value=>value==='pelu2'?f.slug:value):values;
  let first=true;
  return {query:((sql:string,values?:unknown[])=>pool.query(sql,args(sql,values))) as Pool['query'],getConnection:async()=>{
    const connection=await pool.getConnection();
    return new Proxy(connection,{get(target,property){
      if(property==='query')return (sql:string,values?:unknown[])=>target.query(sql,args(sql,values));
      if(property==='commit'&&afterFirstCommit)return async()=>{
        await target.commit();if(first){first=false;await afterFirstCommit();}
      };
      const value:unknown=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
    }});
  }};
}

test('Orders admission: default closed even with persisted hold; no credential/HTTP work',async()=>{
  const f=await fixture(),op=await operation(f),r=runtime(f,op);
  assert.deepEqual(await createPetOrderDispatcher(pool,r.credentials,r.gateway).dispatchCreation(f.localId,op.id),{status:'disabled'});
  assert.equal(r.seen.length,0); assert.equal((await state(f,op)).create_admitted_at,null);
});

test('Orders admission: concurrent processes commit one immutable POST; replay is local and creation cannot confirm payment',async()=>{
  const f=await fixture(),op=await operation(f),r=runtime(f,op,async()=>Response.json(response(f,op,
    {status:'processed',status_detail:'accredited',transactions:{payments:[{id:'PAY1',status:'approved',paid_amount:'1.00'}]}})));
  const other=createPetOrderDispatcher(pool,r.credentials,r.gateway,()=>true);
  const results=await Promise.all([r.dispatcher.dispatchCreation(f.localId,op.id),other.dispatchCreation(f.localId,op.id)]);
  assert.equal(r.seen.length,1); assert.ok(results.some(result=>result.status==='ready'));
  assert.equal(r.seen[0].body,op.payload); assert.equal(r.seen[0].key,op.key);
  assert.equal((await r.dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');
  const row=await state(f,op);
  assert.equal(row.estado,'pendiente_pago'); assert.equal(row.payment_state,'none'); assert.equal(row.accredited_amount,'0.00');
  assert.equal(row.financial_evidence,null); assert.equal(row.credential_revision_used,1); assert.ok(row.order_id); assert.equal(row.claim_id,null);
  assert.ok(row.next_reconcile_at); assert.ok(Number(row.reconcile_generation)>=2);
});

test('Orders admission: scope, expired hold, closed readiness, changed credential revision and unlink deny new dispatch',async()=>{
  const f=await fixture(),op=await operation(f),foreign=await fixture(f.ctx.applicationId,'7712346'),r=runtime(f,op);
  assert.equal((await r.dispatcher.dispatchCreation(foreign.localId,op.id)).status,'not_admitted');
  const expired=await operation(f,-1),expiredRuntime=runtime(f,expired);
  assert.equal((await expiredRuntime.dispatcher.dispatchCreation(f.localId,expired.id)).status,'not_admitted');
  assert.equal(expiredRuntime.seen.length,0);
  let open=true;
  const closing={...r.credentials,resolveForCreation:async(localId:number,id:string)=>{
    const access=await r.credentials.resolveForCreation(localId,id);open=false;return access;
  }};
  await createPetOrderDispatcher(pool,closing,r.gateway,()=>open).dispatchCreation(f.localId,op.id);
  assert.equal((await state(f,op)).create_admitted_at,null);assert.equal(r.seen.length,0);
  const changing={...r.credentials,resolveForCreation:async(localId:number,id:string)=>{
    const access=await r.credentials.resolveForCreation(localId,id);
    await adminStore.rewrapCredentials(f.ctx,f.bindingId,1);
    return access;
  }};
  assert.equal((await createPetOrderDispatcher(pool,changing,r.gateway,()=>true).dispatchCreation(f.localId,op.id)).status,'uncertain');
  assert.equal((await state(f,op)).create_admitted_at,null); assert.equal(r.seen.length,0);
  const unlinking={...r.credentials,resolveForCreation:async(localId:number,id:string)=>{
    const access=await r.credentials.resolveForCreation(localId,id);await adminStore.disconnectCurrentBinding(f.ctx);return access;
  }};
  await createPetOrderDispatcher(pool,unlinking,r.gateway,()=>true).dispatchCreation(f.localId,op.id);
  assert.equal((await state(f,op)).create_admitted_at,null);assert.equal(r.seen.length,0);
});

test('Orders admission: lost commit ACK sacrifices send, preserves admission and never sends a replacement',async()=>{
  const f=await fixture(),op=await operation(f),r=runtime(f,op);
  const dispatcher=createPetOrderDispatcher(faultDatabase({commitAck:true}),r.credentials,r.gateway,()=>true);
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'uncertain');
  assert.equal(r.seen.length,0);assert.ok((await state(f,op)).create_admitted_at);
  assert.equal((await r.dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');assert.equal(r.seen.length,0);
});

test('Orders admission: response persistence failure preserves exposure, key and due work without another POST',async()=>{
  const f=await fixture(),op=await operation(f),r=runtime(f,op);
  const dispatcher=createPetOrderDispatcher(faultDatabase({association:true}),r.credentials,r.gateway,()=>true);
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'uncertain');
  const row=await state(f,op);
  assert.ok(row.create_admitted_at);assert.equal(row.checkout_state,'uncertain');assert.equal(row.order_id,null);
  assert.equal(row.mp_idempotency_key,op.key);assert.ok(row.next_reconcile_at);
  assert.equal((await r.dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');assert.equal(r.seen.length,1);
});

test('Orders admission: timeout/409/identity mismatch remain uncertain; Retry-After survives and never enables second create',async()=>{
  const f=await fixture();
  for(const mode of ['timeout','conflict','mismatch'] as const){
    const op=await operation(f);
    let calls=0;
    const gateway=createOrdersGateway(async()=>{
      calls++;
      if(mode==='timeout')return new Promise<Response>(()=>undefined);
      if(mode==='conflict')return new Response('PRIVATE_ERROR',{status:409,headers:{'Retry-After':'120'}});
      return Response.json(response(f,op,{user_id:'999'}));
    },20);
    const dispatcher=createPetOrderDispatcher(pool,resolver(f),gateway,()=>true);
    assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'uncertain');
    const row=await state(f,op);assert.equal(row.checkout_state,'uncertain');assert.ok(row.create_admitted_at);assert.equal(row.order_id,null);
    assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');assert.equal(calls,1);
    if(mode==='conflict'){
      const [delay]=await q<RowDataPacket[]>('SELECT next_reconcile_at>TIMESTAMPADD(SECOND,110,UTC_TIMESTAMP(3)) AS respected FROM pet_booking_operations WHERE id=? AND local_id=?',[op.id,f.localId]);
      assert.equal(delay.respected,1);
    }
  }
});

test('Orders admission: late valid response after cancel/unlink records identity without revival or clearing another claim',async t=>{
  const f=await fixture(),op=await operation(f),entered=deferred(),finish=deferred();
  selectPrivateRolloutFixture(t,f.localId);
  const r=runtime(f,op,async()=>{entered.resolve();await finish.wait;return Response.json(response(f,op));});
  const running=r.dispatcher.dispatchCreation(f.localId,op.id);await entered.wait;
  const otherClaim=randomUUID();
  try{
    await cancelarTurnoPet(f.localId,op.turnoId);await adminStore.disconnectCurrentBinding(f.ctx);
    await q("UPDATE pet_booking_operations SET claim_id=?,claim_action='get',claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?",[otherClaim,op.id,f.localId]);
  }finally{finish.resolve();}
  assert.equal((await running).status,'uncertain');
  const row=await state(f,op);
  assert.equal(row.estado,'cancelado');assert.equal(row.cancellation_reason,'admin');assert.ok(row.order_id);
  assert.equal(row.checkout_url,null);assert.equal(row.claim_id,otherClaim);assert.equal(row.claim_action,'get');
  assert.equal(row.payment_state,'none');assert.equal(row.financial_evidence,null);
});

test('stage A dispatch: tuple/quota denied before credential work; external mutation cannot widen the captured pilot',async()=>{
  const {f,pilot}=await pilotFixture(),op=await operation(f),r=runtime(f,op);let reads=0;
  const credentials={...r.credentials,resolveForCreation:async(localId:number,id:string)=>{reads++;return r.credentials.resolveForCreation(localId,id);}};
  const supplied={...pilot,clienteId:pilot.clienteId+1};
  const denied=createPetOrderDispatcher(pilotDatabase(f),credentials,r.gateway,()=>true,undefined,supplied);
  supplied.clienteId=pilot.clienteId;
  assert.equal((await denied.dispatchCreation(f.localId,op.id)).status,'not_admitted');assert.equal(reads,0);
  const other=await operation(f);
  await q("UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?",[other.turnoId,f.localId]);
  const full=createPetOrderDispatcher(pilotDatabase(f),credentials,r.gateway,()=>true,undefined,pilot);
  assert.equal((await full.dispatchCreation(f.localId,op.id)).status,'not_admitted');
  assert.equal(reads,0);assert.equal(r.seen.length,0);assert.equal((await state(f,op)).create_admitted_at,null);
});

test('stage A dispatch: two guarded processes admit the own quota row once and preserve immutable bytes/key',async()=>{
  const {f,pilot,op}=await b1Prepared(),r=runtime(f,op),db=pilotDatabase(f);
  const one=createPetOrderDispatcher(db,r.credentials,r.gateway,()=>true,undefined,pilot);
  const two=createPetOrderDispatcher(db,r.credentials,r.gateway,()=>true,undefined,pilot);
  const results=await Promise.all([one.dispatchCreation(f.localId,op.id),two.dispatchCreation(f.localId,op.id)]);
  assert.equal(r.seen.length,1);assert.ok(results.some(result=>result.status==='ready'));
  assert.equal(r.seen[0].key,op.key);assert.equal(r.seen[0].body,op.payload);
  assert.equal((await one.dispatchCreation(f.localId,op.id)).status,'already_admitted');
  const row=await state(f,op);assert.ok(row.create_admitted_at);assert.ok(row.order_id);assert.ok(row.next_reconcile_at);
  assert.equal(row.payment_state,'none');assert.equal(row.estado,'pendiente_pago');
});

test('stage A dispatch: conditions changed after credential resolution are rejected again under admission locks',async()=>{
  const {f,pilot,op}=await b1Prepared(),r=runtime(f,op);
  const credentials={...r.credentials,resolveForCreation:async(localId:number,id:string)=>{
    const value=await r.credentials.resolveForCreation(localId,id);
    await q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);return value;
  }};
  await createPetOrderDispatcher(pilotDatabase(f),credentials,r.gateway,()=>true,undefined,pilot).dispatchCreation(f.localId,op.id);
  assert.equal(r.seen.length,0);assert.equal((await state(f,op)).create_admitted_at,null);
});

test('Orders stage 1: a well-hashed non-pilot payload is rejected before durable admission',async()=>{
  const {f,pilot}=await pilotFixture(),op=await operation(f),r=runtime(f,op);
  const dispatcher=createPetOrderDispatcher(pilotDatabase(f),r.credentials,r.gateway,()=>true,undefined,pilot);
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'not_admitted');
  assert.equal((await state(f,op)).create_admitted_at,null);assert.equal(r.seen.length,0);
});

for(const change of ['creation_gate','settings','unlink','credential_revision'] as const){
  test(`stage A dispatch: ${change} closing after commit cannot erase admission or allow another POST`,async()=>{
     const {f,pilot,op}=await b1Prepared(),r=runtime(f,op);let open=true;
    const db=pilotDatabase(f,async()=>{
      if(change==='creation_gate')open=false;
      else if(change==='settings')await q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);
      else if(change==='unlink')await adminStore.disconnectCurrentBinding(f.ctx);
      else await adminStore.rewrapCredentials(f.ctx,f.bindingId,1);
    });
    const dispatcher=createPetOrderDispatcher(db,r.credentials,r.gateway,()=>open,undefined,pilot);
    assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'uncertain');
    const row=await state(f,op);assert.ok(row.create_admitted_at);assert.ok(row.next_reconcile_at);
     assert.equal(row.checkout_state,'rejected');assert.equal(row.claim_id,null);assert.equal(row.mp_idempotency_key,op.key);
    assert.equal(row.order_id,null);assert.equal(r.seen.length,0);
    open=true;assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');assert.equal(r.seen.length,0);
  });
}

for(const outcome of ['response','failure'] as const){
  test(`stage A dispatch: gates closing during ${outcome} retain identity or uncertainty and durable follow-up`,async()=>{
     const {f,pilot,op}=await b1Prepared(),entered=deferred(),finish=deferred();let open=true;
    const r=runtime(f,op,async()=>{entered.resolve();await finish.wait;
       if(outcome==='failure')throw new Error('SIMULATED_CONNECTION_LOST');return Response.json(response(f,op,{processing_mode:'manual',capture_mode:'automatic'}));});
    const dispatcher=createPetOrderDispatcher(pilotDatabase(f),r.credentials,r.gateway,()=>open,undefined,pilot);
    const running=dispatcher.dispatchCreation(f.localId,op.id);
    await Promise.race([entered.wait,running.then(result=>{throw new Error(`HTTP_NOT_REACHED:${result.status}`);})]);
    try{open=false;await q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);}
    finally{finish.resolve();}
    const result=await running,row=await state(f,op);
    assert.equal(result.status,outcome==='response'?'ready':'uncertain');assert.ok(row.create_admitted_at);assert.ok(row.next_reconcile_at);
    assert.equal(row.order_id,outcome==='response'?`ORD_${op.id}`:null);assert.equal(row.mp_idempotency_key,op.key);
    assert.equal(row.payment_state,'none');assert.equal(row.estado,'pendiente_pago');assert.equal(r.seen.length,1);
    assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'disabled');
    open=true;assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');assert.equal(r.seen.length,1);
  });
}

async function b1Prepared(){
  const {f,pilot}=await pilotFixture(),base=await operation(f);
  const payload=buildProductionPilotOrderPayload({operationId:base.id,amount:'1.00',frontendOrigin:f.config.frontendUrl,slug:'pelu2'});
  await q('UPDATE pet_booking_operations SET order_payload=?,order_payload_hash=? WHERE id=? AND local_id=?',[payload,orderPayloadHash(payload),base.id,f.localId]);
  return {f,pilot,op:{...base,payload}};
}

test('B1 association: authenticated created without financial arrays can offer only initial navigation, never credit money',async()=>{
  const {f,pilot,op}=await b1Prepared();let posts=0;
  const gateway=createOrdersGateway(async(_url,init)=>{posts++;assert.equal(init?.method,'POST');assert.equal(init?.body,op.payload);
    return Response.json(response(f,op,{processing_mode:'manual',capture_mode:'automatic'}));},5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const dispatcher=createPetOrderDispatcher(pilotDatabase(f),resolver(f),gateway,()=>true,undefined,pilot);
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'ready');const row=await state(f,op);
  assert.equal(posts,1);assert.equal(financialEvidenceObject(row.financial_evidence)?.initialNavigation,'awaiting_payer');
  assert.equal(row.payment_state,'none');assert.equal(row.accredited_amount,'0.00');assert.equal(row.estado,'pendiente_pago');
  assert.equal(row.requires_review,0);assert.ok(row.checkout_url);assert.ok(row.next_reconcile_at);
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');assert.equal(posts,1);
});

for(const patch of [{status:'processing',status_detail:'in_process'},{total_paid_amount:'0.25'}, {capture_mode:'automatic_async'}]){
  test(`B1 association: noninitial ${Object.keys(patch)[0]} records identity but never offers Checkout`,async()=>{
    const {f,pilot,op}=await b1Prepared();
    const gateway=createOrdersGateway(async()=>Response.json(response(f,op,{processing_mode:'manual',capture_mode:'automatic',...patch})),
      5000,undefined,undefined,{payloadProfile:'production_pilot'});
    assert.equal((await createPetOrderDispatcher(pilotDatabase(f),resolver(f),gateway,()=>true,undefined,pilot).dispatchCreation(f.localId,op.id)).status,'uncertain');
    const row=await state(f,op);assert.equal(row.order_id,`ORD_${op.id}`);assert.equal(row.checkout_url,null);
    assert.equal(financialEvidenceObject(row.financial_evidence)?.initialNavigation,'blocked');assert.equal(row.payment_state,'none');assert.ok(row.next_reconcile_at);
  });
}

test('B1 association: late created response after financial history/review cannot reopen navigation or clear another claim',async()=>{
  const {f,pilot,op}=await b1Prepared(),entered=deferred(),finish=deferred();let open=true;
  const gateway=createOrdersGateway(async()=>{entered.resolve();await finish.wait;
    return Response.json(response(f,op,{processing_mode:'manual',capture_mode:'automatic'}));},5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const dispatcher=createPetOrderDispatcher(pilotDatabase(f),resolver(f),gateway,()=>open,undefined,pilot);
  const running=dispatcher.dispatchCreation(f.localId,op.id);
  await Promise.race([entered.wait,running.then(result=>{throw new Error(`HTTP_NOT_REACHED:${result.status}`);})]);
  const other=randomUUID(),verified={initialNavigation:'blocked',payments:[{id:'p1',paid_amount:'1.00'}]};
  try{
    open=false;
    await q(`UPDATE pet_booking_operations SET claim_id=?,claim_action='get',claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),
      payment_state='paid',accredited_amount='1.00',requires_review=1,review_reason='PAYMENT_LATE',review_opened_at=UTC_TIMESTAMP(3),
      financial_evidence=CAST(? AS JSON) WHERE id=? AND local_id=?`,[other,JSON.stringify(verified),op.id,f.localId]);
  }finally{finish.resolve();}
  assert.equal((await running).status,'uncertain');const row=await state(f,op),evidence=financialEvidenceObject(row.financial_evidence)!;
  assert.equal(evidence.initialNavigation,'blocked');assert.deepEqual(evidence.payments,verified.payments);assert.equal(row.checkout_url,null);
  assert.equal(row.claim_id,other);assert.equal(row.claim_action,'get');assert.equal(row.review_reason,'PAYMENT_LATE');
  assert.equal(row.payment_state,'paid');assert.equal(row.accredited_amount,'1.00');assert.equal(row.order_id,`ORD_${op.id}`);assert.ok(row.next_reconcile_at);
});
