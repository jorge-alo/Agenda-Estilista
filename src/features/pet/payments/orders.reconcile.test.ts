import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool,PoolConnection, RowDataPacket } from 'mysql2/promise';
import { createOrdersGateway, ORDERS_MAX_BYTES, OrdersGatewayError, type OrderExpectation, type OrderSnapshot, type OrdersGateway } from './orders.gateway';
import { createFinancialCredentialResolver } from './credentials';
import { createPetOrderReconciler, assessOrder, calculateReconcileBackoffMs } from './orders.reconcile';
import { createPetOrderWebhookQueue } from './webhook.service';
import { createPetOrderWebhookHandler } from './webhook.routes';
import { FinancialCredential } from './credentials';
import { fixture, harness, operation, pool, q, response, state, type Fixture, type Operation, cipher } from './financial.test-support';
import { createHmac } from 'node:crypto';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import { buildProductionPilotOrderPayload,orderPayloadHash,financialEvidenceObject,boundedOrderObservation } from './orders.gateway';
import { inspectEvidence, requiresReadOnlyReconciliation, retainEvidence } from './orders.evidence';
import { adminStore } from './financial.test-support';

harness();
const SECRET='local-reconcile-signing-secret';
function snapshot(f:Fixture,op:Operation,overrides:Partial<OrderSnapshot>={}):OrderSnapshot{
  return {id:`ORD_${op.id}`,sellerId:f.grant.sellerId,applicationId:f.ctx.applicationId,externalReference:op.id,
    amount:'1.00',currency:'ARS',status:'processed',statusDetail:'accredited',checkoutUrl:null,updatedAt:new Date().toISOString(),
    totalPaidAmount:'1.00',evidencePresence:{payments:true,refunds:true,chargebacks:true},
    transactions:{payments:[{id:'PAY-1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',currency:'ARS'}],refunds:[],chargebacks:[]},
    ...overrides};
}
async function admitted(f:Fixture,op:Operation){
  await q(`UPDATE pet_booking_operations SET order_id=?,create_admitted_at=created_at,checkout_state='ready',
    next_reconcile_at=UTC_TIMESTAMP(3),reconcile_generation=1 WHERE id=? AND local_id=?`,[`ORD_${op.id}`,op.id,f.localId]);
}
function reconciler(f:Fixture,op:Operation,remote:(credential:FinancialCredential)=>Promise<OrderSnapshot>,
  db:Pick<Pool,'query'|'getConnection'>=pool,cancel:(credential:FinancialCredential,key:string)=>Promise<OrderSnapshot>=remote,
  search:OrdersGateway['search']=async()=>({kind:'inconclusive_empty'}),
  dispatch:()=>Promise<{status:string;code?:string}>=async()=>({status:'disabled'})){
  const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{exchangeAuthorizationCode:async()=>{throw new Error('AUTH_CODE_FORBIDDEN');},
    refreshCredentials:async()=>{throw new Error('UNEXPECTED_REFRESH');}});
  const injected:OrdersGateway={create:async()=>{throw new Error('CREATE_FORBIDDEN');},
    get:async (credential:FinancialCredential)=>remote(credential),search,
    cancel:async (credential:FinancialCredential,_expected:OrderExpectation,_id:string,key:string)=>cancel(credential,key)} as unknown as OrdersGateway;
  return createPetOrderReconciler({db,gateway:injected,resolver,dispatcher:{dispatchCreation:dispatch},
    scope:{applicationId:f.ctx.applicationId,environment:f.ctx.environment,
      local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId}}});
}
function webhookSignature(dataId:string,requestId:string,ts:string){
  const manifest=`id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;
  return `ts=${ts},v1=${createHmac('sha256',SECRET).update(manifest).digest('hex')}`;
}

test('assessment credits only unique fully captured ARS transactions and detects duplicate, partial, wrong refund and chargeback',()=>{
  const f={id:'ORD_1',sellerId:'1',applicationId:'2',externalReference:randomUUID(),amount:'1.00',currency:'ARS' as const,
    status:'processed',statusDetail:'accredited',checkoutUrl:null,updatedAt:null,
    totalPaidAmount:'1.00',evidencePresence:{payments:true,refunds:true,chargebacks:true},
    transactions:{payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',currency:'ARS'}],refunds:[],chargebacks:[]}} satisfies OrderSnapshot;
  assert.equal(assessOrder(f,'1.00').paymentState,'paid');
  assert.equal(assessOrder({...f,transactions:{...f.transactions,payments:[...f.transactions.payments,...f.transactions.payments]}},'1.00').paymentState,'paid');
  assert.equal(assessOrder({...f,transactions:{...f.transactions,payments:[...f.transactions.payments,{...f.transactions.payments[0],paid_amount:'0.90'}]}},'1.00').review,'FINANCIAL_MISMATCH');
  assert.equal(assessOrder({...f,transactions:{...f.transactions,payments:[{...f.transactions.payments[0],paid_amount:'0.90'}]}},'1.00').review,'FINANCIAL_MISMATCH');
  const partial={...f,transactions:{...f.transactions,payments:[{...f.transactions.payments[0],refunded_amount:'0.25'}],
    refunds:[{id:'r1',transaction_id:'p1',amount:'0.25',status:'approved'}]}};
  assert.equal(assessOrder(partial,'1.00').review,'PARTIAL_REFUND');
  assert.equal(assessOrder({...partial,transactions:{...partial.transactions,refunds:[{id:'r1',transaction_id:'other',amount:'0.25',status:'approved'}]}},'1.00').review,'FINANCIAL_MISMATCH');
  assert.equal(assessOrder({...f,transactions:{...f.transactions,chargebacks:[{id:'cb1',transaction_id:'p1',status:'opened'}]}},'1.00').paymentState,'disputed');
});

test('periodic reconciler confirms full accredited payment only before deadline and stops normal polling',async()=>{
  const f=await fixture(),op=await operation(f);await admitted(f,op);
  let requests=0;
  const worker=reconciler(f,op,async credential=>{requests++;assert.equal(credential.operationId,op.id);return snapshot(f,op);});
  const result=await worker.runCycle(0),row=await state(f,op);
  assert.equal(result.processed,1);assert.equal(requests,1);assert.equal(row.estado,'activo');
  assert.equal(row.payment_state,'paid');assert.equal(row.accredited_amount,'1.00');assert.equal(row.requires_review,0);
  assert.equal(row.next_reconcile_at,null);assert.ok(row.paid_at);assert.ok(row.financial_evidence);
});

test('periodic recovery gets paid Order when an old webhook is rejected; local policy rejects but durable polling continues',async t=>{
  const f=await fixture(),op=await operation(f);await admitted(f,op);
  selectPrivateRolloutFixture(t,f.localId);
  const orderId=`ORD_${op.id}`,requestId='old-event-request',now=Date.now(),oldTs=String(Math.floor(now/1000)-301);
  const queue=createPetOrderWebhookQueue(pool),handler=createPetOrderWebhookHandler({applicationId:f.ctx.applicationId,
    environment:'test',secret:SECRET,queue,now:()=>now,scope:{applicationId:f.ctx.applicationId,environment:f.ctx.environment,
      local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},pilot:{clienteId:f.clienteId,slug:f.slug as 'pelu2',amount:'1.00'}}});
  let status=0;const response={status(value:number){status=value;return this;},json(){return this;},send(){return this;}} as any;
  const req={get:(name:string)=>name==='x-signature'?webhookSignature(orderId,requestId,oldTs):name==='x-request-id'?requestId:undefined,
    query:{'data.id':orderId},body:{type:'order',data:{id:orderId}}} as any;
  await handler(req,response);assert.equal(status,401);
  assert.equal((await state(f,op)).next_reconcile_at!==null,true);
  let calls=0;const worker=reconciler(f,op,async()=>{calls++;return snapshot(f,op);});
  await worker.runCycle(0);
  const row=await state(f,op);assert.equal(calls,1);assert.equal(row.estado,'activo');assert.equal(row.payment_state,'paid');
});

test('creation uncertainty searches persisted reference, associates one match, and never issues another create',async()=>{
  const f=await fixture(),op=await operation(f);
  await q(`UPDATE pet_booking_operations SET create_admitted_at=created_at,checkout_state='uncertain',order_id=NULL,
    next_reconcile_at=UTC_TIMESTAMP(3),reconcile_generation=1 WHERE id=? AND local_id=?`,[op.id,f.localId]);
  let searches=0,creates=0;
  const worker=reconciler(f,op,async()=>{throw new Error('GET_NOT_EXPECTED');},pool,async()=>{throw new Error('CANCEL_NOT_EXPECTED');},
    async(_credential,expected)=>{searches++;assert.equal(expected.externalReference,op.id);return{kind:'found',order:snapshot(f,op)};},
    async()=>{creates++;return{status:'ready'};});
  await worker.runCycle(0);
  const row=await state(f,op);assert.equal(searches,1);assert.equal(creates,0);assert.equal(row.order_id,`ORD_${op.id}`);
  assert.equal(row.estado,'activo');assert.equal(row.payment_state,'paid');assert.equal(row.next_reconcile_at,null);

  const second=await fixture(),other=await operation(second);
  await q(`UPDATE pet_booking_operations SET create_admitted_at=created_at,checkout_state='uncertain',order_id=NULL,
    next_reconcile_at=UTC_TIMESTAMP(3),reconcile_generation=1 WHERE id=? AND local_id=?`,[other.id,second.localId]);
  let emptyCreates=0;
  const empty=reconciler(second,other,async()=>{throw new Error('GET_NOT_EXPECTED');},pool,async()=>{throw new Error('CANCEL_NOT_EXPECTED');},
    async()=>({kind:'inconclusive_empty'}),async()=>{emptyCreates++;return{status:'ready'};});
  await empty.runCycle(0);
  const unresolved=await state(second,other);assert.equal(unresolved.order_id,null);assert.equal(unresolved.payment_state,'none');
  assert.ok(unresolved.next_reconcile_at);assert.equal(unresolved.checkout_state,'uncertain');assert.equal(emptyCreates,0);
});

test('webhook generation arriving during remote GET fences old result and leaves immediate recovery due',async t=>{
  const f=await fixture(),op=await operation(f);await admitted(f,op);
  selectPrivateRolloutFixture(t,f.localId);
  let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),wait=new Promise<void>(resolve=>{release=resolve;});
  const worker=reconciler(f,op,async()=>{entered();await wait;return snapshot(f,op);});
  const cycle=worker.runCycle(0);await started;
  const orderId=`ORD_${op.id}`,requestId='event-during-get',ts=String(Math.floor(Date.now()/1000));
  const response={status(value:number){assert.equal(value,200);return this;},json(){return this;},send(){return this;}} as any;
  const handler=createPetOrderWebhookHandler({applicationId:f.ctx.applicationId,environment:'test',secret:SECRET,
    queue:createPetOrderWebhookQueue(pool),scope:{applicationId:f.ctx.applicationId,environment:f.ctx.environment,
      local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},pilot:{clienteId:f.clienteId,slug:f.slug as 'pelu2',amount:'1.00'}}});
  await handler({get:(name:string)=>name==='x-signature'?webhookSignature(orderId,requestId,ts):name==='x-request-id'?requestId:undefined,
    query:{'data.id':orderId},body:{type:'order',data:{id:orderId}}} as any,response);
  release();await cycle;
  const row=await state(f,op);assert.equal(row.estado,'pendiente_pago');assert.equal(row.payment_state,'none');
  assert.equal(row.reconcile_generation,2);assert.equal(row.claim_id,null);assert.ok(row.next_reconcile_at);
  const retained=financialEvidenceObject(financialEvidenceObject(row.financial_evidence)?.unappliedCredit);
  assert.deepEqual(retained?.payments,snapshot(f,op).transactions.payments);
  const [due]=await q<RowDataPacket[]>('SELECT next_reconcile_at<=UTC_TIMESTAMP(3) AS due FROM pet_booking_operations WHERE id=? AND local_id=?',[op.id,f.localId]);
  assert.equal(due.due,1);
});

test('two reconciler instances claim one GET; paid response after hold expiry remains canceled and opens PAYMENT_LATE review',async()=>{
  const f=await fixture(),op=await operation(f,-1);await admitted(f,op);
  let calls=0;let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),wait=new Promise<void>(resolve=>{release=resolve;});
  const make=()=>reconciler(f,op,async()=>{calls++;entered();await wait;return snapshot(f,op);});
  const a=make(),b=make(),first=a.runCycle(0);await started;const second=b.runCycle(0);release();await Promise.all([first,second]);
  const row=await state(f,op);assert.equal(calls,1);assert.equal(row.estado,'cancelado');assert.equal(row.cancellation_reason,'expired');
  assert.equal(row.payment_state,'paid');assert.equal(row.requires_review,1);assert.equal(row.review_reason,'PAYMENT_LATE');
  assert.equal(row.next_reconcile_at,null);assert.equal(row.financial_evidence!==null,true);
});

test('partial refund does not confirm; dispute preserves an already-active turn and opens persistent review',async()=>{
  const partial=await fixture(),partialOp=await operation(partial);await admitted(partial,partialOp);
  const partialSnapshot=snapshot(partial,partialOp,{transactions:{payments:[{id:'PAY-1',status:'processed',status_detail:'accredited',
    amount:'1.00',paid_amount:'1.00',refunded_amount:'0.25',currency:'ARS'}],
    refunds:[{id:'REF-1',transaction_id:'PAY-1',amount:'0.25',status:'approved'}],chargebacks:[]}});
  await reconciler(partial,partialOp,async()=>partialSnapshot).runCycle(0);
  const partialState=await state(partial,partialOp);
  assert.equal(partialState.estado,'pendiente_pago');assert.equal(partialState.payment_state,'none');
  assert.equal(partialState.accredited_amount,'0.00');assert.equal(partialState.refunded_amount,'0.00');
  assert.ok(partialState.requires_review);assert.ok(partialState.next_reconcile_at);

  const disputed=await fixture(),disputedOp=await operation(disputed);
  await q("UPDATE turnos SET estado='activo' WHERE id=? AND local_id=?",[disputedOp.turnoId,disputed.localId]);
  await admitted(disputed,disputedOp);
  const disputedSnapshot=snapshot(disputed,disputedOp,{transactions:{...snapshot(disputed,disputedOp).transactions,
    chargebacks:[{id:'CB-1',transaction_id:'PAY-1',status:'opened'}]}});
  await reconciler(disputed,disputedOp,async()=>disputedSnapshot).runCycle(0);
  const disputedState=await state(disputed,disputedOp);
  assert.equal(disputedState.estado,'activo');assert.equal(disputedState.accredited_amount,'0.00');
  assert.equal(disputedState.review_reason,'DISPUTED');assert.ok(disputedState.next_reconcile_at);
});

test('expired created Order is canceled with its persistent key and not polled after definitive unpaid closure',async()=>{
  const f=await fixture(),op=await operation(f,-1),cancelled=snapshot(f,op,{status:'cancelled',statusDetail:'cancelled',totalPaidAmount:'0.00',
    transactions:{payments:[],refunds:[],chargebacks:[]}});await admitted(f,op);
  let cancels=0;
  const worker=reconciler(f,op,async()=>{throw new Error('GET_NOT_EXPECTED');},pool,async()=>{cancels++;return cancelled;});
  await worker.runCycle(0);
  const row=await state(f,op);assert.equal(cancels,1);assert.ok(row.cancel_idempotency_key);
  assert.equal(row.estado,'cancelado');assert.equal(row.cancellation_reason,'expired');
  assert.equal(row.payment_state,'closed_unpaid');assert.equal(row.accredited_amount,'0.00');
  assert.equal(row.claim_id,null);assert.equal(row.next_reconcile_at,null);
  await worker.runCycle(0);assert.equal(cancels,1);
});

test('stale provider status cannot overwrite newer persisted evidence and is retried with local backoff',async()=>{
  const f=await fixture(),op=await operation(f);await admitted(f,op);
  await q("UPDATE pet_booking_operations SET provider_updated_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),payment_state='pending' WHERE id=? AND local_id=?",[op.id,f.localId]);
  const worker=reconciler(f,op,async()=>snapshot(f,op,{updatedAt:new Date(Date.now()-60000).toISOString()}));
  await worker.runCycle(0);
  const row=await state(f,op),[due]=await q<RowDataPacket[]>(`SELECT next_reconcile_at BETWEEN
    TIMESTAMPADD(SECOND,10,UTC_TIMESTAMP(3)) AND TIMESTAMPADD(SECOND,20,UTC_TIMESTAMP(3)) AS backoff
    FROM pet_booking_operations WHERE id=? AND local_id=?`,[op.id,f.localId]);
  assert.equal(row.estado,'pendiente_pago');assert.equal(row.payment_state,'pending');assert.equal(due.backoff,1);
});

test('incompatible Order identity opens immediate financial review; Retry-After is not shortened to the booking deadline',async()=>{
  const f=await fixture(),op=await operation(f);await admitted(f,op);
  const mismatch=reconciler(f,op,async()=>{throw new OrdersGatewayError('PET_ORDER_IDENTITY_MISMATCH');});
  await mismatch.runCycle(0);
  let row=await state(f,op);assert.equal(row.review_reason,'FINANCIAL_MISMATCH');assert.equal(row.requires_review,1);
  const retry=await fixture(),retryOp=await operation(retry);await admitted(retry,retryOp);
  const throttled=reconciler(retry,retryOp,async()=>{throw new OrdersGatewayError('PET_ORDER_UNAVAILABLE',180000);});
  await throttled.runCycle(0);
  row=await state(retry,retryOp);
  const [delay]=await q<RowDataPacket[]>('SELECT next_reconcile_at>=TIMESTAMPADD(SECOND,175,UTC_TIMESTAMP(3)) AS preserved FROM pet_booking_operations WHERE id=? AND local_id=?',[retryOp.id,retry.localId]);
  assert.equal(delay.preserved,1);assert.ok(row.next_reconcile_at);
});

test('reconcile error backoff uses 15/30/60/120/300 seconds and never shortens Retry-After',()=>{
  assert.deepEqual([null,15,30,60,120,300].map(value=>calculateReconcileBackoffMs(value)),
    [15000,30000,60000,120000,300000,300000]);
  assert.equal(calculateReconcileBackoffMs(15,90000),90000);
});

test('owner workflow: even a complete refund keeps late-payment review open during the pilot',async()=>{
  const f=await fixture(),op=await operation(f,-1);await admitted(f,op);
  await q("UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?",[op.turnoId,f.localId]);
  await q(`UPDATE pet_booking_operations SET payment_state='paid',accredited_amount='1.00',requires_review=1,
    review_reason='PAYMENT_LATE',review_opened_at=UTC_TIMESTAMP(3),review_acknowledged_at=UTC_TIMESTAMP(3),
    review_actor_user_id=?,cancellation_reason='expired' WHERE id=? AND local_id=?`,[f.ctx.userId,op.id,f.localId]);
  const payments=[{id:'PAY-1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',refunded_amount:'0.25',currency:'ARS'}];
  const partial=snapshot(f,op,{transactions:{payments,refunds:[{id:'REF-1',transaction_id:'PAY-1',status:'approved',amount:'0.25'}],chargebacks:[]}});
  await reconciler(f,op,async()=>partial).runCycle(0);
  let row=await state(f,op);assert.equal(row.requires_review,1);assert.equal(row.refunded_amount,'0.00');assert.equal(row.estado,'cancelado');
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  const insufficient=snapshot(f,op,{totalPaidAmount:'0.50',transactions:{payments:[{...payments[0],paid_amount:'0.50',refunded_amount:'0.50'}],
    refunds:[{id:'REF-1',transaction_id:'PAY-1',status:'approved',amount:'0.50'}],chargebacks:[]}});
  await reconciler(f,op,async()=>insufficient).runCycle(0);
  row=await state(f,op);assert.equal(row.requires_review,1);assert.equal(row.review_acknowledged_at,null);
  assert.equal(row.accredited_amount,'1.00');assert.equal(row.refunded_amount,'0.00');
  assert.equal(row.review_resolved_at,null);
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  const full=snapshot(f,op,{transactions:{payments:[{...payments[0],refunded_amount:'1.00'}],
    refunds:[{id:'REF-1',transaction_id:'PAY-1',status:'approved',amount:'0.25'},{id:'REF-2',transaction_id:'PAY-1',status:'approved',amount:'0.75'}],chargebacks:[]}});
  await reconciler(f,op,async()=>full).runCycle(0);
  row=await state(f,op);assert.equal(row.payment_state,'paid');assert.equal(row.refunded_amount,'0.00');assert.equal(row.requires_review,1);
  assert.equal(row.review_resolved_at,null);assert.equal(row.review_reason,'PAYMENT_LATE');assert.equal(row.estado,'cancelado');
  assert.ok(row.next_reconcile_at);assert.equal(row.cancellation_reason,'expired');
  const evidence=financialEvidenceObject(row.financial_evidence)!;
  assert.deepEqual(financialEvidenceObject(evidence.reviewObservation)?.refunds,partial.transactions.refunds);
  assert.deepEqual(financialEvidenceObject(evidence.lastObservation)?.refunds,full.transactions.refunds);
});

function assessmentSnapshot(overrides:Partial<OrderSnapshot>={}):OrderSnapshot{
  return {id:'ORD_fixture',sellerId:'1',applicationId:'2',externalReference:randomUUID(),amount:'1.00',currency:'ARS',
    status:'processed',statusDetail:'accredited',checkoutUrl:null,updatedAt:null,totalPaidAmount:'1.00',
    evidencePresence:{payments:true,refunds:true,chargebacks:true},transactions:{payments:[
      {id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]},...overrides};
}
const emptyEvidence={payments:[],refunds:[],chargebacks:[]};
for(const missing of ['payments','refunds','chargebacks','totalPaidAmount'] as const){
  test(`evidence: missing ${missing} cannot prove payment, refund or unpaid closure`,()=>{
    for(const status of ['processed','canceled']){
      const complete=assessmentSnapshot({status,transactions:status==='canceled'?emptyEvidence:assessmentSnapshot().transactions,
        totalPaidAmount:status==='canceled'?'0.00':'1.00'});
      const partial=missing==='totalPaidAmount'?{...complete,totalPaidAmount:null}
        :{...complete,evidencePresence:{...complete.evidencePresence,[missing]:false}};
      const result=assessOrder(partial,'1.00');
      assert.equal(result.paymentState,null);assert.equal(result.accredited,null);assert.equal(result.refunded,null);
      assert.equal(result.review,'UNKNOWN_PROVIDER_STATE');assert.equal(result.open,true);assert.equal(result.incomplete,true);
    }
  });
}

test('evidence: only explicit empty zero and terminal state prove closure; financial activity or mismatched total remains open',()=>{
  for(const status of ['canceled','cancelled','rejected']){
    const f=assessmentSnapshot({status,totalPaidAmount:'0.00',transactions:emptyEvidence});
    assert.equal(assessOrder(f,'1.00').paymentState,'closed_unpaid');
    const active={...f,transactions:{...emptyEvidence,payments:[{id:'p1',status:'rejected'}]}};
    assert.equal(assessOrder(active,'1.00').paymentState,null);assert.equal(assessOrder(active,'1.00').open,true);
  }
  const open=assessOrder(assessmentSnapshot({status:'created',totalPaidAmount:'0',transactions:emptyEvidence}),'1.00');
  assert.equal(open.paymentState,'pending');assert.equal(open.open,true);
  for(const f of [assessmentSnapshot({totalPaidAmount:'0.99'}),assessmentSnapshot({transactions:emptyEvidence})]){
    const result=assessOrder(f,'1.00');assert.equal(result.review,'FINANCIAL_MISMATCH');assert.equal(result.open,true);
  }
});

test('evidence: laboratory amount-only or approved variants do not relax production transaction proof',()=>{
  const variants:Record<string,string>[]=[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00'},
    {id:'p1',status:'approved',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'},
    {status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}];
  for(const payment of variants){
    const result=assessOrder(assessmentSnapshot({transactions:{...emptyEvidence,payments:[payment]}}),'1.00');
    assert.notEqual(result.paymentState,'paid');assert.notEqual(result.review,null);assert.equal(result.open,true);
  }
});

for(const expired of [false,true]){
  test(`evidence: sanitized canceled/expired without financial fields stays due (${expired?'expired':'live'} hold)`,async()=>{
    const f=await fixture(),op=await operation(f,expired?-1:900);await admitted(f,op);
    const methods:string[]=[],gateway=createOrdersGateway(async(_url,init)=>{
      methods.push(String(init?.method));return Response.json(response(f,op,{status:'canceled',status_detail:'expired'}));
    });
    const expected={externalReference:op.id,amount:'1.00'},id=`ORD_${op.id}`;
    const worker=reconciler(f,op,c=>gateway.get(c,expected,id),pool,(c,key)=>gateway.cancel(c,expected,id,key));
    await worker.runCycle();const row=await state(f,op);
    assert.deepEqual(methods,['GET']);assert.equal(row.payment_state,'none');assert.equal(row.accredited_amount,'0.00');
    assert.equal(row.review_reason,'UNKNOWN_PROVIDER_STATE');assert.equal(row.requires_review,1);assert.ok(row.next_reconcile_at);
    assert.equal(row.claim_id,null);assert.equal(row.estado,expired?'cancelado':'pendiente_pago');
    assert.equal(row.create_admitted_at!==null,true);assert.equal(row.order_id,id);
    const saved=typeof row.financial_evidence==='string'?JSON.parse(row.financial_evidence):row.financial_evidence;
    assert.equal(saved.lastObservation.order.total_paid_amount,null);
    assert.deepEqual(saved.lastObservation.evidencePresence,{payments:false,refunds:false,chargebacks:false});
  });
}

test('evidence: incomplete cancellation response continues GET-only follow-up with the original durable cancel key',async()=>{
  const f=await fixture(),op=await operation(f,-1);await admitted(f,op);
  const methods:string[]=[];let canceled=false,postedKey:string|null=null;
  const gateway=createOrdersGateway(async(_url,init)=>{
    methods.push(String(init?.method));
    if(init?.method==='POST'){canceled=true;postedKey=new Headers(init.headers).get('X-Idempotency-Key');}
    return Response.json(response(f,op,canceled?{status:'canceled',status_detail:'expired'}
      :{total_paid_amount:'0.00',transactions:emptyEvidence}));
  });
  const expected={externalReference:op.id,amount:'1.00'},id=`ORD_${op.id}`;
  const worker=reconciler(f,op,c=>gateway.get(c,expected,id),pool,(c,key)=>gateway.cancel(c,expected,id,key));
  await worker.runCycle();let row=await state(f,op);
  assert.deepEqual(methods,['GET','POST']);assert.equal(postedKey,row.cancel_idempotency_key);
  assert.equal(row.estado,'cancelado');assert.notEqual(row.payment_state,'closed_unpaid');assert.ok(row.next_reconcile_at);
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  await worker.runCycle();row=await state(f,op);
  assert.deepEqual(methods,['GET','POST','GET']);assert.equal(row.cancel_idempotency_key,postedKey);assert.ok(row.next_reconcile_at);
});

for(const expired of [false,true]){
  test(`evidence: incomplete then complete accreditation ${expired?'stays late':'confirms before deadline'}`,async()=>{
    const f=await fixture(),op=await operation(f,expired?-1:900);await admitted(f,op);let complete=false;
    const worker=reconciler(f,op,async()=>snapshot(f,op,complete?{}:{totalPaidAmount:null,evidencePresence:{payments:false,refunds:false,chargebacks:false},transactions:emptyEvidence}));
    await worker.runCycle();const first=await state(f,op);
    assert.equal(first.payment_state,'none');assert.equal(first.requires_review,1);assert.ok(first.next_reconcile_at);
    complete=true;
    await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
    await worker.runCycle();const row=await state(f,op);
    assert.equal(row.payment_state,'paid');assert.equal(row.accredited_amount,'1.00');assert.equal(row.estado,expired?'cancelado':'activo');
    assert.equal(row.requires_review,expired?1:0);assert.equal(row.review_reason,expired?'PAYMENT_LATE':null);
    assert.equal(row.next_reconcile_at,null);
  });
}

test('evidence: incomplete observations preserve commercial reviews, verified amounts and evidence without recursive growth',async()=>{
  for(const review of ['PAYMENT_LATE','PAYMENT_WITHOUT_ACTIVE_RESERVATION','PARTIAL_REFUND','DISPUTED'] as const){
    const f=await fixture(),op=await operation(f,-1);await admitted(f,op);
    const verified={order:{id:`ORD_${op.id}`,status:'processed'},payments:[{id:'p1',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]};
    await q("UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?",[op.turnoId,f.localId]);
    await q(`UPDATE pet_booking_operations SET payment_state=?,accredited_amount='1.00',refunded_amount='0.25',paid_at=created_at,
      requires_review=1,review_reason=?,review_opened_at=UTC_TIMESTAMP(3),financial_evidence=CAST(? AS JSON)
      WHERE id=? AND local_id=?`,[review==='DISPUTED'?'disputed':'paid',review,JSON.stringify(verified),op.id,f.localId]);
    const worker=reconciler(f,op,async()=>snapshot(f,op,{status:'canceled',totalPaidAmount:null,
      evidencePresence:{payments:false,refunds:false,chargebacks:false},transactions:emptyEvidence}));
    for(let i=0;i<2;i++){
      await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
      await worker.runCycle();const row=await state(f,op);
      assert.equal(row.review_reason,review);assert.equal(row.requires_review,1);assert.equal(row.review_resolved_at,null);
      assert.equal(row.payment_state,review==='DISPUTED'?'disputed':'paid');
      assert.equal(row.accredited_amount,'1.00');assert.equal(row.refunded_amount,'0.25');assert.ok(row.next_reconcile_at);
      const saved=typeof row.financial_evidence==='string'?JSON.parse(row.financial_evidence):row.financial_evidence;
      assert.deepEqual(saved.payments,verified.payments);assert.equal(saved.lastObservation.order.status,'canceled');
      assert.equal(saved.lastObservation.lastObservation,undefined);
    }
  }
});

test('evidence: even processing-state money prevents a new zero snapshot from closing history unpaid',async()=>{
  const f=await fixture(),op=await operation(f,-1);await admitted(f,op);
  await q("UPDATE pet_booking_operations SET payment_state='processing',accredited_amount='0.50' WHERE id=? AND local_id=?",[op.id,f.localId]);
  const worker=reconciler(f,op,async()=>snapshot(f,op,{status:'canceled',totalPaidAmount:'0.00',transactions:emptyEvidence}));
  await worker.runCycle();const row=await state(f,op);
  assert.equal(row.payment_state,'processing');assert.equal(row.accredited_amount,'0.50');assert.equal(row.review_reason,'FINANCIAL_MISMATCH');
  assert.ok(row.next_reconcile_at);assert.equal(row.estado,'cancelado');
});

test('evidence: search associates incomplete identity but never repeats CREATE or drops uncertain exposure',async()=>{
  const f=await fixture(),op=await operation(f);
  await q(`UPDATE pet_booking_operations SET create_admitted_at=created_at,checkout_state='uncertain',
    next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[op.id,f.localId]);
  let creates=0,searches=0;
  const gateway=createOrdersGateway(async(_url,init)=>{
    assert.equal(init?.method,'GET');searches++;return Response.json({data:[response(f,op,{status:'canceled',status_detail:'expired'})],paging:{total:'1'}});
  });
  const worker=reconciler(f,op,async()=>{throw new Error('GET_NOT_EXPECTED');},pool,async()=>{throw new Error('CANCEL_NOT_EXPECTED');},
    (c,e,begin,end)=>gateway.search(c,e,begin,end),async()=>{creates++;return{status:'ready'};});
  await worker.runCycle();const row=await state(f,op);
  assert.equal(creates,0);assert.equal(searches,1);assert.equal(row.order_id,`ORD_${op.id}`);assert.equal(row.payment_state,'none');
  assert.equal(row.checkout_state,'uncertain');assert.equal(row.requires_review,1);assert.ok(row.next_reconcile_at);
});

