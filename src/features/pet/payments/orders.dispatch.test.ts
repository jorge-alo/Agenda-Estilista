import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createFinancialCredentialResolver } from './credentials';
import { createOrdersGateway,buildProductionPilotOrderPayload,orderPayloadHash,financialEvidenceObject } from './orders.gateway';
import { createPetOrderDispatcher } from './orders.dispatch';
import { createPetOrderReconciler } from './orders.reconcile';
import { classifyPilotResolution,type PilotQuotaOperation } from './productionPilot.quota';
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
     assert.equal(row.checkout_state,'uncertain');assert.equal(row.claim_id,null);assert.equal(row.mp_idempotency_key,op.key);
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

test('B1 association: authenticated created without detail, modes or financial arrays offers Checkout only',async()=>{
  const {f,pilot,op}=await b1Prepared();let posts=0;
  const gateway=createOrdersGateway(async(_url,init)=>{posts++;assert.equal(init?.method,'POST');assert.equal(init?.body,op.payload);
    return Response.json(response(f,op,{status_detail:undefined,future_field:{}}));},5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const dispatcher=createPetOrderDispatcher(pilotDatabase(f),resolver(f),gateway,()=>true,undefined,pilot);
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'ready');const row=await state(f,op);
  assert.equal(posts,1);assert.equal(financialEvidenceObject(row.financial_evidence)?.initialNavigation,'awaiting_payer');
  assert.equal(row.payment_state,'none');assert.equal(row.accredited_amount,'0.00');assert.equal(row.estado,'pendiente_pago');
  assert.equal(row.order_id,`ORD_${op.id}`);assert.equal(row.provider_status_detail,null);
  assert.equal(row.requires_review,0);assert.ok(row.checkout_url);assert.ok(row.next_reconcile_at);
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');assert.equal(posts,1);
});

test('B1 association: created without URL records association but does not expose or permanently reject Checkout',async()=>{
  const {f,pilot,op}=await b1Prepared();
  const gateway=createOrdersGateway(async()=>Response.json(response(f,op,{status_detail:undefined,checkout_url:undefined})),
    5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const dispatcher=createPetOrderDispatcher(pilotDatabase(f),resolver(f),gateway,()=>true,undefined,pilot);
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'uncertain');
  const row=await state(f,op);assert.equal(row.order_id,`ORD_${op.id}`);assert.equal(row.checkout_url,null);
  assert.equal(row.checkout_state,'uncertain');assert.equal(financialEvidenceObject(row.financial_evidence)?.initialNavigation,'awaiting_payer');
  assert.equal(row.payment_state,'none');assert.ok(row.next_reconcile_at);
});

