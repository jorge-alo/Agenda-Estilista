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
import { buildProductionPilotOrderPayload,orderPayloadHash,financialEvidenceObject } from './orders.gateway';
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
  assert.equal(partialState.estado,'pendiente_pago');assert.equal(partialState.payment_state,'paid');
  assert.equal(partialState.accredited_amount,'1.00');assert.equal(partialState.refunded_amount,'0.25');
  assert.equal(partialState.review_reason,'PARTIAL_REFUND');assert.ok(partialState.next_reconcile_at);

  const disputed=await fixture(),disputedOp=await operation(disputed);
  await q("UPDATE turnos SET estado='activo' WHERE id=? AND local_id=?",[disputedOp.turnoId,disputed.localId]);
  await admitted(disputed,disputedOp);
  const disputedSnapshot=snapshot(disputed,disputedOp,{transactions:{...snapshot(disputed,disputedOp).transactions,
    chargebacks:[{id:'CB-1',transaction_id:'PAY-1',status:'opened'}]}});
  await reconciler(disputed,disputedOp,async()=>disputedSnapshot).runCycle(0);
  const disputedState=await state(disputed,disputedOp);
  assert.equal(disputedState.estado,'activo');assert.equal(disputedState.payment_state,'disputed');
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

test('owner workflow: only a verified complete refund resolves late-payment review, never an acknowledgement or a partial refund',async()=>{
  const f=await fixture(),op=await operation(f,-1);await admitted(f,op);
  await q("UPDATE turnos SET estado='cancelado' WHERE id=? AND local_id=?",[op.turnoId,f.localId]);
  await q(`UPDATE pet_booking_operations SET payment_state='paid',accredited_amount='1.00',requires_review=1,
    review_reason='PAYMENT_LATE',review_opened_at=UTC_TIMESTAMP(3),review_acknowledged_at=UTC_TIMESTAMP(3),
    review_actor_user_id=?,cancellation_reason='expired' WHERE id=? AND local_id=?`,[f.ctx.userId,op.id,f.localId]);
  const payments=[{id:'PAY-1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',refunded_amount:'0.25',currency:'ARS'}];
  const partial=snapshot(f,op,{transactions:{payments,refunds:[{id:'REF-1',transaction_id:'PAY-1',status:'approved',amount:'0.25'}],chargebacks:[]}});
  await reconciler(f,op,async()=>partial).runCycle(0);
  let row=await state(f,op);assert.equal(row.requires_review,1);assert.equal(row.refunded_amount,'0.25');assert.equal(row.estado,'cancelado');
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  const insufficient=snapshot(f,op,{totalPaidAmount:'0.50',transactions:{payments:[{...payments[0],paid_amount:'0.50',refunded_amount:'0.50'}],
    refunds:[{id:'REF-1',transaction_id:'PAY-1',status:'approved',amount:'0.50'}],chargebacks:[]}});
  await reconciler(f,op,async()=>insufficient).runCycle(0);
  row=await state(f,op);assert.equal(row.requires_review,1);assert.equal(row.review_acknowledged_at,null);
  assert.equal(row.accredited_amount,'1.00');assert.equal(row.refunded_amount,'0.50');
  assert.equal(row.review_resolved_at,null);
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[op.id,f.localId]);
  const full=snapshot(f,op,{transactions:{payments:[{...payments[0],refunded_amount:'1.00'}],
    refunds:[{id:'REF-1',transaction_id:'PAY-1',status:'approved',amount:'0.25'},{id:'REF-2',transaction_id:'PAY-1',status:'approved',amount:'0.75'}],chargebacks:[]}});
  await reconciler(f,op,async()=>full).runCycle(0);
  row=await state(f,op);assert.equal(row.payment_state,'refunded');assert.equal(row.refunded_amount,'1.00');assert.equal(row.requires_review,0);
  assert.ok(row.review_resolved_at);assert.equal(row.review_reason,null);assert.equal(row.estado,'cancelado');assert.equal(row.cancellation_reason,'expired');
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
    assert.equal(row.requires_review,0); // Even resolving technical uncertainty does not reset the latch.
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

test('B1 money: only complete accreditation still confirms; missing financial fields after processing stay in review',async()=>{
  const c=await b1Fixture();let phase=0;
  const worker=b1Worker(c,async()=>phase===0?{}:{status:'processed',status_detail:'accredited',total_paid_amount:'1.00',transactions:{
    payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],...(phase===2?{chargebacks:[]}:{})}});
  await worker.runCycle();phase=1;await b1Due(c);await worker.runCycle();let row=await state(c.f,c.op);
  assert.equal(row.estado,'pendiente_pago');assert.equal(row.requires_review,1);assert.equal(navigation(row),'blocked');assert.equal(row.accredited_amount,'0.00');
  phase=2;await b1Due(c);await worker.runCycle();row=await state(c.f,c.op);
  assert.equal(row.estado,'activo');assert.equal(row.payment_state,'paid');assert.equal(row.accredited_amount,'1.00');
  assert.equal(row.requires_review,0);assert.equal(navigation(row),'blocked');assert.equal(row.checkout_url,null);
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