test('evidence: explicit later unpaid proof can resolve technical uncertainty and stop polling',async()=>{
  const f=await fixture(),op=await operation(f,-1);await admitted(f,op);let complete=false;
  const worker=reconciler(f,op,async()=>snapshot(f,op,{status:'canceled',statusDetail:'expired',
    totalPaidAmount:complete?'0.00':null,evidencePresence:{payments:complete,refunds:complete,chargebacks:complete},transactions:emptyEvidence}));
  await worker.runCycle();assert.ok((await state(f,op)).next_reconcile_at);
  complete=true;await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  await worker.runCycle();const row=await state(f,op);
  assert.equal(row.payment_state,'closed_unpaid');assert.equal(row.requires_review,0);assert.equal(row.next_reconcile_at,null);
  assert.equal(row.estado,'cancelado');
});

test('evidence: malformed provider evidence keeps commercial review and verified facts while applying error backoff',async()=>{
  const f=await fixture(),op=await operation(f);await admitted(f,op);
  const verified={payments:[{id:'p1',paid_amount:'1.00'}]};
  await q(`UPDATE pet_booking_operations SET payment_state='paid',accredited_amount='1.00',requires_review=1,
    review_reason='PAYMENT_LATE',review_opened_at=UTC_TIMESTAMP(3),financial_evidence=CAST(? AS JSON)
    WHERE id=? AND local_id=?`,[JSON.stringify(verified),op.id,f.localId]);
  const gateway=createOrdersGateway(async()=>Response.json(response(f,op,{total_paid_amount:'not-money'})));
  await reconciler(f,op,c=>gateway.get(c,{externalReference:op.id,amount:'1.00'},`ORD_${op.id}`)).runCycle();
  const row=await state(f,op);assert.equal(row.review_reason,'PAYMENT_LATE');assert.equal(row.accredited_amount,'1.00');
  assert.equal(row.last_error_code,'PET_ORDER_INVALID_RESPONSE');assert.ok(row.next_reconcile_at);
  assert.deepEqual(typeof row.financial_evidence==='string'?JSON.parse(row.financial_evidence):row.financial_evidence,verified);
  // Preserving commercial review must not hide a subsequent higher-priority identity mismatch.
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  const foreign=createOrdersGateway(async()=>Response.json(response(f,op,{user_id:'999'})));
  await reconciler(f,op,c=>foreign.get(c,{externalReference:op.id,amount:'1.00'},`ORD_${op.id}`)).runCycle();
  const mismatch=await state(f,op);assert.equal(mismatch.review_reason,'FINANCIAL_MISMATCH');
  assert.equal(mismatch.accredited_amount,'1.00');assert.ok(mismatch.next_reconcile_at);
});