test('stage 3 evidence: sparse accredited CREATE retains exposure and a subsequent GET can apply credit',async()=>{
  const {f,pilot,op}=await b1Prepared(),db=pilotDatabase(f),credentials=resolver(f),methods:string[]=[];
  const gateway=createOrdersGateway(async(_url,init)=>{
    const method=String(init?.method);methods.push(method);
    return Response.json(response(f,op,{status:'processed',status_detail:'accredited',total_paid_amount:'1.00',
      ...(method==='GET'?{transactions:{payments:[{
        id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',
      }]}}:{})}));
  },5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const dispatcher=createPetOrderDispatcher(db,credentials,gateway,()=>true,undefined,pilot);
  assert.deepEqual(await dispatcher.dispatchCreation(f.localId,op.id),{status:'uncertain'});
  const associated=await state(f,op),evidence=financialEvidenceObject(associated.financial_evidence);
  assert.equal(evidence?.initialNavigation,'blocked');assert.ok(evidence?.unappliedCredit);
  assert.equal(evidence?.reviewObservation,undefined);assert.equal(associated.accredited_amount,'0.00');
  assert.equal(associated.estado,'pendiente_pago');assert.equal(associated.checkout_url,null);
  const worker=createPetOrderReconciler({db,resolver:credentials,gateway,dispatcher:{dispatchCreation:async()=>{throw new Error('CREATE_FORBIDDEN');}},
    scope:{applicationId:pilot.applicationId,environment:'production',local:{localId:f.localId,bindingId:f.bindingId,sellerId:pilot.sellerId},
      pilot:{clienteId:f.clienteId,slug:'pelu2',amount:'1.00'}}});
  assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
  const paid=await state(f,op);
  assert.deepEqual(methods,['POST','GET']);assert.equal(paid.accredited_amount,'1.00');
  assert.equal(paid.estado,'activo');assert.equal(paid.requires_review,0);assert.equal(paid.checkout_url,null);
});

for(const signal of ['refunded','charged_back','accredited with live attempt'] as const){
  test(`stage 3 evidence: ${signal} from CREATE blocks later credit`,async()=>{
    const {f,pilot,op}=await b1Prepared(),db=pilotDatabase(f),credentials=resolver(f),now=Date.now();
    const at=(step:number)=>new Date(now+step*1000).toISOString();
    const contradictory=signal==='accredited with live attempt';
    const payment={id:'p1',status:'processing',status_detail:'in_process',paid_amount:'0.00'};
    const initial=contradictory?{status:'processed',status_detail:'accredited',transactions:{payments:[payment]}}
      :{status:signal,status_detail:undefined};
    let reply:Record<string,unknown>={};const methods:string[]=[];
    const gateway=createOrdersGateway(async(input,init)=>{
      const method=String(init?.method);methods.push(method);
      assert.equal(new URL(String(input)).pathname,method==='POST'?'/v1/orders':`/v1/orders/ORD_${op.id}`);
      return Response.json(response(f,op,method==='POST'?{...initial,
        checkout_url:undefined,last_updated_date:at(0)}:reply));
    },5000,undefined,undefined,{payloadProfile:'production_pilot'});
    const dispatcher=createPetOrderDispatcher(db,credentials,gateway,()=>true,undefined,pilot);
    const worker=createPetOrderReconciler({db,resolver:credentials,gateway,dispatcher:{dispatchCreation:async()=>{throw new Error('CREATE_FORBIDDEN');}},
      scope:{applicationId:pilot.applicationId,environment:'production',local:{localId:f.localId,bindingId:f.bindingId,sellerId:pilot.sellerId},
        pilot:{clienteId:f.clienteId,slug:'pelu2',amount:'1.00'}}});
    assert.deepEqual(await dispatcher.dispatchCreation(f.localId,op.id),{status:'uncertain'});
    const associated=await state(f,op),anchor=financialEvidenceObject(associated.financial_evidence)?.reviewObservation;
    assert.equal(financialEvidenceObject(financialEvidenceObject(anchor)?.order)?.status,initial.status);
    assert.deepEqual(financialEvidenceObject(anchor)?.evidencePresence,{payments:contradictory,refunds:false,chargebacks:false});
    if(contradictory)assert.deepEqual(financialEvidenceObject(anchor)?.payments,[payment]);
    for(const observation of [...(contradictory?[]:[{checkout_url:undefined,last_updated_date:at(1)}]),
      {status:'processed',status_detail:'accredited',last_updated_date:at(2),total_paid_amount:'1.00',transactions:{
        payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]}}]){
      reply=observation;
      await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
      assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
      const row=await state(f,op),saved=financialEvidenceObject(row.financial_evidence);
      assert.equal(row.order_id,associated.order_id);assert.equal(row.mp_idempotency_key,associated.mp_idempotency_key);
      assert.equal(row.estado,'pendiente_pago');assert.equal(row.payment_state,'none');assert.equal(row.accredited_amount,'0.00');
      assert.equal(row.requires_review,1);assert.ok(row.next_reconcile_at);assert.equal(row.checkout_url,null);
      assert.deepEqual(saved?.reviewObservation,anchor);assert.equal(financialEvidenceObject(saved?.lastObservation)?.reviewObservation,undefined);
    }
    assert.deepEqual(methods,contradictory?['POST','GET']:['POST','GET','GET']);
  });
}

