import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'mysql2/promise';
import { FinancialCredential, type FinancialCredentialResolver } from './credentials';
import { diagnosticFacts, type AttemptKind, type AttemptPhase, type FinancialDiagnostics } from './financial.diagnostics';
import { createOrdersGateway } from './orders.gateway';
import { createOrderInspection } from './orders.inspection';

const localId=14576,bindingId=920,sellerId='3879746772',applicationId='5432318588354895';
const scope={localId,bindingId,sellerId,applicationId,environment:'production' as const};

function inspectionFixture(order:Record<string,unknown>,operationId:string,orderId:string|null){
  const attemptEvents:{attemptId:string;kind:AttemptKind;phase:AttemptPhase;facts:Record<string,unknown>}[]=[];
  const diagnostics:FinancialDiagnostics={
    start:async(_credential,kind)=>{
      const attemptId=randomUUID();
      return {id:attemptId,record:async(phase,facts)=>{attemptEvents.push({attemptId,kind,phase,facts:diagnosticFacts(facts)});}};
    },
    association:async()=>undefined,
  };
  const connection={
    query:async(sql:string)=>sql.includes('FROM pet_booking_operations o WHERE o.id=')
      ? [[{id:operationId,amount:'1.00',external_reference:operationId,order_id:orderId,
        create_admitted_at:'2026-11-30 12:00:00.000000',created:new Date(Date.now()-60_000).toISOString(),due:1}],[]]
      : [[],[]],
    beginTransaction:async()=>undefined,rollback:async()=>undefined,release:()=>undefined,
  };
  const db={getConnection:async()=>connection} as unknown as Pick<Pool,'getConnection'>;
  const credential=new FinancialCredential(localId,operationId,'reconciliation',applicationId,'production',1,bindingId,
    sellerId,1,'2099-01-01T00:00:00.000Z','fixture-only');
  const resolver={resolveForInspection:async()=>({available:true as const,credential})} as unknown as FinancialCredentialResolver;
  const gateway=createOrdersGateway(async(url,init)=>{
    assert.equal(init?.method,'GET');
    if(orderId)assert.equal(String(url),`https://api.mercadopago.com/v1/orders/${orderId}`);
    else{
      const parsed=new URL(String(url));
      assert.equal(parsed.pathname,'/v1/orders');assert.equal(parsed.searchParams.get('external_reference'),operationId);
      assert.equal(parsed.searchParams.get('offset'),'0');assert.equal(parsed.searchParams.get('limit'),'2');
    }
    return Response.json(orderId?order:{data:[order],paging:{total:'1'}});
  },5000,undefined,diagnostics);
  const inspect=createOrderInspection({db,scope,resolver,gateway});
  return {inspect,attemptEvents};
}

function providerOrder(operationId:string,orderId:string,patch:Record<string,unknown>={}){
  return {id:orderId,type:'online',user_id:sellerId,integration_data:{application_id:applicationId},
    external_reference:operationId,currency:'ARS',total_amount:'1.00',status:'created',status_detail:'created',
    checkout_url:'https://www.mercadopago.com.ar/checkout/v1/redirect?fixture=1',...patch};
}