test('review: large incomplete evidence preserves verified facts and commercial follow-up',async()=>{
  const f=await fixture(),op=await operation(f);await admitted(f,op);
  const verified={payments:[{id:'verified-payment',paid_amount:'1.00'}],refunds:[{id:'verified-refund',amount:'0.25'}]};
  await q(`UPDATE pet_booking_operations SET payment_state='paid',accredited_amount='1.00',refunded_amount='0.25',
    requires_review=1,review_reason='PARTIAL_REFUND',review_opened_at=UTC_TIMESTAMP(3),financial_evidence=CAST(? AS JSON)
    WHERE id=? AND local_id=?`,[JSON.stringify(verified),op.id,f.localId]);
  const id=(prefix:string,index:number)=>prefix.repeat(60)+String(index).padStart(4,'0');
  const payments=Array.from({length:100},(_,i)=>({id:id('p',i),payment_id:id('a',i),transaction_id:id('b',i),
    case_id:id('c',i),reference_id:id('d',i),status:'processed',status_detail:'accredited',amount:'0.01',paid_amount:'0.01',currency:'ARS'}));
  const refunds=Array.from({length:52},(_,i)=>({id:id('r',i),transaction_id:id('p',i),status:'approved',amount:'0.01'}));
  const body=JSON.stringify(response(f,op,{total_paid_amount:'1.00',transactions:{payments,refunds}}));
  assert.ok(Buffer.byteLength(body)>60000);assert.ok(Buffer.byteLength(body)<ORDERS_MAX_BYTES);
  let calls=0;
  const gateway=createOrdersGateway(async(_url,init)=>{calls++;assert.equal(init?.method,'GET');return new Response(body);});
  await reconciler(f,op,c=>gateway.get(c,{externalReference:op.id,amount:'1.00'},`ORD_${op.id}`)).runCycle();
  const row=await state(f,op),saved=typeof row.financial_evidence==='string'?JSON.parse(row.financial_evidence):row.financial_evidence;
  assert.equal(calls,1);assert.deepEqual(saved.payments,verified.payments);assert.deepEqual(saved.refunds,verified.refunds);
  assert.equal(row.payment_state,'paid');assert.equal(row.accredited_amount,'1.00');assert.equal(row.refunded_amount,'0.25');
  assert.equal(row.review_reason,'PARTIAL_REFUND');assert.equal(row.requires_review,1);assert.ok(row.next_reconcile_at);
  assert.equal(saved.lastObservation.truncated,true);assert.equal(saved.lastObservation.evidencePresence.chargebacks,false);
  assert.equal(saved.lastObservation.observedCounts.payments,100);assert.equal(saved.lastObservation.observedCounts.refunds,52);
  assert.equal(saved.lastObservation.observedCounts.chargebacks,null);
  assert.equal(saved.lastObservation.chargebacks,undefined);assert.ok(JSON.stringify(saved.lastObservation).length<1000);
});

async function b1Fixture(seconds=900){
  const base=await fixture(),ctx={...base.ctx,environment:'production' as const};
  const binding=await adminStore.saveVerifiedGrant(ctx,{...base.grant,expectedRevision:0});
  const f={...base,ctx,config:{...base.config,environment:ctx.environment},accountId:binding.accountId,bindingId:binding.id};
  const original=await operation(f,seconds),payload=buildProductionPilotOrderPayload({operationId:original.id,amount:'1.00',
    frontendOrigin:f.config.frontendUrl,slug:'pelu2'}),op={...original,payload};
  await q(`UPDATE pet_booking_operations SET order_payload=?,order_payload_hash=?,create_admitted_at=created_at,
    checkout_state='ready',order_id=?,checkout_url=?,next_reconcile_at=UTC_TIMESTAMP(3)
    WHERE id=? AND local_id=?`,[payload,orderPayloadHash(payload),`ORD_${op.id}`,
    `https://www.mercadopago.com.ar/checkout/v1/redirect?p=${op.id}`,op.id,f.localId]);
  const args=(sql:string,values?:unknown[])=>sql.includes('local_id IN (SELECT id FROM locales WHERE slug=')
    ?values?.map(value=>value==='pelu2'?f.slug:value):values;
  const db:Pick<Pool,'query'|'getConnection'>={query:((sql:string,values?:unknown[])=>pool.query(sql,args(sql,values))) as Pool['query'],
    getConnection:async()=>{
      const connection=await pool.getConnection();return new Proxy(connection,{get(target,property){
        if(property==='query')return (sql:string,values?:unknown[])=>target.query(sql,args(sql,values));
        const value:unknown=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
      }}) as PoolConnection;
    }};
  return {f,op,db};
}
function b1Worker(context:Awaited<ReturnType<typeof b1Fixture>>,reply:()=>Promise<Record<string,unknown>>,scoped=true){
  const {f,op,db}=context;
  const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{exchangeAuthorizationCode:async()=>{throw new Error('FORBIDDEN');}});
  const gateway=createOrdersGateway(async(_url,init)=>{assert.equal(init?.method,'GET');
    return Response.json(response(f,op,{processing_mode:'manual',capture_mode:'automatic',...await reply()}));});
  return createPetOrderReconciler({db,resolver,gateway,dispatcher:{dispatchCreation:async()=>{throw new Error('CREATE_FORBIDDEN');}},
    scope:{applicationId:f.ctx.applicationId,environment:'production',local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
      ...(scoped?{pilot:{clienteId:f.clienteId,slug:'pelu2' as const,amount:'1.00'}}:{})}});
}
async function b1Due(context:Awaited<ReturnType<typeof b1Fixture>>){
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[context.op.id,context.f.localId]);
}
function navigation(row:RowDataPacket){return financialEvidenceObject(row.financial_evidence)?.initialNavigation;}

test('B1 persistence: partial created reads keep the associated link without inventing money, review or deadlines',async()=>{
  const c=await b1Fixture(),before=await state(c.f,c.op),worker=b1Worker(c,async()=>({checkout_url:undefined,
    status_detail:undefined,processing_mode:undefined,capture_mode:undefined,transactions:{future_field:[]}}));
  for(let i=0;i<2;i++){
    await b1Due(c);await worker.runCycle();const row=await state(c.f,c.op);
    assert.equal(navigation(row),'awaiting_payer');assert.equal(row.payment_state,'none');assert.equal(row.accredited_amount,'0.00');
    assert.equal(row.refunded_amount,'0.00');assert.equal(row.requires_review,0);assert.equal(row.last_error_code,null);
    assert.equal(row.estado,'pendiente_pago');assert.equal(row.checkout_url,before.checkout_url);assert.equal(row.checkout_state,'ready');
    assert.deepEqual(row.expires_at,before.expires_at);assert.equal(row.mp_idempotency_key,before.mp_idempotency_key);assert.ok(row.next_reconcile_at);
    const evidence=financialEvidenceObject(row.financial_evidence)!,latest=financialEvidenceObject(evidence.lastObservation)??evidence;
    assert.deepEqual(latest.evidencePresence,{payments:false,refunds:false,chargebacks:false});
    assert.equal((latest.order as Record<string,unknown>).total_paid_amount,null);
  }
});

test('B1 recovery: live clean association can obtain a previously missing URL; historical rejection cannot',async()=>{
  for(const prior of ['uncertain','rejected']){
    const c=await b1Fixture();
    await q(`UPDATE pet_booking_operations SET checkout_state=?,checkout_url=NULL,
      financial_evidence=JSON_OBJECT('initialNavigation','awaiting_payer') WHERE id=? AND local_id=?`,[prior,c.op.id,c.f.localId]);
    const worker=b1Worker(c,async()=>({status_detail:undefined}));
    assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
    const row=await state(c.f,c.op);assert.equal(row.order_id,`ORD_${c.op.id}`);assert.equal(row.payment_state,'none');
    assert.equal(navigation(row),prior==='uncertain'?'awaiting_payer':'blocked');
    assert.equal(row.checkout_state,prior==='uncertain'?'ready':'rejected');
    assert.equal(row.checkout_url,prior==='uncertain'?response(c.f,c.op).checkout_url:null);
  }
});

for(const dated of [true,false])test(`B1 rework: undated GET only fills a missing URL (prior date: ${dated})`,async()=>{
  const c=await b1Fixture(),date=dated?new Date().toISOString():undefined,original=response(c.f,c.op).checkout_url;
  await q(`UPDATE pet_booking_operations SET checkout_state='uncertain',checkout_url=NULL WHERE id=? AND local_id=?`,[c.op.id,c.f.localId]);
  let reply:Record<string,unknown>={last_updated_date:date,checkout_url:undefined};
  const worker=b1Worker(c,async()=>reply);
  const run=async()=>{await b1Due(c);assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');return state(c.f,c.op);};
  const before=await run();assert.equal(before.provider_updated_at!==null,dated);assert.equal(before.checkout_url,null);
  reply={checkout_url:original,status_detail:undefined,total_paid_amount:'0.00',transactions:emptyEvidence};
  const after=await run();assert.equal(after.checkout_url,original);assert.equal(after.checkout_state,'ready');
  for(const key of ['financial_evidence','provider_updated_at','provider_status','provider_status_detail','verified_at',
    'payment_state','accredited_amount','refunded_amount','requires_review','estado','expires_at','order_id','reconcile_generation']){
    assert.deepEqual(after[key],before[key],key);
  }
  assert.equal(after.claim_id,null);assert.ok(after.next_reconcile_at);
  reply={checkout_url:`${original}-other`};assert.equal((await run()).checkout_url,original);
});

for(const reason of ['REMOTE_UNCERTAIN','CREDENTIAL_UNAVAILABLE','UNKNOWN_PROVIDER_STATE'] as const)
for(const missingUrl of [true,false]){
  test(`B1 rework: undated compatible GET resolves ${reason} without financial mutation (URL ${missingUrl?'missing':'present'})`,async()=>{
    const c=await b1Fixture(),at=new Date(Date.now()-60000).toISOString(),original=response(c.f,c.op).checkout_url;
    const verified=JSON.stringify({initialNavigation:'awaiting_payer',order:{id:`ORD_${c.op.id}`,status:'created',status_detail:null,
      total_amount:'1.00',total_paid_amount:null,currency:'ARS',updated_at:at,processing_mode:'manual',capture_mode:'automatic'},
      evidencePresence:{payments:false,refunds:false,chargebacks:false},payments:[],refunds:[],chargebacks:[]});
    await q(`UPDATE pet_booking_operations SET provider_status='created',provider_status_detail=NULL,provider_updated_at=?,
      verified_at=UTC_TIMESTAMP(3),requires_review=1,review_reason=?,review_opened_at=UTC_TIMESTAMP(3),
      last_error_code='PET_ORDER_INVALID_RESPONSE',checkout_state=?,checkout_url=?,financial_evidence=CAST(? AS JSON),
      next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,
      [at.slice(0,23).replace('T',' '),reason,missingUrl?'uncertain':'ready',missingUrl?null:original,verified,c.op.id,c.f.localId]);
    const before=await state(c.f,c.op);
    const worker=b1Worker(c,async()=>({checkout_url:original,status_detail:undefined}));
    assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
    const row=await state(c.f,c.op);
    for(const key of ['financial_evidence','provider_status','provider_status_detail','provider_updated_at','verified_at',
      'payment_state','accredited_amount','refunded_amount','order_id','estado','expires_at'])assert.deepEqual(row[key],before[key],key);
    assert.equal(row.requires_review,0);assert.equal(row.review_reason,null);assert.equal(row.review_opened_at,null);
    assert.ok(row.review_resolved_at);assert.equal(row.review_acknowledged_at,null);assert.equal(row.review_actor_user_id,null);
    assert.equal(row.last_error_code,null);assert.equal(row.checkout_url,original);assert.equal(row.checkout_state,'ready');
    assert.equal(row.claim_id,null);assert.ok(row.next_reconcile_at);
  });
}

for(const reason of ['PAYMENT_LATE','FINANCIAL_MISMATCH','DISPUTED','PARTIAL_REFUND'] as const){
  test(`B1 rework: undated compatible GET cannot resolve ${reason}`,async()=>{
    const c=await b1Fixture(),at=new Date(Date.now()-60000).toISOString();
    await q(`UPDATE pet_booking_operations SET provider_status='created',provider_updated_at=?,verified_at=UTC_TIMESTAMP(3),
      requires_review=1,review_reason=?,review_opened_at=UTC_TIMESTAMP(3),checkout_state='uncertain',checkout_url=NULL,
      next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,
      [at.slice(0,23).replace('T',' '),reason,c.op.id,c.f.localId]);
    const before=await state(c.f,c.op);
    const worker=b1Worker(c,async()=>({checkout_url:response(c.f,c.op).checkout_url,status_detail:undefined}));
    assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
    const row=await state(c.f,c.op);
    assert.equal(row.requires_review,1);assert.equal(row.review_reason,reason);assert.equal(row.checkout_url,null);
    assert.equal(row.checkout_state,'uncertain');assert.deepEqual(row.provider_updated_at,before.provider_updated_at);
    assert.deepEqual(row.financial_evidence,before.financial_evidence);assert.ok(row.next_reconcile_at);
  });
}

test('B1 rework: undated compatible GET cannot resolve UNKNOWN_PROVIDER_STATE across an identity conflict',async()=>{
  const c=await b1Fixture(),at=new Date(Date.now()-60000).toISOString();
  await q(`UPDATE pet_booking_operations SET provider_status='created',provider_updated_at=?,verified_at=UTC_TIMESTAMP(3),
    requires_review=1,review_reason='UNKNOWN_PROVIDER_STATE',review_opened_at=UTC_TIMESTAMP(3),checkout_state='uncertain',
    checkout_url=NULL,next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,
    [at.slice(0,23).replace('T',' '),c.op.id,c.f.localId]);
  const before=await state(c.f,c.op);
  const worker=b1Worker(c,async()=>({id:`ORD_${randomUUID()}`,checkout_url:response(c.f,c.op).checkout_url,status_detail:undefined}));
  assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
  const row=await state(c.f,c.op);
  assert.equal(row.requires_review,1);assert.equal(row.review_reason,'FINANCIAL_MISMATCH');
  assert.equal(row.last_error_code,'PET_ORDER_IDENTITY_MISMATCH');assert.equal(row.checkout_url,null);
  assert.notEqual(row.checkout_state,'ready');assert.equal(row.order_id,before.order_id);
  assert.deepEqual(row.provider_updated_at,before.provider_updated_at);assert.deepEqual(row.financial_evidence,before.financial_evidence);
});

test('B1 rework: undated GET cannot resolve UNKNOWN_PROVIDER_STATE across contradictory financial activity',async()=>{
  const c=await b1Fixture(),at=new Date(Date.now()-60000).toISOString();
  await q(`UPDATE pet_booking_operations SET provider_status='created',provider_updated_at=?,verified_at=UTC_TIMESTAMP(3),
    requires_review=1,review_reason='UNKNOWN_PROVIDER_STATE',review_opened_at=UTC_TIMESTAMP(3),checkout_state='uncertain',
    checkout_url=NULL,next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,
    [at.slice(0,23).replace('T',' '),c.op.id,c.f.localId]);
  const before=await state(c.f,c.op);
  const worker=b1Worker(c,async()=>({total_paid_amount:'0.25',checkout_url:response(c.f,c.op).checkout_url,status_detail:undefined}));
  assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
  const row=await state(c.f,c.op);
  assert.equal(row.requires_review,1);assert.equal(row.review_reason,'UNKNOWN_PROVIDER_STATE');
  assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);assert.notEqual(row.checkout_state,'ready');
  assert.deepEqual(row.provider_updated_at,before.provider_updated_at);
  assert.notDeepEqual(row.financial_evidence,before.financial_evidence);
  assert.ok(financialEvidenceObject(row.financial_evidence)?.lastObservation);
});

