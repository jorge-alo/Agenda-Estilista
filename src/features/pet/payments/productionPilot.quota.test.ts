import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { PoolConnection } from 'mysql2/promise';
import { classifyPilotResolution,productionPilotQuotaAvailable,type PilotQuotaOperation } from './productionPilot.quota';
import { inspectEvidence,retainEvidence } from './orders.evidence';
import type { OrderSnapshot } from './orders.gateway';

function paid():PilotQuotaOperation{
  const id=randomUUID(),orderId=`ORD_${id}`;
  return {id,local_id:8,turn_state:'activo',amount:'1.00',currency:'ARS',application_id:'123',seller_id:'456',external_reference:id,
    create_admitted_at:'2026-12-06 10:00:00',credential_revision_used:1,cancel_idempotency_key:null,
    order_id:orderId,checkout_state:'rejected',checkout_url:null,payment_state:'paid',accredited_amount:'1.00',refunded_amount:'0.00',
    provider_status:'processed',provider_status_detail:'accredited',provider_updated_at:null,verified_at:'2026-12-06 10:01:00',
    paid_at:'2026-12-06 10:01:00',cancellation_reason:null,requires_review:0,review_reason:null,last_error_code:null,
    next_reconcile_at:null,claim_id:null,claim_action:null,claim_expires_at:null,mutation_started:1,
    financial_evidence:{order:{id:orderId,status:'processed',status_detail:'accredited',currency:'ARS',total_amount:'1.00',
      total_paid_amount:'1.00',updated_at:null},evidencePresence:{payments:true,refunds:true,chargebacks:true},initialNavigation:'blocked',
      payments:[{id:'PAY1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]}};
}
function evidence(row:PilotQuotaOperation):Record<string,unknown>{return structuredClone(row.financial_evidence) as Record<string,unknown>;}
function neverSent():PilotQuotaOperation{
  return {...paid(),turn_state:'cancelado',create_admitted_at:null,credential_revision_used:null,order_id:null,payment_state:'none',
    accredited_amount:'0.00',financial_evidence:null,provider_status:null,provider_status_detail:null,verified_at:null,paid_at:null,
    cancellation_reason:'admin',last_error_code:'PET_INTEGRATION_UNAVAILABLE',next_reconcile_at:'2026-12-06 10:02:00',mutation_started:0};
}

test('SQ resolution: complete payment, verified unpaid closure and full refund are eligible without reopening B1',()=>{
  const base=paid();assert.equal(classifyPilotResolution(base),'paid');
  const data=evidence(base),order=data.order as Record<string,unknown>;
  Object.assign(order,{status:'canceled',status_detail:'expired',total_paid_amount:'0.00'});data.payments=[];
  assert.equal(classifyPilotResolution({...base,turn_state:'cancelado',payment_state:'closed_unpaid',accredited_amount:'0.00',paid_at:null,
    provider_status:'canceled',provider_status_detail:'expired',financial_evidence:JSON.stringify(data)}),'closed_unpaid');
  const refund=evidence(base);refund.refunds=[{id:'REF1',transaction_id:'PAY1',status:'approved',amount:'1.00'}];
  assert.equal(classifyPilotResolution({...base,turn_state:'cancelado',payment_state:'refunded',refunded_amount:'1.00',financial_evidence:refund}),'refunded');
  const history={...base,review_opened_at:'2026-12-06 09:59:00',review_acknowledged_at:'2026-12-06 10:00:00',review_resolved_at:'2026-12-06 10:01:00'};
  assert.equal(classifyPilotResolution(history),'paid');assert.equal((base.financial_evidence as Record<string,unknown>).initialNavigation,'blocked');
});

test('SQ resolution: never-admitted local closure may have a residual queue but no contradictory remote authority',()=>{
  const row=neverSent();assert.equal(classifyPilotResolution(row),'never_sent');
  for(const patch of [{create_admitted_at:'2026-12-06 10:00:00'},{mutation_started:1},{credential_revision_used:1},
    {cancel_idempotency_key:randomUUID()},{order_id:'ORD_UNKNOWN'},{provider_status:'created'},{verified_at:'2026-12-06 10:00:00'},
    {paid_at:'2026-12-06 10:00:00'},{financial_evidence:{}},{accredited_amount:'0.01'},{turn_state:'pendiente_pago'},
    {checkout_state:'prepared'},{cancellation_reason:null},{last_error_code:'PET_ORDER_TIMEOUT'},{requires_review:1}]){
    assert.equal(classifyPilotResolution({...row,...patch}),'blocked',JSON.stringify(patch));
  }
});

test('SQ resolution: retained paid is blocked by any pending work, stale claim, acknowledged review or missing evidence',()=>{
  const row=paid();
  for(const patch of [{next_reconcile_at:'2000-01-01 00:00:00'},{next_reconcile_at:'2099-01-01 00:00:00'},
    {claim_id:randomUUID(),claim_action:'get',claim_expires_at:'2000-01-01 00:00:00'},
    {claim_expires_at:'2000-01-01 00:00:00'},{requires_review:1,review_reason:'UNKNOWN_PROVIDER_STATE'},
    {review_reason:'REMOTE_UNCERTAIN'},{last_error_code:'PET_ORDER_TIMEOUT'},{checkout_url:'https://www.mercadopago.com.ar/checkout'},
    {checkout_state:'uncertain'},{turn_state:'cancelado'},{verified_at:null},{paid_at:null},{cancellation_reason:'expired'},
    {accredited_amount:'0.99'},{refunded_amount:'0.01'},{payment_state:'processing'},{order_id:null},
    {financial_evidence:null},{financial_evidence:'{broken'},{financial_evidence:{...evidence(row),lastObservation:{}}}]){
    assert.equal(classifyPilotResolution({...row,...patch}),'blocked',JSON.stringify(patch));
  }
});

test('SQ resolution: coherent totals alone do not hide another pending payment, partial capture or pending refund',()=>{
  const row=paid(),original=evidence(row);
  for(const payment of [{id:'PENDING',status:'processing',amount:'1.00'},
    {id:'PARTIAL',status:'processed',status_detail:'accredited',amount:'2.00',paid_amount:'1.00'}]){
    const data=evidence(row);data.payments=payment.id==='PARTIAL'?[payment]:[...(original.payments as object[]),payment];
    assert.equal(classifyPilotResolution({...row,financial_evidence:data}),'blocked');
  }
  const pending=evidence(row);pending.refunds=[{id:'REF1',transaction_id:'PAY1',status:'pending',amount:'1.00'}];
  assert.equal(classifyPilotResolution({...row,financial_evidence:pending}),'blocked');
  const full=evidence(row);full.refunds=[{id:'REF1',transaction_id:'PAY1',status:'approved',amount:'1.00'},
    {id:'REF2',transaction_id:'PAY1',status:'pending',amount:'0.01'}];
  assert.equal(classifyPilotResolution({...row,payment_state:'refunded',refunded_amount:'1.00',turn_state:'cancelado',financial_evidence:full}),'blocked');
});

test('SQ resolution: incomplete, inconsistent, disputed or non-normalized evidence never releases eligibility',()=>{
  const row=paid();
  const changes:Array<(data:Record<string,unknown>)=>void>=[
    data=>{delete data.refunds;}, // An explicit presence bit without its list is malformed.
    data=>{data.truncated=true;},data=>{(data.order as Record<string,unknown>).id='ORD_OTHER';},
    data=>{(data.order as Record<string,unknown>).currency='USD';},data=>{(data.order as Record<string,unknown>).total_amount='2.00';},
    data=>{(data.order as Record<string,unknown>).total_paid_amount='0.50';},data=>{data.payments=[{id:'P',status:'processed',paid_amount:'PRIVATE'}];},
    data=>{data.chargebacks=[{id:'CB1',status:'closed'}];},
    data=>{data.refunds=[{id:'R',transaction_id:'PAY1',status:'approved',amount:'0.50'}];},
    data=>{data.payments=[{id:'PAY1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'},
      {id:'PAY1',status:'processed',status_detail:'accredited',amount:'2.00',paid_amount:'1.00'}];},
    data=>{data.payments=[{id:'PAY1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',token:'PRIVATE'}];},
  ];
  for(const change of changes){const data=evidence(row);change(data);assert.equal(classifyPilotResolution({...row,financial_evidence:data}),'blocked');}
  assert.equal(classifyPilotResolution({...row,provider_status:'processing'}),'blocked');
  assert.equal(classifyPilotResolution({...row,refunded_amount:'0.50'}),'blocked');
  assert.equal(classifyPilotResolution({...row,provider_updated_at:'2026-12-06T10:00:00Z'}),'blocked');
});

test('SQ review: a rejected or canceled attempt with pending detail cannot close paid or refunded exposure',()=>{
  const row=paid();
  for(const status of ['rejected','canceled','cancelled'])for(const detail of ['pending_capture','pending','in_process']){
    for(const refunded of [false,true]){
      const data=evidence(row);
      data.payments=[...(data.payments as object[]),{id:'PAY_CONTRADICTORY',status,status_detail:detail,amount:'1.00',paid_amount:'0.00'}];
      if(refunded)data.refunds=[{id:'REF1',transaction_id:'PAY1',status:'approved',amount:'1.00'}];
      assert.equal(classifyPilotResolution({...row,financial_evidence:data,
        ...(refunded?{payment_state:'refunded',refunded_amount:'1.00',turn_state:'cancelado'}:{})}),
      'blocked',`${status}/${detail}/${refunded?'refunded':'paid'}`);
    }
  }
  const resolved=evidence(row);resolved.payments=[...(resolved.payments as object[]),
    {id:'PAY_REJECTED',status:'rejected',status_detail:'cc_rejected_other_reason',amount:'1.00',paid_amount:'0.00'}];
  assert.equal(classifyPilotResolution({...row,financial_evidence:resolved}),'blocked'); // A second payment, even terminal, is not the Stage 3 proof.
});

test('P2 quota: applied credit agrees with Stage 3 across all compatible omissions',()=>{
  const row=paid();
  const before={...row,payment_state:'pending',accredited_amount:'0.00',financial_evidence:null};
  for(const hasTotal of [false,true])for(const refunds of [false,true])for(const chargebacks of [false,true]){
    const snapshot:OrderSnapshot={id:row.order_id!,sellerId:row.seller_id,applicationId:row.application_id,
      externalReference:row.id,amount:row.amount,currency:'ARS',status:'processed',statusDetail:'accredited',checkoutUrl:null,
      updatedAt:null,totalPaidAmount:hasTotal?'1.00':null,evidencePresence:{payments:true,refunds,chargebacks},
      transactions:{payments:[{id:'PAY1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]}};
    const inspected=inspectEvidence(before,snapshot);
    assert.equal(inspected.observed.credit&&!inspected.complex,true);
    const stored=retainEvidence(inspected,'credit');
    assert.equal(classifyPilotResolution({...row,financial_evidence:stored}),'paid',JSON.stringify(snapshot.evidencePresence));
    assert.equal(classifyPilotResolution({...row,financial_evidence:JSON.stringify({...JSON.parse(stored),lastObservation:{}})}),'blocked');
  }
});

test('P2 quota: a historical root proves credit on its own and retained facts can only veto',()=>{
  const row=paid(),root=evidence(row),order=root.order as Record<string,unknown>;
  delete order.total_paid_amount;
  root.evidencePresence={payments:true,refunds:false,chargebacks:false};
  delete root.refunds;delete root.chargebacks; // Also accept legacy shape with optional keys omitted.
  const classify=(financial_evidence:unknown)=>classifyPilotResolution({...row,financial_evidence});
  assert.equal(classify(root),'paid');
  assert.equal(classify({...root,knownAttempt:{id:'PAY1',status:'pending'}}),'paid'); // Same attempt progressed to credit.
  for(const facts of [{knownAttempt:{id:'OTHER'}},{knownAttempt:{id:'PAY1',status:'rejected'}},
    {knownAttempt:{id:'PAY1',status:'unknown'}},{knownAttempt:{id:'PAY1',token:'PRIVATE'}},
    {knownAttempt:{id:4}},{knownAttempt:'{"id":"PAY1"}'},{terminalOrderObserved:true},{terminalOrderObserved:'false'},
    {unappliedCredit:evidence(row)},{reviewObservation:{}},{disputeObservation:{}},{lastObservation:evidence(row)},
    {observedCounts:{payments:1}},{truncated:true}]){
    assert.equal(classify({...root,...facts}),'blocked',Object.keys(facts).join(','));
  }
  assert.equal(classify({...root,payments:[],lastObservation:evidence(row)}),'blocked');
  assert.equal(classify({...root,payments:[],knownAttempt:{id:'PAY1',status:'processed'}}),'blocked');
  const payment=(root.payments as Record<string,string>[])[0];
  assert.equal(classify({...root,payments:[{...payment,transaction_id:'NEW'}],knownAttempt:{id:'PAY1',transaction_id:'OLD'}}),'blocked');
});

test('P2 quota: malformed presence, invalid credit fields, identities and dates fail closed',()=>{
  const row=paid(),root=evidence(row),order=root.order as Record<string,unknown>,payment=(root.payments as Record<string,string>[])[0];
  for(const patch of [{evidencePresence:{payments:false,refunds:true,chargebacks:true}},
    {evidencePresence:{payments:true,refunds:'false',chargebacks:true}},
    {evidencePresence:{payments:true,refunds:false,chargebacks:true},refunds:[{}]},
    {refunds:null},{payments:[]},{payments:[JSON.stringify(payment)]},{payments:[{...payment,id:undefined}]},
    {payments:[{...payment,paid_amount:'0.99'}]},{payments:[{...payment,refunded_amount:'0.01'}]},
    {payments:[{...payment,currency:'USD'}]},{payments:[{...payment,status_detail:'pending_capture'}]},
    {payments:[payment,payment]},{order:{...order,total_paid_amount:1}},
    {order:{...order,updated_at:'not-a-date'}},{order:{...order,updated_at:'2026-12-06T10:00:00Z'}}]){
    assert.equal(classifyPilotResolution({...row,financial_evidence:{...root,...patch}}),'blocked',JSON.stringify(patch));
  }
  assert.equal(classifyPilotResolution({...row,external_reference:randomUUID()}),'blocked');
  assert.equal(classifyPilotResolution({...row,provider_status_detail:'pending_capture'}),'blocked');
  const at='2026-12-06T10:00:00.000Z',dated={...row,financial_evidence:{...root,order:{...order,updated_at:at}}};
  assert.equal(classifyPilotResolution({...dated,provider_updated_at:'2026-12-06T10:00:00.000000Z'}),'paid');
  for(const provider_updated_at of ['invalid','2026-12-06T10:00:01.000Z']){
    assert.equal(classifyPilotResolution({...dated,provider_updated_at}),'blocked');
  }
});

test('P2 quota: compatible omissions for credit never extend unpaid or refunded resolution',()=>{
  const base=paid(),order=evidence(base).order as Record<string,unknown>;
  for(const state of ['closed_unpaid','refunded'] as const){
    const unpaid=state==='closed_unpaid',root=evidence(base);
    if(unpaid){root.order={...order,status:'canceled',status_detail:'expired',total_paid_amount:'0.00'};root.payments=[];}
    else root.refunds=[{id:'REF1',transaction_id:'PAY1',status:'approved',amount:'1.00'}];
    const row={...base,turn_state:'cancelado',payment_state:state,provider_status:unpaid?'canceled':'processed',
      provider_status_detail:unpaid?'expired':'accredited',accredited_amount:unpaid?'0.00':'1.00',refunded_amount:unpaid?'0.00':'1.00'};
    assert.equal(classifyPilotResolution({...row,financial_evidence:root}),state);
    assert.equal(classifyPilotResolution({...row,financial_evidence:{...root,order:{...root.order as object,total_paid_amount:null}}}),'blocked');
    assert.equal(classifyPilotResolution({...row,financial_evidence:{...root,evidencePresence:{payments:true,refunds:true,chargebacks:false}}}),'blocked');
  }
});

test('SQ quota: malformed limits or local IDs deny before any database work',async()=>{
  const reader={query(){throw new Error('DB_FORBIDDEN');}} as unknown as Pick<PoolConnection,'query'>;
  for(const limit of [0,-1,1.5,Infinity,NaN,Number.MAX_SAFE_INTEGER+1])assert.equal(await productionPilotQuotaAvailable(reader,8,limit),false);
  assert.equal(await productionPilotQuotaAvailable(reader,0,10),false);
});