test('stage 3 evidence: CREATE association rollback retains the first stored adverse observation without stealing a claim',async()=>{
  const {f,pilot,op}=await b1Prepared(),base=pilotDatabase(f),entered=deferred(),finish=deferred();
  let posts=0,failed=false;
  const db:Pick<Pool,'query'|'getConnection'>={...base,getConnection:async()=>{
    const connection=await base.getConnection();return new Proxy(connection,{get(target,key){
      if(key==='query')return (sql:string,values?:unknown[])=>{
        if(sql.includes('SET order_id=COALESCE')){failed=true;throw new Error('FIXTURE_ASSOCIATION_WRITE_FAILED');}
        return target.query(sql,values);
      };
      const value:unknown=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    }});
  }};
  const gateway=createOrdersGateway(async(_url,init)=>{
    assert.equal(init?.method,'POST');posts++;entered.resolve();await finish.wait;
    return Response.json(response(f,op,{status:'processing',status_detail:'in_process'}));
  },5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const running=createPetOrderDispatcher(db,resolver(f),gateway,()=>true,undefined,pilot).dispatchCreation(f.localId,op.id);
  await Promise.race([entered.wait,running.then(result=>{throw new Error(`HTTP_NOT_REACHED:${result.status}`);})]);
  const other=randomUUID(),saved={order:{id:`ORD_${op.id}`,status:'refunded'},
    evidencePresence:{payments:false,refunds:false,chargebacks:false},payments:[],refunds:[],chargebacks:[]};
  try{
    await q(`UPDATE pet_booking_operations SET order_id=?,claim_id=?,claim_action='get',
      claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),financial_evidence=CAST(? AS JSON) WHERE id=? AND local_id=?`,
      [`ORD_${op.id}`,other,JSON.stringify({initialNavigation:'blocked',lastObservation:saved}),op.id,f.localId]);
  }finally{finish.resolve();}
  assert.equal((await running).status,'uncertain');assert.equal(failed,true);assert.equal(posts,1);
  const row=await state(f,op),history=financialEvidenceObject(row.financial_evidence);
  assert.deepEqual(history?.reviewObservation,saved);
  assert.equal(financialEvidenceObject(financialEvidenceObject(history?.lastObservation)?.order)?.status,'processing');
  assert.equal(row.order_id,`ORD_${op.id}`);assert.equal(row.claim_id,other);assert.equal(row.claim_action,'get');
  assert.equal(row.checkout_url,null);assert.equal(row.estado,'pendiente_pago');assert.equal(row.accredited_amount,'0.00');
});

for(const patch of [{status:'processing',status_detail:'in_process'},{total_paid_amount:'0.25'},{status_detail:'expired'}]){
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
  let before:RowDataPacket|undefined;
  try{
    open=false;
    await q(`UPDATE pet_booking_operations SET claim_id=?,claim_action='get',claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),
      payment_state='paid',accredited_amount='1.00',requires_review=1,review_reason='PAYMENT_LATE',review_opened_at=UTC_TIMESTAMP(3),
      financial_evidence=CAST(? AS JSON) WHERE id=? AND local_id=?`,[other,JSON.stringify(verified),op.id,f.localId]);
    before=await state(f,op);
  }finally{finish.resolve();}
  assert.equal((await running).status,'uncertain');const row=await state(f,op),evidence=financialEvidenceObject(row.financial_evidence)!;
  assert.ok(before);
  assert.equal(evidence.initialNavigation,'blocked');assert.deepEqual(evidence.payments,verified.payments);assert.equal(row.checkout_url,before.checkout_url);
  assert.equal(row.claim_id,other);assert.equal(row.claim_action,'get');assert.equal(row.review_reason,'PAYMENT_LATE');
  assert.equal(row.payment_state,'paid');assert.equal(row.accredited_amount,'1.00');assert.equal(row.order_id,`ORD_${op.id}`);
  assert.deepEqual(row.financial_evidence,before.financial_evidence);assert.equal(row.provider_status_detail,before.provider_status_detail);
  assert.deepEqual(row.next_reconcile_at,before.next_reconcile_at);assert.equal(row.reconcile_generation,before.reconcile_generation);
  assert.equal(row.checkout_state,before.checkout_state);
});