for(const fence of ['older','generation','lost_claim','different_order','blocked','expired'] as const){
  test(`B1 rework: URL recovery cannot bypass ${fence}`,async()=>{
    const c=await b1Fixture(fence==='expired'?-1:900),now=Date.now(),otherClaim=randomUUID();
    await q(`UPDATE pet_booking_operations SET checkout_state='uncertain',checkout_url=NULL,
      provider_status='created',provider_updated_at=?,financial_evidence=JSON_OBJECT('initialNavigation',?) WHERE id=? AND local_id=?`,
    [new Date(now).toISOString().slice(0,23).replace('T',' '),fence==='blocked'?'blocked':'awaiting_payer',c.op.id,c.f.localId]);
    const before=await state(c.f,c.op);
    if(fence==='different_order')await q(`UPDATE pet_booking_operations SET checkout_state='ready',checkout_url=?
      WHERE id=? AND local_id=?`,[response(c.f,c.op).checkout_url,c.op.id,c.f.localId]);
    let first=true;
    const worker=b1Worker(c,async()=>{
      if(!first)return {checkout_url:undefined,last_updated_date:new Date(now+1000).toISOString()};
      first=false;
      if(fence==='generation')await q('UPDATE pet_booking_operations SET reconcile_generation=reconcile_generation+1 WHERE id=? AND local_id=?',[c.op.id,c.f.localId]);
      if(fence==='lost_claim')await q(`UPDATE pet_booking_operations SET claim_id=? WHERE id=? AND local_id=?`,[otherClaim,c.op.id,c.f.localId]);
      return {status_detail:undefined,
        ...(fence==='older'?{last_updated_date:new Date(now-1000).toISOString()}:{}),
        ...(fence==='different_order'?{id:`ORD_${randomUUID()}`}:{})};
    });
    assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
    const row=await state(c.f,c.op);
    if(fence==='different_order'){
      assert.equal(row.checkout_url,response(c.f,c.op).checkout_url);assert.equal(row.checkout_state,'ready');
      assert.deepEqual(row.financial_evidence,before.financial_evidence);assert.equal(row.review_reason,'FINANCIAL_MISMATCH');
      assert.equal(row.last_error_code,'PET_ORDER_IDENTITY_MISMATCH');
    }else{assert.equal(row.checkout_url,null);assert.notEqual(row.checkout_state,'ready');}
    assert.equal(row.order_id,before.order_id);assert.equal(row.payment_state,'none');assert.equal(row.accredited_amount,'0.00');
    assert.deepEqual(row.provider_updated_at,before.provider_updated_at);
    if(fence==='lost_claim')assert.equal(row.claim_id,otherClaim);
    if(fence==='blocked')assert.equal(navigation(row),'blocked');
    if(fence==='different_order'){
      await b1Due(c);assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
      const reread=await state(c.f,c.op);assert.equal(reread.checkout_url,row.checkout_url);
      assert.equal(navigation(reread),'awaiting_payer');assert.equal(reread.review_reason,'FINANCIAL_MISMATCH');
    }
  });
}

for(const activity of ['processing','positive_incomplete','pending_transaction','contradictory_detail'] as const){
  test(`B1 persistence: ${activity} permanently blocks navigation across later created and cleared technical review`,async()=>{
    const c=await b1Fixture();let reply:Record<string,unknown>={};
    const worker=b1Worker(c,async()=>reply);await worker.runCycle();assert.equal(navigation(await state(c.f,c.op)),'awaiting_payer');
    reply=activity==='processing'?{status:'processing',status_detail:'in_process',total_paid_amount:'0.00',transactions:emptyEvidence}
      :activity==='positive_incomplete'?{total_paid_amount:'0.25',transactions:{payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'0.25'}]}}
      :activity==='pending_transaction'?{total_paid_amount:'0.00',transactions:{...emptyEvidence,payments:[{id:'p1',status:'pending'}]}}
       :{status_detail:'expired'};
    await b1Due(c);await worker.runCycle();let row=await state(c.f,c.op);
    assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);assert.notEqual(row.checkout_state,'ready');assert.ok(row.next_reconcile_at);
    for(const later of [{},{total_paid_amount:'0.00',transactions:emptyEvidence}]){
      reply=later;await b1Due(c);await worker.runCycle();row=await state(c.f,c.op);
      assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);assert.notEqual(row.checkout_state,'ready');
    }
    assert.equal(row.requires_review,activity==='positive_incomplete'?1:0);
  });
}

for(const reason of ['CREDENTIAL_UNAVAILABLE','PAYMENT_LATE','PARTIAL_REFUND','DISPUTED','FINANCIAL_MISMATCH'] as const){
  test(`B1 history: ${reason} alone is not an irreversible navigation block`,async()=>{
    const c=await b1Fixture();
    await q(`UPDATE pet_booking_operations SET requires_review=1,review_reason=?,review_opened_at=UTC_TIMESTAMP(3)
      WHERE id=? AND local_id=?`,[reason,c.op.id,c.f.localId]);
    const worker=b1Worker(c,async()=>({}));await worker.runCycle();
    const row=await state(c.f,c.op);assert.equal(navigation(row),'awaiting_payer');assert.ok(row.checkout_url);
    assert.equal(row.review_reason,reason==='CREDENTIAL_UNAVAILABLE'?null:reason);assert.equal(row.payment_state,'none');
  });
}

for(const failure of ['malformed_amount','foreign_id_before_parse','transport'] as const){
  test(`B1 parser isolation: GET ${failure} preserves navigation and recovers on a valid read`,async()=>{
    const c=await b1Fixture();let bad=false;
    const worker=b1Worker(c,async()=>{
      if(!bad)return {checkout_url:undefined,status_detail:undefined};
      if(failure==='transport')throw new Error('LOCAL_TRANSPORT_FAILURE');
      return failure==='malformed_amount'?{total_paid_amount:'PRIVATE_INVALID'}:{id:`ORD_${randomUUID()}`,integration_data:null};
    });
    await worker.runCycle();
    await q(`UPDATE pet_booking_operations SET create_admitted_at=TIMESTAMPADD(SECOND,-90,UTC_TIMESTAMP(3))
      WHERE id=? AND local_id=?`,[c.op.id,c.f.localId]);
    const before=await state(c.f,c.op);assert.equal(navigation(before),'awaiting_payer');assert.ok(before.checkout_url);
    bad=true;await b1Due(c);await worker.runCycle();let row=await state(c.f,c.op);
    for(const key of ['order_id','checkout_url','checkout_state','financial_evidence','verified_at','payment_state','accredited_amount','estado']){
      assert.deepEqual(row[key],before[key],key);
    }
    assert.equal(row.last_error_code,failure==='transport'?'PET_ORDER_UNAVAILABLE':'PET_ORDER_INVALID_RESPONSE');
    assert.equal(row.review_reason,failure==='transport'?'REMOTE_UNCERTAIN':'UNKNOWN_PROVIDER_STATE');
    assert.equal(row.requires_review,1);assert.equal(row.claim_id,null);assert.ok(row.next_reconcile_at);
    bad=false;
    for(let i=0;i<2;i++){
      await b1Due(c);await worker.runCycle();row=await state(c.f,c.op);
      assert.equal(navigation(row),'awaiting_payer');assert.equal(row.checkout_url,before.checkout_url);
      assert.equal(row.checkout_state,'ready');assert.equal(row.requires_review,0);assert.equal(row.review_reason,null);
      assert.equal(row.review_opened_at,null);
      assert.equal(row.payment_state,'none');assert.equal(row.estado,'pendiente_pago');assert.ok(row.next_reconcile_at);
    }
  });
}

for(const fence of ['generation','remote_time','lost_claim'] as const){
  test(`B1 fences: activity discarded by ${fence} still closes navigation without applying money or stealing claims`,async()=>{
    const c=await b1Fixture(),now=new Date().toISOString();let phase=0;const otherClaim=randomUUID();
    const worker=b1Worker(c,async()=>{
      if(phase===0)return {last_updated_date:now};
      if(phase===1){
        if(fence==='generation')await q('UPDATE pet_booking_operations SET reconcile_generation=reconcile_generation+1 WHERE id=? AND local_id=?',[c.op.id,c.f.localId]);
        if(fence==='lost_claim')await q(`UPDATE pet_booking_operations SET claim_id=?,claim_action='get',
          claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?`,[otherClaim,c.op.id,c.f.localId]);
        return {status:'processed',status_detail:'accredited',total_paid_amount:'1.00',transactions:{payments:[
          {id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]},
        last_updated_date:fence==='remote_time'?new Date(Date.parse(now)-1000).toISOString():now};
      }
      return {last_updated_date:now,total_paid_amount:'0.00',transactions:emptyEvidence};
    });
    await worker.runCycle();phase=1;await b1Due(c);await worker.runCycle();let row=await state(c.f,c.op);
    assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);assert.equal(row.payment_state,'none');
    assert.equal(row.accredited_amount,'0.00');assert.equal(row.estado,'pendiente_pago');assert.ok(row.next_reconcile_at);
    if(fence==='lost_claim'){
      assert.equal(row.claim_id,otherClaim);assert.equal(row.claim_action,'get');
      await q('UPDATE pet_booking_operations SET claim_id=NULL,claim_action=NULL,claim_expires_at=NULL WHERE id=? AND local_id=?',[c.op.id,c.f.localId]);
    }
    phase=2;await b1Due(c);await worker.runCycle();row=await state(c.f,c.op);
    assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);assert.equal(row.accredited_amount,'0.00');
  });
}

test('B1 recovery: a composition without pilot permission cannot erase the latch or acquire initial navigation',async()=>{
  const c=await b1Fixture(),scoped=b1Worker(c,async()=>({}));await scoped.runCycle();
  await q(`UPDATE pet_booking_operations SET checkout_state='uncertain',checkout_url=NULL WHERE id=? AND local_id=?`,[c.op.id,c.f.localId]);
  const legacy=b1Worker(c,async()=>({total_paid_amount:'0.00',transactions:emptyEvidence}),false);
  await b1Due(c);await legacy.runCycle();const row=await state(c.f,c.op);
  assert.notEqual(navigation(row),'blocked');assert.equal(row.checkout_url,null);assert.ok(row.next_reconcile_at);
  await b1Due(c);await scoped.runCycle();assert.equal((await state(c.f,c.op)).checkout_url,response(c.f,c.op).checkout_url);
  await q(`UPDATE pet_booking_operations SET checkout_state='rejected',checkout_url=NULL WHERE id=? AND local_id=?`,[c.op.id,c.f.localId]);
  await b1Due(c);await legacy.runCycle();assert.equal(navigation(await state(c.f,c.op)),'blocked');
});

test('B1 money: one exact accredited payment confirms without optional arrays or aggregate',async()=>{
  const c=await b1Fixture();let paid=false;
  const worker=b1Worker(c,async()=>!paid?{}:{status:'processed',status_detail:'accredited',transactions:{
    payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}]}});
  await worker.runCycle();paid=true;await b1Due(c);await worker.runCycle();const row=await state(c.f,c.op);
  assert.equal(row.estado,'activo');assert.equal(row.payment_state,'paid');assert.equal(row.accredited_amount,'1.00');
  assert.equal(row.requires_review,0);assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);
});