test('inspector diagnostics: rejected transaction states are recorded without transaction IDs, amounts or personal data',async()=>{
  const operationId=randomUUID(),orderId=`ORDTST${'2'.repeat(26)}`;
  const order=providerOrder(operationId,orderId,{status:'rejected',status_detail:'rejected_by_issuer',payer:{email:'PRIVATE_EMAIL'},
    transactions:{payments:[{id:'PRIVATE_PAYMENT_ID',status:'rejected',status_detail:'cc_rejected_bad_filled_security_code',
      amount:'PRIVATE_AMOUNT',paid_amount:'PRIVATE_PAID_AMOUNT',currency:'ARS'}],refunds:[],chargebacks:[]}});
  const {inspect,attemptEvents}=inspectionFixture(order,operationId,orderId);
  assert.deepEqual(await inspect(localId,operationId),{status:'found',diagnosticAttemptId:attemptEvents[0]?.attemptId});
  const result=attemptEvents.find(event=>event.kind==='get'&&event.phase==='result')!;
  assert.deepEqual(result.facts.providerOrder,{status:'rejected',status_detail:'rejected_by_issuer'});
  assert.deepEqual(result.facts.providerTransactions,{paymentCount:1,
    payments:[{status:'rejected',status_detail:'cc_rejected_bad_filled_security_code'}],refundCount:0,refunds:[],
    chargebackCount:0,chargebacks:[],truncated:false});
  assert.deepEqual(result.facts.evidencePresence,{payments:true,refunds:true,chargebacks:true,totalPaidAmount:false});
  assert.equal(result.facts.paymentEvidenceComplete,false);
  const persisted=JSON.stringify(attemptEvents);
  for(const privateValue of ['PRIVATE_EMAIL','PRIVATE_PAYMENT_ID','PRIVATE_AMOUNT','PRIVATE_PAID_AMOUNT'])assert.ok(!persisted.includes(privateValue));
});

test('inspector diagnostics: absent transactions remain unknown counts, never verified zero',async()=>{
  const operationId=randomUUID(),orderId=`ORDTST${'3'.repeat(26)}`;
  const {inspect,attemptEvents}=inspectionFixture(providerOrder(operationId,orderId),operationId,null);
  assert.equal((await inspect(localId,operationId)).status,'found');
  const result=attemptEvents.find(event=>event.kind==='search'&&event.phase==='result')!;
  assert.deepEqual(result.facts.providerTransactions,{paymentCount:null,payments:[],refundCount:null,refunds:[],
    chargebackCount:null,chargebacks:[],truncated:false});
  assert.deepEqual(result.facts.evidencePresence,{payments:false,refunds:false,chargebacks:false,totalPaidAmount:false});
  assert.equal(result.facts.paymentEvidenceComplete,false);
});

test('diagnostic sanitizer: transaction state lists are bounded while preserving actual counts',()=>{
  const safe=diagnosticFacts({providerTransactions:{paymentCount:25,payments:Array.from({length:25},()=>({status:'rejected'})),
    refundCount:0,refunds:[],chargebackCount:0,chargebacks:[]}}).providerTransactions as {
      paymentCount:number;payments:unknown[];truncated:boolean};
  assert.equal(safe.paymentCount,25);assert.equal(safe.payments.length,20);assert.equal(safe.truncated,true);
});

test('evidence: inspector distinguishes explicit empty arrays and valid total without leaking financial values',async()=>{
  const operationId=randomUUID(),orderId=`ORDTST${'4'.repeat(26)}`;
  const {inspect,attemptEvents}=inspectionFixture(providerOrder(operationId,orderId,{total_paid_amount:'0.00',
    transactions:{payments:[],refunds:[],chargebacks:[]}}),operationId,orderId);
  assert.equal((await inspect(localId,operationId)).status,'found');
  const facts=attemptEvents.find(event=>event.phase==='result')!.facts;
  assert.equal(facts.paymentEvidenceComplete,true);
  assert.deepEqual(facts.evidencePresence,{payments:true,refunds:true,chargebacks:true,totalPaidAmount:true});
  assert.deepEqual(facts.providerTransactions,{paymentCount:0,payments:[],refundCount:0,refunds:[],chargebackCount:0,chargebacks:[],truncated:false});
  const safe=diagnosticFacts({...facts,evidencePresence:{payments:true,refunds:'PRIVATE',chargebacks:false,totalPaidAmount:true,token:'PRIVATE'},
    totalPaidAmount:'PRIVATE',paymentEvidenceComplete:'PRIVATE'});
  assert.deepEqual(safe.evidencePresence,{payments:true,chargebacks:false,totalPaidAmount:true});
  assert.equal(safe.paymentEvidenceComplete,undefined);assert.ok(!JSON.stringify(safe).includes('PRIVATE'));
});