test('B1 association: late compatible CREATE that lost its claim cannot mutate a terminally resolved operation',async()=>{
  const {f,pilot,op}=await b1Prepared(),entered=deferred(),finish=deferred();
  const gateway=createOrdersGateway(async()=>{entered.resolve();await finish.wait;
    return Response.json(response(f,op));},5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const dispatcher=createPetOrderDispatcher(pilotDatabase(f),resolver(f),gateway,()=>true,undefined,pilot);
  const running=dispatcher.dispatchCreation(f.localId,op.id);
  await Promise.race([entered.wait,running.then(result=>{throw new Error(`HTTP_NOT_REACHED:${result.status}`);})]);
  const at=new Date().toISOString(),atDb=at.slice(0,23).replace('T',' ');
  const verified={initialNavigation:'blocked',order:{id:`ORD_${op.id}`,status:'canceled',status_detail:null,total_amount:'1.00',
    total_paid_amount:'0.00',currency:'ARS',updated_at:at,processing_mode:null,capture_mode:null},
    evidencePresence:{payments:true,refunds:true,chargebacks:true},payments:[],refunds:[],chargebacks:[]};
  let before:RowDataPacket|undefined;
  try{
    await q("UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?",[op.turnoId,f.localId]);
    await q(`UPDATE pet_booking_operations SET order_id=?,checkout_state='rejected',checkout_url=NULL,
      claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,payment_state='closed_unpaid',accredited_amount='0.00',
      refunded_amount='0.00',provider_status='canceled',provider_status_detail=NULL,provider_updated_at=?,verified_at=?,
      requires_review=0,review_reason=NULL,last_error_code=NULL,next_reconcile_at=NULL,financial_evidence=CAST(? AS JSON)
      WHERE id=? AND local_id=?`,[`ORD_${op.id}`,atDb,atDb,JSON.stringify(verified),op.id,f.localId]);
    before=await state(f,op);
  }finally{finish.resolve();}
  assert.equal((await running).status,'uncertain');
  const row=await state(f,op);assert.ok(before);
  for(const key of ['financial_evidence','provider_status','provider_status_detail','provider_updated_at','verified_at',
    'payment_state','accredited_amount','refunded_amount','requires_review','review_reason','next_reconcile_at',
    'reconcile_generation','checkout_state','checkout_url','order_id','version'])assert.deepEqual(row[key],before[key],key);
  assert.equal(row.claim_id,null);
  assert.equal(classifyPilotResolution({...row,turn_state:row.estado,provider_updated_at:at,
    mutation_started:0} as PilotQuotaOperation),'closed_unpaid');
});

test('B1 association: lost claim still associates an unbound live Order and schedules reconciliation',async()=>{
  const {f,pilot,op}=await b1Prepared(),entered=deferred(),finish=deferred();
  const gateway=createOrdersGateway(async()=>{entered.resolve();await finish.wait;
    return Response.json(response(f,op));},5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const dispatcher=createPetOrderDispatcher(pilotDatabase(f),resolver(f),gateway,()=>true,undefined,pilot);
  const running=dispatcher.dispatchCreation(f.localId,op.id);
  await Promise.race([entered.wait,running.then(result=>{throw new Error(`HTTP_NOT_REACHED:${result.status}`);})]);
  let before:RowDataPacket|undefined;
  try{
    await q(`UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,claim_expires_at=NULL,
      next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[op.id,f.localId]);
    before=await state(f,op);
  }finally{finish.resolve();}
  assert.equal((await running).status,'uncertain');
  const row=await state(f,op);assert.ok(before);
  assert.equal(row.order_id,`ORD_${op.id}`);assert.equal(row.checkout_url,before.checkout_url);
  assert.deepEqual(row.financial_evidence,before.financial_evidence);assert.equal(row.provider_status_detail,before.provider_status_detail);
  assert.equal(row.checkout_state,before.checkout_state);assert.equal(row.claim_id,null);assert.ok(row.next_reconcile_at);
  assert.equal(row.reconcile_generation,before.reconcile_generation+1);assert.equal(row.version,before.version+1);
});

for(const late of ['different_url','no_url','transport_failure','positive_fee','different_order','unparsed_order'] as const){
  test(`B1 rework: late CREATE (${late}) cannot replace a link recovered by reconciliation`,async()=>{
    const {f,pilot,op}=await b1Prepared(),db=pilotDatabase(f),entered=deferred(),finish=deferred(),credentials=resolver(f);
    const url='https://www.mercadopago.com.ar/checkout/v1/redirect?p=recovered',date=new Date().toISOString();
    let posts=0,searches=0;
    const gateway=createOrdersGateway(async(input,init)=>{
      if(init?.method==='POST'){
        posts++;entered.resolve();await finish.wait;
        if(late==='transport_failure')throw new Error('LOCAL_TRANSPORT_FAILURE');
        return Response.json(response(f,op,{checkout_url:late==='no_url'?undefined:response(f,op).checkout_url,
          ...(late==='different_order'||late==='unparsed_order'?{id:`ORD_${randomUUID()}`}:{}),
          ...(late==='unparsed_order'?{total_paid_amount:'not-money'}:{}),
          marketplace_fee:late==='positive_fee'||late==='different_order'?'0.01':undefined}));
      }
      assert.equal(init?.method,'GET');assert.equal(new URL(String(input)).searchParams.get('external_reference'),op.id);
      searches++;return Response.json({paging:{total:1},data:[response(f,op,{checkout_url:url,last_updated_date:date})]});
    },5000,undefined,undefined,{payloadProfile:'production_pilot'});
    const dispatcher=createPetOrderDispatcher(db,credentials,gateway,()=>true,undefined,pilot);
    const worker=createPetOrderReconciler({db,resolver:credentials,gateway,dispatcher:{dispatchCreation:async()=>{throw new Error('CREATE_FORBIDDEN');}},
      scope:{applicationId:pilot.applicationId,environment:'production',local:{localId:f.localId,bindingId:f.bindingId,sellerId:pilot.sellerId},
        pilot:{clienteId:f.clienteId,slug:'pelu2',amount:'1.00'}}});
    const running=dispatcher.dispatchCreation(f.localId,op.id);
    await Promise.race([entered.wait,running.then(result=>{throw new Error(`HTTP_NOT_REACHED:${result.status}`);})]);
    let recovered:RowDataPacket;
    try{
      await q(`UPDATE pet_booking_operations SET claim_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)),
        next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[op.id,f.localId]);
      assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
      recovered=await state(f,op);assert.equal(recovered.checkout_url,url);assert.equal(recovered.order_id,`ORD_${op.id}`);
    }finally{finish.resolve();}
    const result=await running;assert.equal(result.status,'uncertain');
    if(late==='different_order')assert.equal(result.code,'PET_ORDER_IDENTITY_MISMATCH');
    if(late==='unparsed_order')assert.equal(result.code,'PET_ORDER_INVALID_RESPONSE');
    const row=await state(f,op);assert.equal(posts,1);assert.equal(searches,1);assert.equal(row.order_id,recovered.order_id);
    assert.equal(row.payment_state,'none');assert.equal(row.accredited_amount,'0.00');assert.equal(row.estado,'pendiente_pago');
    assert.deepEqual(row.provider_updated_at,recovered.provider_updated_at);
    if(late==='positive_fee'){
      assert.equal(row.checkout_url,null);assert.equal(row.checkout_state,'rejected');
      assert.equal(financialEvidenceObject(row.financial_evidence)?.initialNavigation,'blocked');
    }else{
      assert.equal(row.checkout_url,url);assert.equal(row.checkout_state,'ready');
      assert.deepEqual(row.financial_evidence,recovered.financial_evidence);assert.equal(row.version,recovered.version);
    }
  });
}