for(const adverse of [
  {status:'processing',status_detail:'in_process',total_paid_amount:'1.00'},
  {total_paid_amount:'1.00',transactions:{payments:[]}},
  {transactions:{refunds:[{id:'r1',transaction_id:'p1',status:'approved',amount:'1.00'}]}},
  {transactions:{payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',refunded_amount:'1.00'}]}},
  {transactions:{chargebacks:[{id:'cb1',status:'opened'}]}},
]){
  test(`B1 money: ${Object.keys(adverse.transactions??{total:1})[0]} in a complex read blocks later clean credit and zero`,async()=>{
    const c=await b1Fixture();let reply:Record<string,unknown>={status:'processed',status_detail:'accredited',...adverse};
    const worker=b1Worker(c,async()=>reply);
    await worker.runCycle();
    const first=await state(c.f,c.op),anchor=financialEvidenceObject(first.financial_evidence)?.reviewObservation;
    assert.ok(anchor);assert.equal(first.requires_review,1);
    reply={status:'processed',status_detail:'accredited',transactions:{payments:[{
      id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',
    }]}};
    await b1Due(c);await worker.runCycle();const paid=await state(c.f,c.op);
    assert.equal(paid.estado,'pendiente_pago');assert.equal(paid.accredited_amount,'0.00');assert.equal(paid.requires_review,1);
    assert.equal(paid.checkout_url,null);assert.ok(paid.next_reconcile_at);
    reply={status:'canceled',status_detail:'expired',total_paid_amount:'0.00',transactions:emptyEvidence};
    await b1Due(c);await worker.runCycle();const zero=await state(c.f,c.op);
    assert.notEqual(zero.payment_state,'closed_unpaid');assert.equal(zero.requires_review,1);assert.ok(zero.next_reconcile_at);
    assert.deepEqual(financialEvidenceObject(zero.financial_evidence)?.reviewObservation,anchor);
  });
}

for(const adverse of ['refunds','chargebacks'] as const){
  test(`stage 3 fences: undated ${adverse} survive an already blocked Checkout`,async()=>{
    const c=await b1Fixture(),now=new Date().toISOString();
    let reply:Record<string,unknown>={status:'processing',status_detail:'in_process',last_updated_date:now};
    const worker=b1Worker(c,async()=>reply);
    const read=async()=>{await b1Due(c);await worker.runCycle();return state(c.f,c.op);};
    assert.equal(navigation(await read()),'blocked');
    const signal=adverse==='refunds'?{id:'r1',transaction_id:'p1',status:'approved',amount:'1.00'}:{id:'cb1',status:'opened'};
    reply={status:'processed',status_detail:'accredited',last_updated_date:undefined,transactions:{[adverse]:[signal]}};
    const fenced=await read(),anchor=financialEvidenceObject(financialEvidenceObject(fenced.financial_evidence)?.reviewObservation);
    assert.deepEqual(anchor?.[adverse],[signal]);assert.equal(fenced.accredited_amount,'0.00');
    assert.equal(fenced.refunded_amount,'0.00');assert.equal(fenced.provider_status,'processing');
    reply={status:'processed',status_detail:'accredited',last_updated_date:new Date(Date.parse(now)+1000).toISOString(),transactions:{payments:[{
      id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',
    }]}};
    const later=await read();
    assert.equal(later.estado,'pendiente_pago');assert.equal(later.accredited_amount,'0.00');assert.equal(later.requires_review,1);
    assert.equal(later.checkout_url,null);assert.ok(later.next_reconcile_at);
    assert.deepEqual(financialEvidenceObject(financialEvidenceObject(later.financial_evidence)?.reviewObservation)?.[adverse],[signal]);
  });
}

test('stage 3 history: a terminal unpaid attempt cannot later confirm under the same payment ID',async()=>{
  const c=await b1Fixture(),now=new Date().toISOString();
  let reply:Record<string,unknown>={status:'processing',status_detail:'in_process',last_updated_date:now,transactions:{payments:[{
    id:'p1',status:'processing',status_detail:'in_process',
  }]}};
  const worker=b1Worker(c,async()=>reply);
  const read=async()=>{await b1Due(c);await worker.runCycle();return state(c.f,c.op);};
  assert.equal((await read()).payment_state,'processing');
  const canceled={id:'p1',status:'canceled',status_detail:'canceled'};
  reply={status:'canceled',status_detail:'expired',last_updated_date:now,total_paid_amount:'0.00',transactions:{payments:[canceled]}};
  assert.notEqual((await read()).payment_state,'closed_unpaid');
  reply={last_updated_date:now};await read();
  reply={status:'processed',status_detail:'accredited',last_updated_date:now,transactions:{payments:[{
    id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',
  }]}};
  const later=await read(),evidence=financialEvidenceObject(later.financial_evidence);
  assert.equal(later.estado,'pendiente_pago');assert.equal(later.accredited_amount,'0.00');assert.equal(later.requires_review,1);
  assert.equal(later.checkout_url,null);assert.ok(later.next_reconcile_at);assert.ok(evidence?.reviewObservation);
  assert.deepEqual(financialEvidenceObject(evidence?.reviewObservation)?.payments,[canceled]);
});

test('stage 3 correction: undated cancellation of the same attempt survives blocked Checkout',async()=>{
  const c=await b1Fixture(),now=Date.now(),dated=new Date(now).toISOString();
  let reply:Record<string,unknown>={status:'processing',status_detail:'in_process',last_updated_date:dated,
    transactions:{payments:[{id:'p1',status:'processing',status_detail:'in_process'}]}};
  const worker=b1Worker(c,async()=>reply);
  const read=async()=>{await b1Due(c);await worker.runCycle();return state(c.f,c.op);};
  const before=await read();assert.equal(navigation(before),'blocked');
  const canceled={id:'p1',status:'canceled',status_detail:'canceled'};
  reply={status:'canceled',status_detail:'expired',last_updated_date:undefined,total_paid_amount:'0.00',transactions:{payments:[canceled]}};
  const fenced=await read(),anchor=financialEvidenceObject(financialEvidenceObject(fenced.financial_evidence)?.reviewObservation);
  assert.deepEqual(anchor?.payments,[canceled]);assert.equal(fenced.provider_status,'processing');
  assert.deepEqual(fenced.provider_updated_at,before.provider_updated_at);
  reply={status:'processed',status_detail:'accredited',last_updated_date:new Date(now+1000).toISOString(),transactions:{payments:[{
    id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',
  }]}};
  const later=await read();
  assert.equal(later.estado,'pendiente_pago');assert.equal(later.payment_state,'processing');assert.equal(later.accredited_amount,'0.00');
  assert.equal(later.paid_at,null);assert.equal(later.requires_review,1);assert.equal(later.checkout_url,null);assert.ok(later.next_reconcile_at);
  assert.deepEqual(financialEvidenceObject(later.financial_evidence)?.reviewObservation,anchor);
});

for(const samePayment of [true,false]){
  test(`stage 3 correction: a generation-fenced credit ${samePayment?'allows exact corroboration':'conflicts with another payment even after a sparse read'}`,async()=>{
    const c=await b1Fixture(),now=Date.now();let fence=false;
    const credit=(id:string,offset:number)=>({status:'processed',status_detail:'accredited',total_paid_amount:'1.00',
      last_updated_date:new Date(now+offset).toISOString(),transactions:{payments:[{
        id,status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',
      }]}});
    let reply:Record<string,unknown>={last_updated_date:new Date(now).toISOString()};
    const worker=b1Worker(c,async()=>{
      if(fence)await q('UPDATE pet_booking_operations SET reconcile_generation=reconcile_generation+1 WHERE id=? AND local_id=?',[c.op.id,c.f.localId]);
      return reply;
    });
    const read=async()=>{await b1Due(c);await worker.runCycle();return state(c.f,c.op);};
    const before=await read();fence=true;reply=credit('p1',1000);
    const fenced=await read(),retained=financialEvidenceObject(fenced.financial_evidence);
    assert.deepEqual(financialEvidenceObject(retained?.lastObservation)?.payments,credit('p1',1000).transactions.payments);
    assert.equal(retained?.reviewObservation,undefined);assert.equal(navigation(fenced),'blocked');
    assert.equal(fenced.estado,'pendiente_pago');assert.equal(fenced.payment_state,'none');assert.equal(fenced.accredited_amount,'0.00');
    assert.equal(fenced.paid_at,null);assert.equal(fenced.provider_status,before.provider_status);
    assert.deepEqual(fenced.provider_updated_at,before.provider_updated_at);assert.equal(fenced.claim_id,null);assert.ok(fenced.next_reconcile_at);
    fence=false;
    if(samePayment){
      const confirmed=await read();
      assert.equal(confirmed.estado,'activo');assert.equal(confirmed.payment_state,'paid');assert.equal(confirmed.accredited_amount,'1.00');
      assert.equal(confirmed.requires_review,0);assert.equal(confirmed.next_reconcile_at,null);
      assert.equal(navigation(confirmed),'blocked');assert.equal(confirmed.checkout_url,null);
    }else{
      reply={last_updated_date:new Date(now+2000).toISOString()};
      const sparse=await read();assert.equal(financialEvidenceObject(sparse.financial_evidence)?.reviewObservation,undefined);
      reply=credit('p2',3000);
      const conflicting=await read(),anchor=financialEvidenceObject(financialEvidenceObject(conflicting.financial_evidence)?.reviewObservation);
      assert.deepEqual(anchor?.payments,credit('p2',3000).transactions.payments);
      reply=credit('p1',4000);
      const later=await read();
      assert.equal(later.estado,'pendiente_pago');assert.equal(later.payment_state,'none');assert.equal(later.accredited_amount,'0.00');
      assert.equal(later.paid_at,null);assert.equal(later.requires_review,1);assert.equal(later.checkout_url,null);assert.ok(later.next_reconcile_at);
      assert.deepEqual(financialEvidenceObject(later.financial_evidence)?.reviewObservation,anchor);
    }
  });
}

test('stage 3 correction: a terminal undated Order with a live attempt survives blocked Checkout',async()=>{
  const c=await b1Fixture(),now=Date.now(),dated=new Date(now).toISOString();
  let reply:Record<string,unknown>={status:'processing',status_detail:'in_process',last_updated_date:dated,
    transactions:{payments:[{id:'p1',status:'processing',status_detail:'in_process'}]}};
  const worker=b1Worker(c,async()=>reply);
  const read=async()=>{await b1Due(c);await worker.runCycle();return state(c.f,c.op);};
  const before=await read();assert.equal(navigation(before),'blocked');assert.equal(before.payment_state,'processing');
  const live={id:'p1',status:'processing',status_detail:'in_process'};
  reply={status:'canceled',status_detail:'expired',last_updated_date:undefined,total_paid_amount:'0.00',
    transactions:{payments:[live]}};
  const fenced=await read(),anchor=financialEvidenceObject(financialEvidenceObject(fenced.financial_evidence)?.reviewObservation);
  assert.equal(financialEvidenceObject(anchor?.order)?.status,'canceled');assert.deepEqual(anchor?.payments,[live]);
  assert.equal(fenced.provider_status,'processing');assert.equal(fenced.payment_state,'processing');
  assert.deepEqual(fenced.provider_updated_at,before.provider_updated_at);
  reply={status:'processed',status_detail:'accredited',last_updated_date:new Date(now+1000).toISOString(),transactions:{payments:[{
    id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',
  }]}};
  const later=await read();
  assert.equal(later.estado,'pendiente_pago');assert.equal(later.payment_state,'processing');assert.equal(later.accredited_amount,'0.00');
  assert.equal(later.paid_at,null);assert.equal(later.requires_review,1);assert.equal(later.checkout_url,null);assert.ok(later.next_reconcile_at);
  assert.deepEqual(financialEvidenceObject(later.financial_evidence)?.reviewObservation,anchor);
});

test('stage 3 correction: an older benign read cannot conflict with or erase a retained credit',async()=>{
  const c=await b1Fixture(),now=Date.now();
  let fence=false,reply:Record<string,unknown>={last_updated_date:new Date(now).toISOString()};
  const worker=b1Worker(c,async()=>{
    if(fence)await q('UPDATE pet_booking_operations SET reconcile_generation=reconcile_generation+1 WHERE id=? AND local_id=?',[c.op.id,c.f.localId]);
    return reply;
  });
  const read=async()=>{await b1Due(c);await worker.runCycle();return state(c.f,c.op);};
  const initial=await read();assert.equal(navigation(initial),'awaiting_payer');assert.equal(initial.payment_state,'none');
  const credit={status:'processed',status_detail:'accredited',total_paid_amount:'1.00',
    last_updated_date:new Date(now+2000).toISOString(),transactions:{payments:[{
      id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',
    }]}};
  fence=true;reply=credit;
  const fenced=await read(),retained=financialEvidenceObject(fenced.financial_evidence);
  assert.deepEqual(financialEvidenceObject(retained?.lastObservation)?.payments,credit.transactions.payments);
  assert.equal(retained?.reviewObservation,undefined);assert.equal(navigation(fenced),'blocked');
  fence=false;
  reply={status:'processing',status_detail:'in_process',total_paid_amount:'0.00',
    last_updated_date:new Date(now+1000).toISOString(),transactions:{...emptyEvidence,payments:[{
      id:'p1',status:'processing',status_detail:'in_process',
    }]}};
  const older=await read(),saved=financialEvidenceObject(older.financial_evidence);
  assert.equal(saved?.reviewObservation,undefined);
  assert.deepEqual(financialEvidenceObject(saved?.lastObservation)?.payments,credit.transactions.payments);
  assert.deepEqual(financialEvidenceObject(saved?.unappliedCredit)?.payments,credit.transactions.payments);
  assert.equal(older.estado,'pendiente_pago');assert.equal(older.accredited_amount,'0.00');assert.equal(older.paid_at,null);
  assert.equal(older.requires_review,1);assert.equal(older.checkout_url,null);assert.ok(older.next_reconcile_at);
  reply=credit;
  const confirmed=await read();
  assert.equal(confirmed.estado,'activo');assert.equal(confirmed.payment_state,'paid');assert.equal(confirmed.accredited_amount,'1.00');
  assert.equal(confirmed.requires_review,0);assert.equal(confirmed.next_reconcile_at,null);
  assert.equal(navigation(confirmed),'blocked');assert.equal(confirmed.checkout_url,null);
});

test('stage 3 correction: an older terminal attempt is never benign before a retained credit',async()=>{
  const c=await b1Fixture(),now=Date.now();
  let fence=false,reply:Record<string,unknown>={last_updated_date:new Date(now).toISOString()};
  const worker=b1Worker(c,async()=>{
    if(fence)await q('UPDATE pet_booking_operations SET reconcile_generation=reconcile_generation+1 WHERE id=? AND local_id=?',[c.op.id,c.f.localId]);
    return reply;
  });
  const read=async()=>{await b1Due(c);await worker.runCycle();return state(c.f,c.op);};
  await read();
  const credit={status:'processed',status_detail:'accredited',total_paid_amount:'1.00',
    last_updated_date:new Date(now+2000).toISOString(),transactions:{payments:[{
      id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',
    }]}};
  fence=true;reply=credit;
  const fenced=await read(),retained=financialEvidenceObject(fenced.financial_evidence);
  assert.deepEqual(financialEvidenceObject(retained?.lastObservation)?.payments,credit.transactions.payments);
  assert.equal(retained?.reviewObservation,undefined);assert.equal(navigation(fenced),'blocked');
  fence=false;
  const canceled={id:'p1',status:'canceled',status_detail:'canceled'};
  reply={status:'processing',status_detail:'in_process',total_paid_amount:'0.00',
    last_updated_date:new Date(now+1000).toISOString(),transactions:{...emptyEvidence,payments:[canceled]}};
  const older=await read(),saved=financialEvidenceObject(older.financial_evidence);
  assert.deepEqual(financialEvidenceObject(saved?.reviewObservation)?.payments,[canceled]);
  assert.equal(older.estado,'pendiente_pago');assert.equal(older.accredited_amount,'0.00');assert.equal(older.paid_at,null);
  assert.equal(older.requires_review,1);assert.equal(older.checkout_url,null);assert.ok(older.next_reconcile_at);
  reply=credit;
  const confirmed=await read();
  assert.equal(confirmed.estado,'pendiente_pago');assert.equal(confirmed.accredited_amount,'0.00');assert.equal(confirmed.paid_at,null);
  assert.equal(confirmed.requires_review,1);assert.equal(confirmed.checkout_url,null);assert.ok(confirmed.next_reconcile_at);
});

async function b1ReviewSequence(){
  const c=await b1Fixture(),now=Date.now();
  const at=(step:number)=>new Date(now+step*1000).toISOString();
  let reply:Record<string,unknown>={},calls=0,loseGeneration=false;
  const worker=b1Worker(c,async()=>{
    calls++;
    if(loseGeneration)await q('UPDATE pet_booking_operations SET reconcile_generation=reconcile_generation+1 WHERE id=? AND local_id=?',[c.op.id,c.f.localId]);
    return reply;
  });
  const read=async(observation:Record<string,unknown>,{fenced=false}={})=>{
    reply=observation;loseGeneration=fenced;const before=calls;await b1Due(c);
    assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
    assert.equal(calls,before+1);
    return state(c.f,c.op);
  };
  return {at,read};
}
const liveAttempt={id:'p1',status:'processing',status_detail:'in_process'};
const stage3ExactCredit=(id:string,last_updated_date:string)=>({status:'processed',status_detail:'accredited',last_updated_date,
  total_paid_amount:'1.00',transactions:{...emptyEvidence,payments:[{
    id,status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',currency:'ARS',
  }]}});
const reviewAnchor=(row:RowDataPacket)=>financialEvidenceObject(financialEvidenceObject(row.financial_evidence)?.reviewObservation);
const disputeAnchor=(row:RowDataPacket)=>financialEvidenceObject(financialEvidenceObject(row.financial_evidence)?.disputeObservation);

const temporalCredit:OrderSnapshot={
  id:'ORD_temporal',sellerId:'1',applicationId:'2',externalReference:'temporal',amount:'1.00',currency:'ARS',
  status:'processed',statusDetail:'accredited',checkoutUrl:null,updatedAt:'2026-01-01T00:00:02Z',totalPaidAmount:'1.00',
  evidencePresence:{payments:true,refunds:true,chargebacks:true},transactions:{...emptyEvidence,payments:[{
    id:'p1',transaction_id:'tx1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',currency:'ARS',
  }]},
};
const predecessorPayment:Record<string,string>={...liveAttempt,transaction_id:'tx1',amount:'1.00',paid_amount:'0.00',refunded_amount:'0.00'};
function temporalPredecessor(payment=predecessorPayment,overrides:Partial<OrderSnapshot>={}):OrderSnapshot{
  return {...temporalCredit,status:'processing',statusDetail:'in_process',updatedAt:'2026-01-01T00:00:01Z',totalPaidAmount:'0.00',
    transactions:{...emptyEvidence,payments:[payment]},...overrides};
}

for(const state of ['retained','applied'] as const){
  const applied=state==='applied';
  function evidenceWithCredit(){
    const row={amount:'1.00',payment_state:'processing',accredited_amount:'0.00',refunded_amount:'0.00',financial_evidence:null};
    return {...row,payment_state:applied?'paid':'processing',accredited_amount:applied?'1.00':'0.00',
      financial_evidence:retainEvidence(inspectEvidence(row,temporalCredit),applied?'credit':undefined)};
  }
  test(`temporal predecessor: every compatible subset keeps ${state} credit`,()=>{
    const row=evidenceWithCredit(),before=financialEvidenceObject(row.financial_evidence);
    const paymentFields=['status','status_detail','amount','paid_amount','refunded_amount'];
    for(let mask=0;mask<1<<(paymentFields.length+2);mask++){
      const payment={...predecessorPayment};
      for(const [index,field] of paymentFields.entries())if(mask&(1<<index))delete payment[field];
      const older=temporalPredecessor(payment,{statusDetail:mask&32?null:'in_process',totalPaidAmount:mask&64?null:'0.00'});
      const inspected=inspectEvidence(row,older),message=`omission mask ${mask}`;
      assert.equal(inspected.priorLive,true,message);
      assert.equal(inspected.complex,false,message);
      assert.equal(inspected.observed.credit,false,message);
      const persisted=retainEvidence(inspected),after=financialEvidenceObject(persisted);
      assert.equal(after?.reviewObservation,undefined,message);
      assert.deepEqual(after?.unappliedCredit,before?.unappliedCredit,message);
      assert.deepEqual(after?.payments,before?.payments,message);
      assert.equal(requiresReadOnlyReconciliation(persisted,row.amount,temporalCredit.id),true,message);
      const corroborated=inspectEvidence({...row,financial_evidence:persisted},temporalCredit);
      assert.equal(corroborated.complex,false,message);
      assert.equal(corroborated.observed.credit,true,message);
    }
  });

  test(`temporal predecessor: explicit conflicts still anchor review for ${state} credit`,()=>{
    const row=evidenceWithCredit(),payment={id:'p1',paid_amount:'0.00'};
    const cases:Record<string,OrderSnapshot>={
      'undated':temporalPredecessor(payment,{updatedAt:null}),
      'same date':temporalPredecessor(payment,{updatedAt:temporalCredit.updatedAt}),
      'unknown attempt identity':temporalPredecessor({paid_amount:'0.00'}),
      'different attempt':temporalPredecessor({...payment,id:'p2'}),
      'different reference':temporalPredecessor({...payment,transaction_id:'other'}),
      'terminal attempt':temporalPredecessor({...payment,status:'canceled'}),
      'terminal detail without status':temporalPredecessor({...payment,status_detail:'canceled'}),
      'terminal Order':temporalPredecessor(payment,{status:'canceled',statusDetail:'expired'}),
      'incompatible attempt status':temporalPredecessor({...payment,status:'processed'}),
      'incompatible detail despite live status':temporalPredecessor({...payment,status:'processing',status_detail:'expired'}),
      'incompatible Order detail':temporalPredecessor(payment,{statusDetail:'expired'}),
      'incompatible nominal amount':temporalPredecessor({...payment,amount:'0.25'}),
      'malformed amount':temporalPredecessor({...payment,paid_amount:'not-money'}),
      'partial money':temporalPredecessor({...payment,paid_amount:'0.25'}),
      'unattributed exact aggregate':temporalPredecessor(payment,{totalPaidAmount:'1.00'}),
      'refund':temporalPredecessor({...payment,refunded_amount:'0.25'}),
      'dispute':temporalPredecessor(payment,{transactions:{...emptyEvidence,payments:[payment],chargebacks:[{id:'cb1'}]}}),
    };
    for(const [name,reading] of Object.entries(cases)){
      const inspected=inspectEvidence(row,reading),persisted=retainEvidence(inspected);
      assert.equal(inspected.complex,true,name);
      assert.ok(financialEvidenceObject(persisted)?.reviewObservation,name);
      assert.equal(inspected.disputed,name==='dispute',name);
      const corroborated=inspectEvidence({...row,financial_evidence:persisted},temporalCredit);
      assert.equal(corroborated.complex,true,name);
      assert.equal(corroborated.accredited,applied?100n:0n,name);
    }
  });

  test(`temporal predecessor: GET without payment status allows later corroboration of ${state} credit`,async()=>{
    const {at,read}=await b1ReviewSequence();
    const processing={status:'processing',status_detail:'in_process',last_updated_date:at(1)};
    await read({...processing,total_paid_amount:'0.00',transactions:{payments:[liveAttempt]}});
    const before=await read(stage3ExactCredit('p1',at(2)),{fenced:!applied});
    assert.equal(before.accredited_amount,applied?'1.00':'0.00');
    const older=await read({...processing,transactions:{payments:[{id:'p1'}]}});
    assert.equal(reviewAnchor(older),null);
    assert.equal(older.accredited_amount,before.accredited_amount);
    assert.deepEqual(older.paid_at,before.paid_at);
    assert.equal(requiresReadOnlyReconciliation(older.financial_evidence,older.amount,older.order_id),true);
    if(applied){
      assert.deepEqual(older.provider_updated_at,before.provider_updated_at);
      assert.deepEqual(older.verified_at,before.verified_at);
    }else{
      assert.deepEqual(financialEvidenceObject(older.financial_evidence)?.unappliedCredit,
        financialEvidenceObject(before.financial_evidence)?.unappliedCredit);
    }
    const later=await read(stage3ExactCredit('p1',at(3)));
    assert.equal(later.estado,'activo');assert.equal(later.accredited_amount,'1.00');
    assert.equal(later.requires_review,0);assert.equal(reviewAnchor(later),null);
  });
}

const creditOmissions={
  nominal:['payment.amount'],paid:['payment.paid_amount'],payments:['payments'],
  orderDetail:['status_detail'],paymentDetail:['payment.status_detail'],paymentId:['payment.id'],
  aggregate:['total_paid_amount'],refunds:['refunds'],chargebacks:['chargebacks'],
  amountsAndDetail:['payment.amount','payment.paid_amount','payment.status_detail'],
  bothDetailsAndAmounts:['status_detail','payment.status_detail','payment.amount','payment.paid_amount'],
  paymentsAndOptional:['payments','total_paid_amount','refunds','chargebacks'],
  allOptional:['total_paid_amount','refunds','chargebacks'],
} as const;
function withoutCreditFields(exact:ReturnType<typeof stage3ExactCredit>,omitted:readonly string[]){
  const {transactions,...order}=exact;
  const keep=(object:Record<string,unknown>,prefix='')=>Object.fromEntries(Object.entries(object)
    .filter(([key])=>!omitted.includes(prefix+key)));
  // response() starts from a created Order; suppress its default detail when testing an omission.
  return {status_detail:undefined,...keep(order),transactions:keep({...transactions,payments:[keep(transactions.payments[0],'payment.')]})};
}

for(const prior of ['initial','retained','applied'] as const){
  test(`stage 3 omissions matrix: compatible subsets with credit ${prior}`,async t=>{
    for(const [variant,omitted] of Object.entries(creditOmissions))await t.test(variant,async()=>{
      const {at,read}=await b1ReviewSequence(),canApply=omitted.every(key=>['total_paid_amount','refunds','chargebacks'].includes(key));
      const before=prior==='initial'?null:await read(stage3ExactCredit('p1',at(0)),{fenced:prior==='retained'});
      const held=financialEvidenceObject(before?.financial_evidence)?.unappliedCredit;
      if(prior==='retained')assert.ok(held);
      const partial=await read(withoutCreditFields(stage3ExactCredit('p1',at(2)),omitted));
      const alreadyPaid=prior==='applied'||canApply;
      assert.equal(partial.accredited_amount,alreadyPaid?'1.00':'0.00');
      assert.equal(partial.estado,alreadyPaid?'activo':'pendiente_pago');
      assert.equal(reviewAnchor(partial),null);
      assert.equal(navigation(partial),'blocked');
      assert.equal(requiresReadOnlyReconciliation(partial.financial_evidence,partial.amount,partial.order_id),true);
      if(prior==='retained'&&!canApply)assert.deepEqual(financialEvidenceObject(partial.financial_evidence)?.unappliedCredit,held);
      if(prior==='applied')assert.deepEqual(partial.paid_at,before?.paid_at);
      const omission=await read({status_detail:undefined,last_updated_date:at(3)});
      assert.equal(reviewAnchor(omission),null);
      assert.equal(omission.accredited_amount,partial.accredited_amount);
      assert.equal(requiresReadOnlyReconciliation(omission.financial_evidence,omission.amount,omission.order_id),true);
      const later=await read(stage3ExactCredit('p1',at(4)));
      assert.equal(later.estado,'activo');assert.equal(later.accredited_amount,'1.00');
      assert.equal(later.requires_review,0);assert.equal(later.next_reconcile_at,null);assert.equal(reviewAnchor(later),null);
    });
  });
}

test('stage 3 omissions matrix: complementary partial reads cannot combine into a credit proof',async()=>{
  const {at,read}=await b1ReviewSequence();
  for(const [step,omit] of [creditOmissions.nominal,creditOmissions.paid,creditOmissions.payments].entries()){
    const row=await read(withoutCreditFields(stage3ExactCredit('p1',at(step)),omit),{fenced:step===0});
    assert.equal(row.accredited_amount,'0.00');assert.equal(row.paid_at,null);assert.equal(reviewAnchor(row),null);
    assert.equal(requiresReadOnlyReconciliation(row.financial_evidence,row.amount,row.order_id),true);
  }
  const paid=await read(stage3ExactCredit('p1',at(3)));
  assert.equal(paid.accredited_amount,'1.00');assert.equal(paid.requires_review,0);
});

function assertUnappliedReview(row:RowDataPacket){
  assert.equal(row.estado,'pendiente_pago');assert.equal(row.payment_state,'processing');assert.equal(row.accredited_amount,'0.00');
  assert.equal(row.paid_at,null);assert.equal(row.requires_review,1);assert.equal(row.checkout_url,null);assert.ok(row.next_reconcile_at);
}

const incompatibleCredit={status:'processed',status_detail:'accredited',transactions:{...emptyEvidence,payments:[{
  ...liveAttempt,amount:'1.00',paid_amount:'0.00',currency:'ARS',
}]}};

test('stage 3 evidence: accredited Order contradicts a live zero-paid attempt across omission and later credit',async()=>{
  const {at,read}=await b1ReviewSequence();
  const contradiction=await read({...incompatibleCredit,last_updated_date:at(0)}),anchor=reviewAnchor(contradiction);
  assert.deepEqual(anchor?.payments,incompatibleCredit.transactions.payments);
  const sparse=await read({last_updated_date:at(1)}),later=await read(stage3ExactCredit('p1',at(2)));
  for(const row of [contradiction,sparse,later]){
    assert.equal(row.estado,'pendiente_pago');assert.equal(row.payment_state,'none');assert.equal(row.accredited_amount,'0.00');
    assert.equal(row.paid_at,null);assert.equal(row.requires_review,1);assert.equal(row.checkout_url,null);assert.ok(row.next_reconcile_at);
    assert.deepEqual(reviewAnchor(row),anchor);
  }
});

for(const source of ['legacy root','legacy lastObservation','current GET','older GET','undated GET'] as const){
  test(`stage 3 evidence: adverse Order from ${source} blocks direct later credit`,async()=>{
    const c=await b1Fixture(),now=Date.now(),at=(step:number)=>new Date(now+step*1000).toISOString();
    let reply:Record<string,unknown>={last_updated_date:at(0)};
    const worker=b1Worker(c,async()=>reply);
    const read=async(observation:Record<string,unknown>)=>{
      reply=observation;await b1Due(c);assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
      return state(c.f,c.op);
    };
    const before=await read(reply);
    const status=source==='legacy root'?'charged_back':'refunded';
    const persisted={order:{id:`ORD_${c.op.id}`,status},evidencePresence:{payments:false,refunds:false,chargebacks:false},
      payments:[],refunds:[],chargebacks:[]};
    if(source==='legacy root'||source==='legacy lastObservation'){
      await q(`UPDATE pet_booking_operations SET financial_evidence=CAST(? AS JSON),checkout_state='rejected',checkout_url=NULL
        WHERE id=? AND local_id=?`,[JSON.stringify({initialNavigation:'blocked',
        ...(source==='legacy root'?persisted:{lastObservation:persisted})}),c.op.id,c.f.localId]);
    }else{
      const adverse=await read({status,status_detail:undefined,last_updated_date:source==='current GET'?at(1):source==='older GET'?at(-1):undefined});
      if(source!=='current GET'){
        assert.deepEqual(adverse.provider_updated_at,before.provider_updated_at);assert.deepEqual(adverse.verified_at,before.verified_at);
      }
      assert.equal(financialEvidenceObject(reviewAnchor(adverse)?.order)?.status,status);
    }
    const after=await read(stage3ExactCredit('p1',at(2)));
    assert.equal(after.order_id,before.order_id);assert.equal(after.estado,'pendiente_pago');assert.equal(after.checkout_url,null);
    assert.equal(after.accredited_amount,'0.00');assert.equal(after.requires_review,1);assert.ok(after.next_reconcile_at);
    const anchor=reviewAnchor(after);
    assert.equal(financialEvidenceObject(anchor?.order)?.status,status);
    assert.equal(anchor?.lastObservation,undefined);
    if(source==='legacy root'||source==='legacy lastObservation')assert.deepEqual(anchor,persisted);
  });
}

test('stage 3 evidence: a genuine omission on an accredited Order allows later attributable credit',async()=>{
  const {at,read}=await b1ReviewSequence();
  const sparse=await read({status:'processed',status_detail:'accredited',last_updated_date:at(0)});
  assert.equal(sparse.estado,'pendiente_pago');assert.equal(sparse.accredited_amount,'0.00');assert.ok(sparse.next_reconcile_at);
  assert.equal(reviewAnchor(sparse),null);
  const later=await read(stage3ExactCredit('p1',at(1)));
  assert.equal(later.estado,'activo');assert.equal(later.payment_state,'paid');assert.equal(later.accredited_amount,'1.00');
  assert.equal(later.requires_review,0);assert.equal(later.next_reconcile_at,null);assert.equal(later.checkout_url,null);
});

for(const aggregate of ['present','omitted'] as const){
  test(`stage 3 order detail/dispute: omitted Order detail allows exact corroboration with ${aggregate} aggregate`,async()=>{
    const {at,read}=await b1ReviewSequence(),credit=stage3ExactCredit('p1',at(0));
    const incomplete=await read({...credit,status_detail:undefined,total_paid_amount:aggregate==='present'?'1.00':undefined});
    assert.equal(incomplete.estado,'pendiente_pago');assert.equal(incomplete.payment_state,'none');
    assert.equal(incomplete.accredited_amount,'0.00');assert.equal(incomplete.paid_at,null);assert.equal(incomplete.checkout_url,null);
    assert.equal(incomplete.review_reason,'UNKNOWN_PROVIDER_STATE');assert.ok(incomplete.next_reconcile_at);assert.equal(reviewAnchor(incomplete),null);
    const verified=await read(stage3ExactCredit('p1',at(1)));
    assert.equal(verified.estado,'activo');assert.equal(verified.payment_state,'paid');assert.equal(verified.accredited_amount,'1.00');
    assert.equal(verified.requires_review,0);assert.equal(verified.next_reconcile_at,null);
    const sparse=await read({...credit,status_detail:null,last_updated_date:at(2)});
    assert.equal(sparse.payment_state,'paid');assert.equal(sparse.accredited_amount,'1.00');assert.equal(reviewAnchor(sparse),null);
    const restored=await read(stage3ExactCredit('p1',at(3)));
    assert.equal(restored.estado,'activo');assert.equal(restored.payment_state,'paid');assert.equal(restored.requires_review,0);
  });
}

for(const conflict of ['explicit detail','aggregate mismatch','different payment'] as const){
  test(`stage 3 order detail/dispute: ${conflict} cannot be healed by a later corroboration`,async()=>{
    const {at,read}=await b1ReviewSequence();
    if(conflict==='different payment')await read({...stage3ExactCredit('p1',at(0)),status_detail:undefined});
    const exact=stage3ExactCredit(conflict==='different payment'?'p2':'p1',at(1));
    const first=await read({...exact,status_detail:conflict==='explicit detail'?'in_process':undefined,
      total_paid_amount:conflict==='aggregate mismatch'?'0.50':'1.00'}),anchor=reviewAnchor(first);
    assert.ok(anchor);
    const later=await read(stage3ExactCredit('p1',at(2)));
    assert.deepEqual(reviewAnchor(later),anchor);assert.equal(later.estado,'pendiente_pago');
    assert.equal(later.accredited_amount,'0.00');assert.equal(later.paid_at,null);assert.ok(later.next_reconcile_at);
  });
}

for(const source of ['current','generation-fenced','truncated'] as const){
  test(`stage 3 order detail/dispute: ${source} dispute survives refund anchor and repeated omissions`,async()=>{
    const c=await b1Fixture(-1),now=Date.now(),at=(i:number)=>new Date(now+i*1000).toISOString();
    let reply:Record<string,unknown>={},fence=false;
    const worker=b1Worker(c,async()=>{
      if(fence)await q('UPDATE pet_booking_operations SET reconcile_generation=reconcile_generation+1 WHERE id=? AND local_id=?',[c.op.id,c.f.localId]);
      return reply;
    });
    const read=async(observation:Record<string,unknown>)=>{
      reply=observation;await b1Due(c);assert.equal((await worker.runOperation(c.f.localId,c.op.id)).status,'processed');
      return state(c.f,c.op);
    };
    // Initial expired recovery preflight sees a paid Order, so it may read but cannot send a cancel POST.
    const late=await read(stage3ExactCredit('p1',at(0)));
    assert.equal(late.estado,'cancelado');assert.equal(late.review_reason,'PAYMENT_LATE');assert.equal(late.accredited_amount,'1.00');
    const exact=stage3ExactCredit('p1',at(1)),refund={id:'r1',transaction_id:'p1',amount:'0.25',status:'approved'};
    const partial=await read({...exact,transactions:{...exact.transactions,refunds:[refund]}}),anchor=reviewAnchor(partial);
    assert.deepEqual(anchor?.refunds,[refund]);assert.equal(disputeAnchor(partial),null);
    await q(`UPDATE pet_booking_operations SET review_acknowledged_at=UTC_TIMESTAMP(3)
      WHERE id=? AND local_id=?`,[c.op.id,c.f.localId]);
    const signal={id:'cb1',transaction_id:'p1',status:'opened'},large=(i:number)=>{
      const key='x'.repeat(60)+String(i).padStart(4,'0');
      return {id:key,payment_id:key,transaction_id:key,case_id:key,reference_id:key,status_detail:key,status:'opened'};
    };
    const transactions=source==='truncated'
      ?{payments:Array.from({length:25},(_,i)=>large(i)),chargebacks:Array.from({length:100},(_,i)=>large(i))}
      :{...exact.transactions,chargebacks:[{...signal,unknown_field:'not retained'}]};
    if(source==='truncated'){
      const bytes=Buffer.byteLength(JSON.stringify(response(c.f,c.op,{...exact,transactions,last_updated_date:at(2)})));
      assert.ok(bytes>60000&&bytes<ORDERS_MAX_BYTES,`fixture length: ${bytes}`);
    }
    fence=source==='generation-fenced';
    const disputed=await read({...exact,transactions,last_updated_date:at(2)}),dispute=disputeAnchor(disputed);
    assert.ok(dispute);assert.equal(disputed.review_acknowledged_at,null);
    if(fence){
      assert.deepEqual(disputed.provider_updated_at,partial.provider_updated_at);
      assert.deepEqual(disputed.verified_at,partial.verified_at);
      // The wakeup and the existing B1 fenced-observation write each advance the generation.
      assert.equal(Number(disputed.reconcile_generation),Number(partial.reconcile_generation)+2);
    }
    if(source==='truncated'){
      assert.equal(dispute.truncated,true);assert.equal(financialEvidenceObject(dispute.observedCounts)?.chargebacks,100);
      assert.equal(dispute.chargebacks,undefined);assert.ok(JSON.stringify(dispute).length<1000);
    }else assert.deepEqual(dispute.chargebacks,[signal]);
    fence=false;
    const missing=await read({last_updated_date:at(3)});
    const secondDispute=await read({...exact,transactions:{...exact.transactions,chargebacks:[{id:'cb2',status:'opened'}]},last_updated_date:at(4)});
    const zero=await read({status:'canceled',status_detail:'expired',total_paid_amount:'0.00',transactions:emptyEvidence,last_updated_date:at(5)});
    for(const row of [disputed,missing,secondDispute,zero]){
      const saved=financialEvidenceObject(row.financial_evidence)!;
      assert.deepEqual(reviewAnchor(row),anchor);assert.deepEqual(disputeAnchor(row),dispute);
      assert.equal(row.review_reason,'DISPUTED');assert.equal(row.requires_review,1);assert.ok(row.next_reconcile_at);
      assert.equal(row.estado,'cancelado');assert.equal(row.payment_state,'paid');assert.equal(row.accredited_amount,'1.00');
      assert.equal(row.refunded_amount,'0.00');assert.deepEqual(row.paid_at,late.paid_at);assert.equal(row.claim_id,null);
      assert.equal(row.cancel_idempotency_key,late.cancel_idempotency_key);assert.equal(row.checkout_url,null);
      assert.ok(JSON.stringify(saved).length<(source==='truncated'?4000:6000));
      assert.equal(disputeAnchor(row)?.lastObservation,undefined);
    }
    const latest=financialEvidenceObject(financialEvidenceObject(missing.financial_evidence)?.lastObservation)!;
    assert.deepEqual(latest.evidencePresence,{payments:false,refunds:false,chargebacks:false});
  });
}

test('stage 3 order detail/dispute: the first cause already containing a dispute needs no duplicate slot',async()=>{
  const {at,read}=await b1ReviewSequence(),signal={id:'cb1',status:'opened'};
  const first=await read({status:'processing',status_detail:'in_process',transactions:{chargebacks:[signal]},last_updated_date:at(0)});
  const anchor=reviewAnchor(first),later=await read({last_updated_date:at(1)});
  assert.deepEqual(anchor?.chargebacks,[signal]);assert.deepEqual(reviewAnchor(later),anchor);
  for(const row of [first,later]){
    assert.equal(disputeAnchor(row),null);assert.equal(row.review_reason,'DISPUTED');assert.ok(row.next_reconcile_at);
    assert.equal(row.accredited_amount,'0.00');assert.equal(row.estado,'pendiente_pago');
  }
});

for(const aggregate of ['present','omitted'] as const){
  test(`stage 3 three P1: omitted payment detail is recoverable with ${aggregate} aggregate`,async()=>{
    const {at,read}=await b1ReviewSequence();
    const credit=stage3ExactCredit('p1',at(0)),{status_detail:_,...payment}=credit.transactions.payments[0];
    const incomplete=await read({...credit,total_paid_amount:aggregate==='present'?'1.00':undefined,
      transactions:{...emptyEvidence,payments:[payment]}});
    assert.equal(incomplete.estado,'pendiente_pago');assert.equal(incomplete.accredited_amount,'0.00');assert.equal(incomplete.paid_at,null);
    assert.equal(incomplete.requires_review,1);assert.ok(incomplete.next_reconcile_at);assert.equal(reviewAnchor(incomplete),null);
    const corroborated=await read(stage3ExactCredit('p1',at(1)));
    assert.equal(corroborated.estado,'activo');assert.equal(corroborated.payment_state,'paid');assert.equal(corroborated.accredited_amount,'1.00');
    assert.equal(corroborated.requires_review,0);assert.equal(corroborated.next_reconcile_at,null);assert.equal(corroborated.checkout_url,null);
  });
}

test('stage 3 three P1: explicit incompatible payment detail is not treated as an omission',async()=>{
  const {at,read}=await b1ReviewSequence(),credit=stage3ExactCredit('p1',at(0));
  const payment={...credit.transactions.payments[0],status_detail:'in_process'};
  const conflicting=await read({...credit,transactions:{...emptyEvidence,payments:[payment]}}),anchor=reviewAnchor(conflicting);
  assert.deepEqual(anchor?.payments,[payment]);
  for(const row of [await read({last_updated_date:at(1)}),await read(stage3ExactCredit('p1',at(2)))]){
    assert.equal(row.estado,'pendiente_pago');assert.equal(row.accredited_amount,'0.00');assert.equal(row.requires_review,1);
    assert.deepEqual(reviewAnchor(row),anchor);assert.ok(row.next_reconcile_at);
  }
});

for(const status of ['canceled','cancelled','rejected'] as const){
  test(`stage 3 three P1: ${status}/accredited cannot close unpaid even with explicit zero and empty arrays`,async()=>{
    const {at,read}=await b1ReviewSequence();
    const conflicting=await read({status,status_detail:'accredited',last_updated_date:at(0),
      total_paid_amount:'0.00',transactions:emptyEvidence}),anchor=reviewAnchor(conflicting);
    assert.equal(financialEvidenceObject(anchor?.order)?.status_detail,'accredited');
    const sparse=await read({last_updated_date:at(1)});
    const later=await read({status:'canceled',status_detail:'expired',last_updated_date:at(2),
      total_paid_amount:'0.00',transactions:emptyEvidence});
    for(const row of [conflicting,sparse,later]){
      assert.equal(row.payment_state,'none');assert.equal(row.accredited_amount,'0.00');assert.equal(row.requires_review,1);
      assert.equal(row.checkout_url,null);assert.ok(row.next_reconcile_at);assert.deepEqual(reviewAnchor(row),anchor);
    }
  });
}

for(const source of ['unappliedCredit','lastObservation','root'] as const){
  test(`stage 3 three P1: full credit in ${source} keeps expired recovery GET-only`,async()=>{
    const c=await b1Fixture(-1),{f,op,db}=c,methods:string[]=[];
    const at=(offset:number)=>new Date(now+offset).toISOString(),now=Date.now();
    const saved=financialEvidenceObject(boundedOrderObservation(snapshot(f,op,{updatedAt:at(0)})))!;
    const sparse=financialEvidenceObject(boundedOrderObservation(snapshot(f,op,{status:'created',statusDetail:null,
      updatedAt:at(1000),totalPaidAmount:null,evidencePresence:{payments:false,refunds:false,chargebacks:false},transactions:emptyEvidence})))!;
    const evidence=source==='root'?saved:source==='lastObservation'?{lastObservation:saved}:{unappliedCredit:saved,lastObservation:sparse};
    await q(`UPDATE pet_booking_operations SET financial_evidence=CAST(? AS JSON),checkout_state='rejected',checkout_url=NULL
      WHERE id=? AND local_id=?`,[JSON.stringify({...evidence,initialNavigation:'blocked'}),op.id,f.localId]);
    let reply:Record<string,unknown>={total_paid_amount:'0.00',transactions:emptyEvidence,last_updated_date:at(2000)};
    const gateway=createOrdersGateway(async(_url,init)=>{
      methods.push(String(init?.method));
      return Response.json(response(f,op,init?.method==='POST'?{status:'canceled',status_detail:'expired',
        total_paid_amount:'0.00',transactions:emptyEvidence}:reply));
    });
    const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{exchangeAuthorizationCode:async()=>{throw new Error('FORBIDDEN');}});
    const worker=createPetOrderReconciler({db,resolver,gateway,dispatcher:{dispatchCreation:async()=>{throw new Error('CREATE_FORBIDDEN');}},
      scope:{applicationId:f.ctx.applicationId,environment:'production',local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
        pilot:{clienteId:f.clienteId,slug:'pelu2',amount:'1.00'}}});
    assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
    const expired=await state(f,op);
    assert.deepEqual(methods,['GET']);assert.equal(expired.cancel_idempotency_key,null);assert.equal(expired.estado,'cancelado');
    assert.equal(expired.accredited_amount,'0.00');assert.equal(expired.claim_id,null);assert.ok(expired.next_reconcile_at);
    reply=stage3ExactCredit('PAY-1',at(3000));await b1Due(c);
    assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
    const late=await state(f,op);
    assert.deepEqual(methods,['GET','GET']);assert.equal(late.cancel_idempotency_key,null);assert.equal(late.estado,'cancelado');
    assert.equal(late.accredited_amount,'1.00');assert.equal(late.payment_state,'paid');assert.equal(late.review_reason,'PAYMENT_LATE');
  });
}

for(const mode of ['expires','live corroboration','generation-fenced','different attempt','unpaid'] as const){
  test(`stage 3 pending exact credit: ${mode} after a sparse GET`,async()=>{
    const c=await b1Fixture(),{f,op,db}=c,methods:string[]=[],now=Date.now();
    const at=(i:number)=>new Date(now+i*1000).toISOString();
    let reply:Record<string,unknown>={},fence=false;
    const gateway=createOrdersGateway(async(_url,init)=>{
      const method=String(init?.method);methods.push(method);
      if(fence)await q('UPDATE pet_booking_operations SET reconcile_generation=reconcile_generation+1 WHERE id=? AND local_id=?',[op.id,f.localId]);
      return Response.json(response(f,op,method==='POST'?{...reply,status:'canceled',status_detail:'expired'}:reply));
    });
    const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{exchangeAuthorizationCode:async()=>{throw new Error('FORBIDDEN');}});
    const worker=createPetOrderReconciler({db,resolver,gateway,dispatcher:{dispatchCreation:async()=>{throw new Error('CREATE_FORBIDDEN');}},
      scope:{applicationId:f.ctx.applicationId,environment:'production',local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
        pilot:{clienteId:f.clienteId,slug:'pelu2',amount:'1.00'}}});
    const read=async(observation:Record<string,unknown>)=>{
      reply=observation;await b1Due(c);
      assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
      return state(f,op);
    };
    const expire=async()=>{
      await q(`UPDATE pet_booking_operations SET created_at=TIMESTAMPADD(SECOND,-901,UTC_TIMESTAMP(3)),
        expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?`,[op.id,f.localId]);
      await q(`UPDATE turnos t JOIN pet_booking_operations o ON o.turno_id=t.id AND o.local_id=t.local_id
        SET t.pet_deposit_expires_at=o.expires_at WHERE o.id=? AND o.local_id=?`,[op.id,f.localId]);
    };
    const sparse={status:'created',status_detail:undefined,total_paid_amount:undefined,transactions:undefined};
    const zero={...sparse,total_paid_amount:'0.00',transactions:emptyEvidence};
    if(mode==='unpaid'){
      // A partial read of an ordinary created Order must not permanently prevent cancellation.
      const empty=await read({...sparse,last_updated_date:at(0)});
      assert.equal(financialEvidenceObject(empty.financial_evidence)?.unappliedCredit,undefined);
      await expire();
      const canceled=await read({...zero,last_updated_date:at(1)});
      assert.deepEqual(methods,['GET','GET','POST']);assert.ok(canceled.cancel_idempotency_key);
      assert.equal(canceled.estado,'cancelado');assert.equal(canceled.payment_state,'closed_unpaid');
      assert.equal(canceled.accredited_amount,'0.00');assert.equal(canceled.next_reconcile_at,null);
      return;
    }
    const processing=await read({status:'processing',status_detail:'in_process',total_paid_amount:'0.00',last_updated_date:at(0),
      transactions:{...emptyEvidence,payments:[{id:'p1',status:'processing',status_detail:'in_process'}]}});
    assert.equal(processing.payment_state,'processing');
    const exact=stage3ExactCredit('p1',at(1));
    fence=mode==='generation-fenced';
    const incomplete=await read({...exact,status_detail:undefined});
    fence=false;
    assert.equal(incomplete.estado,'pendiente_pago');assert.equal(incomplete.accredited_amount,'0.00');
    assert.equal(incomplete.paid_at,null);assert.equal(reviewAnchor(incomplete),null);
    if(mode==='generation-fenced'){
      assert.deepEqual(incomplete.provider_updated_at,processing.provider_updated_at);
      assert.deepEqual(incomplete.verified_at,processing.verified_at);assert.equal(incomplete.claim_id,null);
    }
    const afterSparse=await read({...sparse,last_updated_date:at(2)});
    let expired:RowDataPacket|undefined;
    if(mode==='expires'||mode==='generation-fenced'){
      await expire();expired=await read({...zero,last_updated_date:at(3)});
      // Assert the original bad outcome first, before inspecting the representation of retained evidence.
      assert.deepEqual(methods,['GET','GET','GET','GET']);assert.equal(expired.cancel_idempotency_key,null);
      assert.equal(expired.estado,'cancelado');assert.equal(expired.cancellation_reason,'expired');
    }
    const anchor=financialEvidenceObject(financialEvidenceObject(incomplete.financial_evidence)?.unappliedCredit);
    assert.ok(anchor);assert.deepEqual(anchor.payments,exact.transactions.payments);
    assert.equal(financialEvidenceObject(anchor.order)?.status_detail,null);assert.equal(anchor.lastObservation,undefined);
    for(const row of [afterSparse,...(expired?[expired]:[])]){
      const evidence=financialEvidenceObject(row.financial_evidence)!;
      assert.deepEqual(evidence.unappliedCredit,anchor);assert.equal(reviewAnchor(row),null);
      assert.ok(JSON.stringify(evidence).length<5000);assert.equal(row.accredited_amount,'0.00');
      assert.equal(row.paid_at,null);assert.equal(row.claim_id,null);assert.ok(row.next_reconcile_at);
    }
    const completed=await read(stage3ExactCredit(mode==='different attempt'?'p2':'p1',at(4)));
    if(mode==='different attempt'){
      assert.equal(completed.accredited_amount,'0.00');assert.equal(completed.estado,'pendiente_pago');
      assert.ok(reviewAnchor(completed));assert.ok(completed.next_reconcile_at);
    }else{
      assert.equal(completed.accredited_amount,'1.00');assert.equal(completed.payment_state,'paid');
      assert.equal(completed.estado,expired?'cancelado':'activo');assert.equal(completed.review_reason,expired?'PAYMENT_LATE':null);
    }
    assert.ok(methods.every(method=>method==='GET'));
  });
}

const largeAttemptTag='x'.repeat(64);
for(const {name,observation,compatible=false,truncated=false} of [
  {name:'same ID only',observation:{transactions:{payments:[{id:'p1'}]}},compatible:true},
  {name:'matching currency only',observation:{transactions:{payments:[{id:'p1',currency:'ARS'}]}},compatible:true},
  {name:'matching nominal amount only',observation:{transactions:{payments:[{id:'p1',amount:'1.00'}]}},compatible:true},
  {name:'matching paid amount and currency',observation:{transactions:{payments:[{id:'p1',paid_amount:'1.0',currency:'ARS'}]}},compatible:true},
  {name:'matching total and identified amount',observation:{total_paid_amount:'1',transactions:{payments:[{id:'p1',amount:'1.0'}]}},compatible:true},
  {name:'matching states and no refund without amounts',observation:{status_detail:'accredited',
    transactions:{payments:[{id:'p1',status:'processed',status_detail:'accredited',refunded_amount:'0.00'}]}},compatible:true},
  {name:'exact amounts and states with both details omitted',observation:{total_paid_amount:'1.00',
    transactions:{payments:[{id:'p1',status:'processed',amount:'1',paid_amount:'1.00',currency:'ARS'}]}},compatible:true},
  {name:'different ID',observation:{transactions:{payments:[{id:'p2'}]}}},
  {name:'different currency with matching nominal amount',observation:{transactions:{payments:[{id:'p1',currency:'USD',amount:'1.00'}]}}},
  {name:'different nominal amount with matching currency',observation:{transactions:{payments:[{id:'p1',currency:'ARS',amount:'0.50'}]}}},
  {name:'explicit zero aggregate',observation:{total_paid_amount:'0.00',transactions:{payments:[{id:'p1'}]}}},
  {name:'explicit zero aggregate without payments',observation:{total_paid_amount:'0.00'}},
  {name:'explicit zero paid amount',observation:{transactions:{payments:[{id:'p1',paid_amount:'0.00'}]}}},
  {name:'malformed paid amount',observation:{transactions:{payments:[{id:'p1',paid_amount:'not-money'}]}}},
  {name:'explicit incompatible detail with matching currency',observation:{transactions:{payments:[{id:'p1',status_detail:'in_process',currency:'ARS'}]}}},
  {name:'explicit refund with matching currency',observation:{transactions:{payments:[{id:'p1',refunded_amount:'0.25',currency:'ARS'}]}}},
  {name:'explicit rejection',observation:{transactions:{payments:[{id:'p1',status:'rejected',status_detail:'rejected'}]}}},
  {name:'explicit empty payments without detail',observation:{transactions:{payments:[]}}},
  {name:'explicit empty payments under accreditation claim',observation:{status_detail:'accredited',transactions:{payments:[]}}},
  {name:'truncated observation with matching payment',truncated:true,observation:{transactions:{payments:[{id:'p1',currency:'ARS'}],
    refunds:Array.from({length:95},(_,i)=>({id:`r${i}`,payment_id:largeAttemptTag,transaction_id:largeAttemptTag,
      case_id:largeAttemptTag,reference_id:largeAttemptTag,status:largeAttemptTag,status_detail:largeAttemptTag,
      amount:largeAttemptTag,paid_amount:largeAttemptTag}))}}},
]){
  test(`stage 3 retained attempt omission: ${name} before corroboration`,async()=>{
    const {at,read}=await b1ReviewSequence();
    await read({status:'processing',status_detail:'in_process',total_paid_amount:'0.00',last_updated_date:at(0),
      transactions:{payments:[liveAttempt]}});
    const exact=stage3ExactCredit('p1',at(1));
    const incomplete=await read({...exact,status_detail:undefined});
    const retained=financialEvidenceObject(incomplete.financial_evidence)?.unappliedCredit;
    assert.ok(retained);
    await read({status_detail:undefined,last_updated_date:at(2)});
    const partial=await read({status:'processed',status_detail:undefined,last_updated_date:at(3),...observation});
    const anchor=reviewAnchor(partial);
    assert.equal(partial.accredited_amount,'0.00');assert.equal(partial.paid_at,null);assert.equal(partial.estado,'pendiente_pago');
    assert.equal(partial.cancel_idempotency_key,null);assert.equal(partial.claim_id,null);assert.ok(partial.next_reconcile_at);
    assert.deepEqual(financialEvidenceObject(partial.financial_evidence)?.unappliedCredit,retained);
    assert.equal(requiresReadOnlyReconciliation(partial.financial_evidence,partial.amount,partial.order_id),true);
    assert.equal(Boolean(anchor),!compatible);
    if(truncated){assert.equal(anchor?.truncated,true);assert.equal(anchor.payments,undefined);}
    else if(anchor)assert.deepEqual(anchor.payments,observation.transactions?.payments??[]);
    const later=await read(stage3ExactCredit('p1',at(4)));
    assert.equal(later.accredited_amount,compatible?'1.00':'0.00');assert.equal(later.estado,compatible?'activo':'pendiente_pago');
    assert.deepEqual(reviewAnchor(later),anchor);assert.equal(later.requires_review,compatible?0:1);
    if(compatible){assert.ok(later.paid_at);assert.equal(later.next_reconcile_at,null);}
    else{assert.equal(later.paid_at,null);assert.ok(later.next_reconcile_at);}
  });
}