test('B1 parser isolation: technical review before first association does not reject the first valid search',async()=>{
  const {f,pilot,op}=await b1Prepared(),db=pilotDatabase(f),credentials=resolver(f);
  let posts=0,searches=0;
  const gateway=createOrdersGateway(async(input,init)=>{
    if(init?.method==='POST'){
      posts++;return Response.json(response(f,op,{total_paid_amount:'not-money'}));
    }
    assert.equal(init?.method,'GET');assert.equal(new URL(String(input)).searchParams.get('external_reference'),op.id);
    return Response.json({paging:{total:1},data:[response(f,op,++searches===1?{total_paid_amount:'not-money'}:{status_detail:undefined})]});
  },5000,undefined,undefined,{payloadProfile:'production_pilot'});
  const dispatcher=createPetOrderDispatcher(db,credentials,gateway,()=>true,undefined,pilot);
  assert.deepEqual(await dispatcher.dispatchCreation(f.localId,op.id),{status:'uncertain',code:'PET_ORDER_INVALID_RESPONSE'});
  const before=await state(f,op);assert.ok(before.create_admitted_at);assert.ok(before.next_reconcile_at);
  assert.equal(before.order_id,null);assert.equal(before.checkout_url,null);assert.equal(before.financial_evidence,null);
  assert.equal(before.checkout_state,'uncertain');assert.equal(before.claim_id,null);
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted');
  const worker=createPetOrderReconciler({db,resolver:credentials,gateway,dispatcher,
    scope:{applicationId:pilot.applicationId,environment:'production',local:{localId:f.localId,bindingId:f.bindingId,sellerId:pilot.sellerId},
      pilot:{clienteId:f.clienteId,slug:'pelu2',amount:'1.00'}}});
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
  const review=await state(f,op);assert.equal(review.order_id,null);assert.equal(review.financial_evidence,null);
  assert.equal(review.review_reason,'UNKNOWN_PROVIDER_STATE');assert.equal(review.checkout_url,null);
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
  const row=await state(f,op);assert.equal(posts,1);assert.equal(row.order_id,`ORD_${op.id}`);
  assert.equal(row.checkout_state,'ready');assert.equal(row.mp_idempotency_key,before.mp_idempotency_key);
  assert.equal(row.estado,'pendiente_pago');assert.equal(row.payment_state,'none');assert.equal(row.requires_review,0);
  assert.equal(row.checkout_url,response(f,op).checkout_url);assert.equal(searches,2);
});