for(const creditState of ['initial','applied'] as const){
  for(const variant of ['compatible','different attempt','different amount','adverse status','dispute'] as const){
    test(`stage 3 credit context: ${creditState} ${variant}`,async()=>{
      const {at,read}=await b1ReviewSequence();
      await read({status:'processing',status_detail:'in_process',total_paid_amount:'0.00',last_updated_date:at(0),
        transactions:{payments:[liveAttempt]}});
      const applied=creditState==='applied',compatible=variant==='compatible';
      const exact=stage3ExactCredit('p1',at(1));
      const before=applied?await read(exact):null;
      if(before){assert.equal(before.estado,'activo');assert.equal(before.accredited_amount,'1.00');}
      const payment={id:variant==='different attempt'?'p2':'p1',currency:'ARS',amount:variant==='different amount'?'0.50':'1.00',
        ...(!applied?{status:'processed',paid_amount:'1.00'}:{}),...(variant==='adverse status'?{status:'refunded'}:{})};
      const partial=await read({status:'processed',status_detail:undefined,total_paid_amount:applied?undefined:'1.00',last_updated_date:at(2),
        transactions:{payments:[payment],...(variant==='dispute'?{chargebacks:[{id:'cb1',status:'opened'}]}:{})}});
      const evidence=financialEvidenceObject(partial.financial_evidence)!,anchor=reviewAnchor(partial);
      assert.equal(partial.estado,applied?'activo':'pendiente_pago');assert.equal(partial.accredited_amount,applied?'1.00':'0.00');
      assert.deepEqual(partial.paid_at,before?.paid_at??null);assert.equal(partial.refunded_amount,'0.00');
      assert.equal(partial.claim_id,null);assert.equal(partial.cancel_idempotency_key,null);assert.ok(partial.next_reconcile_at);
      assert.equal(Boolean(anchor),!compatible);if(anchor)assert.deepEqual(anchor.payments,[payment]);
      assert.equal(requiresReadOnlyReconciliation(evidence,partial.amount,partial.order_id),true);
      if(compatible&&!applied){
        const retained=financialEvidenceObject(evidence.unappliedCredit);
        assert.deepEqual(retained?.payments,[payment]);assert.equal(financialEvidenceObject(retained?.order)?.status_detail,null);
        assert.equal(partial.review_reason,'UNKNOWN_PROVIDER_STATE');
        const sparse=await read({status_detail:undefined,last_updated_date:at(3)});
        assert.deepEqual(financialEvidenceObject(sparse.financial_evidence)?.unappliedCredit,retained);
        assert.equal(reviewAnchor(sparse),null);assert.equal(sparse.accredited_amount,'0.00');
      }
      if(applied){
        assert.deepEqual(evidence.payments,exact.transactions.payments);
        assert.equal(evidence.unappliedCredit,undefined);
      }
      const corroborated=await read(stage3ExactCredit('p1',at(4)));
      assert.equal(corroborated.estado,compatible||applied?'activo':'pendiente_pago');
      assert.equal(corroborated.accredited_amount,compatible||applied?'1.00':'0.00');
      if(before)assert.deepEqual(corroborated.paid_at,before.paid_at);
      assert.deepEqual(reviewAnchor(corroborated),anchor);assert.equal(corroborated.requires_review,compatible?0:1);
      if(compatible){assert.equal(corroborated.review_reason,null);assert.equal(corroborated.next_reconcile_at,null);}
      else{assert.ok(corroborated.next_reconcile_at);if(variant==='dispute')assert.equal(corroborated.review_reason,'DISPUTED');}
    });
  }
}