for(const fence of ['generation','claim'] as const)for(const format of ['parsed','unparsed'] as const){
  test(`B1 identity: search of another ${format} Order under stale ${fence} cannot apply its observation`,async()=>{
    const {f,pilot,op}=await b1Prepared(),db=pilotDatabase(f),credentials=resolver(f);
    const createEntered=deferred(),finishCreate=deferred(),searchEntered=deferred(),finishSearch=deferred();
    const original=`ORD_${op.id}`,otherOrder=`ORD_${randomUUID()}`,otherClaim=randomUUID();
    let posts=0,searches=0;
    const gateway=createOrdersGateway(async(input,init)=>{
      if(init?.method==='POST'){
        posts++;createEntered.resolve();await finishCreate.wait;
        return Response.json(response(f,op,{checkout_url:undefined}));
      }
      assert.equal(init?.method,'GET');
      if(new URL(String(input)).pathname.endsWith(`/${original}`))return Response.json(response(f,op));
      assert.equal(new URL(String(input)).searchParams.get('external_reference'),op.id);
      searches++;searchEntered.resolve();await finishSearch.wait;
      return Response.json({paging:{total:1},data:[response(f,op,{id:otherOrder,marketplace_fee:'0.01',
        ...(format==='unparsed'?{total_paid_amount:'not-money'}:{})})]});
    },5000,undefined,undefined,{payloadProfile:'production_pilot'});
    const dispatcher=createPetOrderDispatcher(db,credentials,gateway,()=>true,undefined,pilot);
    const worker=createPetOrderReconciler({db,resolver:credentials,gateway,dispatcher:{dispatchCreation:async()=>{throw new Error('CREATE_FORBIDDEN');}},
      scope:{applicationId:pilot.applicationId,environment:'production',local:{localId:f.localId,bindingId:f.bindingId,sellerId:pilot.sellerId},
        pilot:{clienteId:f.clienteId,slug:'pelu2',amount:'1.00'}}});
    const creating=dispatcher.dispatchCreation(f.localId,op.id);
    let searching:ReturnType<typeof worker.runOperation>|undefined;
    try{
      await Promise.race([createEntered.wait,creating.then(result=>{throw new Error(`CREATE_NOT_REACHED:${result.status}`);})]);
      await q(`UPDATE pet_booking_operations SET claim_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)),
        next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[op.id,f.localId]);
      searching=worker.runOperation(f.localId,op.id);
      await Promise.race([searchEntered.wait,searching.then(result=>{throw new Error(`SEARCH_NOT_REACHED:${result.status}`);})]);
      finishCreate.resolve();assert.equal((await creating).status,'uncertain');
      const before=await state(f,op);assert.equal(before.order_id,original);assert.ok(before.claim_id);
      if(fence==='claim')await q(`UPDATE pet_booking_operations SET claim_id=?,claim_action='get',
        claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?`,[otherClaim,op.id,f.localId]);
      finishSearch.resolve();assert.equal((await searching).status,'processed');
      const row=await state(f,op);assert.equal(posts,1);assert.equal(searches,1);assert.equal(row.order_id,original);
      for(const key of ['financial_evidence','checkout_url','checkout_state','provider_status','provider_updated_at',
        'payment_state','accredited_amount','refunded_amount','estado'])assert.deepEqual(row[key],before[key],key);
      assert.equal(row.claim_id,fence==='claim'?otherClaim:null);
      assert.equal(row.review_reason,fence==='claim'?null:format==='parsed'?'FINANCIAL_MISMATCH':'UNKNOWN_PROVIDER_STATE');
      assert.equal(row.last_error_code,fence==='claim'?null:format==='parsed'?'PET_ORDER_IDENTITY_MISMATCH':'PET_ORDER_INVALID_RESPONSE');
      assert.ok(row.next_reconcile_at);
      if(fence==='generation'&&format==='unparsed'){
        await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
        assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
        const recovered=await state(f,op);assert.equal(recovered.order_id,original);assert.equal(recovered.requires_review,0);
        assert.equal(recovered.checkout_url,response(f,op).checkout_url);assert.equal(recovered.checkout_state,'ready');
        assert.equal(posts,1);
      }
    }finally{finishCreate.resolve();finishSearch.resolve();await creating;await searching;}
  });
}