test('stage 3 evidence: a persisted terminal observation keeps expired recovery GET-only before promotion',async()=>{
  const c=await b1Fixture(-1),{f,op,db}=c,methods:string[]=[];
  const terminal={order:{id:`ORD_${op.id}`,status:'charged_back'},evidencePresence:{payments:false,refunds:false,chargebacks:false},
    payments:[],refunds:[],chargebacks:[]};
  await q(`UPDATE pet_booking_operations SET financial_evidence=CAST(? AS JSON),checkout_state='rejected',checkout_url=NULL
    WHERE id=? AND local_id=?`,[JSON.stringify({initialNavigation:'blocked',lastObservation:terminal}),op.id,f.localId]);
  const gateway=createOrdersGateway(async(_url,init)=>{
    methods.push(String(init?.method));return Response.json(response(f,op,{total_paid_amount:'0.00',transactions:emptyEvidence}));
  });
  const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{exchangeAuthorizationCode:async()=>{throw new Error('FORBIDDEN');}});
  const worker=createPetOrderReconciler({db,resolver,gateway,dispatcher:{dispatchCreation:async()=>{throw new Error('CREATE_FORBIDDEN');}},
    scope:{applicationId:f.ctx.applicationId,environment:'production',local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
      pilot:{clienteId:f.clienteId,slug:'pelu2',amount:'1.00'}}});
  assert.equal((await worker.runOperation(f.localId,op.id)).status,'processed');
  const row=await state(f,op);
  assert.deepEqual(methods,['GET']);assert.deepEqual(reviewAnchor(row),terminal);assert.equal(row.cancel_idempotency_key,null);
  assert.equal(row.estado,'cancelado');assert.equal(row.payment_state,'none');assert.equal(row.requires_review,1);assert.ok(row.next_reconcile_at);
});

test('stage 3 P1 regression: a dated terminal Order with a live attempt cannot be resolved by later credit',async()=>{
  const {at,read}=await b1ReviewSequence();
  const initial=await read({status:'processing',status_detail:'in_process',last_updated_date:at(0),
    transactions:{...emptyEvidence,payments:[liveAttempt]}});
  assert.equal(initial.payment_state,'processing');assert.equal(initial.requires_review,0);
  const terminal=await read({status:'canceled',status_detail:'expired',last_updated_date:at(1),total_paid_amount:'0.00',
    transactions:{...emptyEvidence,payments:[liveAttempt]}});
  assert.equal(terminal.provider_status,'canceled');assertUnappliedReview(terminal);
  const later=await read(stage3ExactCredit('p1',at(2)));
  assertUnappliedReview(later);
  const anchor=reviewAnchor(terminal);
  assert.equal(financialEvidenceObject(anchor?.order)?.status,'canceled');assert.deepEqual(anchor?.payments,[liveAttempt]);
  assert.deepEqual(reviewAnchor(later),anchor);
});

for(const dated of [false,true]){
  test(`stage 3 P1 regression: an ${dated?'older':'undated'} first attempt survives blocked Checkout and an incomplete read`,async()=>{
    const {at,read}=await b1ReviewSequence();
    const initial=await read({status:'processing',status_detail:'in_process',last_updated_date:at(0)});
    assert.equal(navigation(initial),'blocked');assert.equal(initial.payment_state,'processing');assert.ok(initial.provider_updated_at);
    const fenced=await read({status:'processing',status_detail:'in_process',last_updated_date:dated?at(-1):undefined,
      transactions:{...emptyEvidence,payments:[liveAttempt]}});
    for(const key of ['provider_status','provider_updated_at','verified_at','payment_state','accredited_amount','paid_at','estado']){
      assert.deepEqual(fenced[key],initial[key],key);
    }
    assert.deepEqual(financialEvidenceObject(financialEvidenceObject(fenced.financial_evidence)?.lastObservation)?.payments,[liveAttempt]);
    const sparse=await read({last_updated_date:at(1)});
    assert.equal(reviewAnchor(sparse),null);assert.equal(sparse.accredited_amount,'0.00');
    const later=await read(stage3ExactCredit('p2',at(2)));
    assertUnappliedReview(later);
    assert.deepEqual(reviewAnchor(later)?.payments,stage3ExactCredit('p2',at(2)).transactions.payments);
  });
}

test('stage 3 P1 regression: a rejection after verified credit survives omission and re-accreditation',async()=>{
  const {at,read}=await b1ReviewSequence();
  const credit=stage3ExactCredit('p1',at(0)),paid=await read(credit);
  assert.equal(paid.estado,'activo');assert.equal(paid.payment_state,'paid');assert.equal(paid.accredited_amount,'1.00');
  const rejected={id:'p1',status:'rejected',status_detail:'rejected'};
  const contradiction=await read({status:'processing',status_detail:'in_process',last_updated_date:at(1),
    transactions:{...emptyEvidence,payments:[rejected]}});
  const sparse=await read({last_updated_date:at(2)}),later=await read(stage3ExactCredit('p1',at(3)));
  const anchor=reviewAnchor(contradiction);assert.deepEqual(anchor?.payments,[rejected]);
  for(const row of [contradiction,sparse,later]){
    assert.equal(row.estado,'activo');assert.equal(row.payment_state,'paid');assert.equal(row.accredited_amount,'1.00');
    assert.deepEqual(row.paid_at,paid.paid_at);assert.equal(row.requires_review,1);assert.ok(row.next_reconcile_at);
    assert.equal(row.checkout_url,null);assert.deepEqual(reviewAnchor(row),anchor);
    assert.deepEqual(financialEvidenceObject(row.financial_evidence)?.payments,credit.transactions.payments);
  }
});

test('stage 3 agenda: expiry during confirmation records the credit without activating the turn',async()=>{
  const f=await fixture(),op=await operation(f);await admitted(f,op);
  const db:Pick<Pool,'query'|'getConnection'>={query:pool.query.bind(pool),getConnection:async()=>{
    const connection=await pool.getConnection();
    return new Proxy(connection,{get(target,property){
      if(property==='query')return async(sql:string,args?:unknown[])=>{
        if(sql.includes("UPDATE turnos SET estado='activo'"))await target.query(`UPDATE turnos
          SET pet_deposit_expires_at=TIMESTAMPADD(MICROSECOND,-1000,UTC_TIMESTAMP(3)) WHERE id=? AND local_id=?`,[op.turnoId,f.localId]);
        return target.query(sql,args);
      };
      const value:unknown=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
    }});
  }};
  await reconciler(f,op,async()=>snapshot(f,op),db).runCycle();
  const row=await state(f,op);
  assert.equal(row.estado,'cancelado');assert.equal(row.cancellation_reason,'expired');
  assert.equal(row.accredited_amount,'1.00');assert.equal(row.review_reason,'PAYMENT_LATE');
});

test('B1 deadline: an otherwise initial observation cannot expose an expired reservation',async()=>{
  const c=await b1Fixture(-1);await b1Worker(c,async()=>({})).runCycle();const row=await state(c.f,c.op);
  assert.equal(row.estado,'cancelado');assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);assert.ok(row.next_reconcile_at);
});

test('B1 write failure: observed accreditation still latches navigation through rollback and error cleanup',async()=>{
  const c=await b1Fixture();let failWrite=false,paid=false;
  const db:Pick<Pool,'query'|'getConnection'>={query:c.db.query,getConnection:async()=>{
    const connection=await c.db.getConnection();return new Proxy(connection,{get(target,property){
      if(property==='query')return (sql:string,args?:unknown[])=>{
        if(failWrite&&sql.includes('verified_at=UTC_TIMESTAMP(3)')){failWrite=false;throw new Error('SIMULATED_APPLICATION_WRITE_FAILURE');}
        return target.query(sql,args);
      };
      const value:unknown=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
    }}) as PoolConnection;
  }};
  const worker=b1Worker({...c,db},async()=>paid?{status:'processed',status_detail:'accredited',total_paid_amount:'1.00',transactions:{
    payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]}}:{});
  await worker.runCycle();paid=true;failWrite=true;await b1Due(c);await worker.runCycle();let row=await state(c.f,c.op);
  assert.equal(failWrite,false);assert.equal(row.estado,'pendiente_pago');assert.equal(row.accredited_amount,'0.00');
  assert.equal(row.requires_review,1);assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);assert.ok(row.next_reconcile_at);
  await b1Due(c);await b1Worker(c,async()=>({total_paid_amount:'0.00',transactions:emptyEvidence})).runCycle();row=await state(c.f,c.op);
  assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);
});
