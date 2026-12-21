import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { FinancialCredential } from './credentials';
import { buildCommercialOrderPayload, buildLocalTestOrderPayload, buildOrderPayload, buildProductionPilotOrderPayload,createOrdersGateway, orderPayloadHash, OrdersGatewayError,
  isProductionPilotOrderPayload,isAwaitingPayerObservation,hasVerifiedUnpaidEvidence,checkoutAlreadyBlocked } from './orders.gateway';
import { diagnosticFacts } from './financial.diagnostics';
import { assessOrder } from './orders.reconcile';
import { legacyCommercialPayload } from './commercialOrderPayload.test-support';

beforeEach(t => {
  if (!('mock' in t)) throw new Error('FINANCIAL_MOCK_UNAVAILABLE');
  t.mock.method(globalThis,'fetch',async()=>{throw new Error('REAL_NETWORK_FORBIDDEN');});
});
function sample() {
  const id=randomUUID(), payload=buildOrderPayload({operationId:id,amount:'12.34',frontendOrigin:'https://fixture.test',slug:'local-pet'});
  const credential=new FinancialCredential(1,id,'creation','123','test',2,3,'456',1,'2099-01-01T00:00:00.000Z','fixture-only');
  const expected={externalReference:id,amount:'12.34',payload,payloadHash:orderPayloadHash(payload)};
  const row={id:`ORD_${id}`,type:'online',user_id:'456',integration_data:{application_id:'123'},
    external_reference:id,currency:'ARS',total_amount:'12.34',status:'created',checkout_url:'https://www.mercadopago.com.ar/checkout/v1/redirect?p=1'};
  return {id,payload,credential,expected,row};
}
const code=(value:string)=>(e:unknown)=>e instanceof OrdersGatewayError&&e.code===value&&!('cause'in e);

test('commercial CREATE accepts only the new canonical bytes and sends the persisted key',async()=>{
  const f=sample(),key=randomUUID();
  const input={operationId:f.id,amount:f.expected.amount,frontendOrigin:'https://fixture.test',slug:'local-pet'};
  const payload=buildCommercialOrderPayload(input);
  const calls:{method?:string;body?:BodyInit|null;key:string|null}[]=[];
  const gateway=createOrdersGateway(async(url,init)=>{
    assert.equal(String(url),'https://api.mercadopago.com/v1/orders');
    calls.push({method:init?.method,body:init?.body,key:new Headers(init?.headers).get('x-idempotency-key')});
    return Response.json(f.row,{status:201});
  },5000,undefined,undefined,{payloadProfile:'commercial'});
  const create=(body:string,hash=orderPayloadHash(body))=>gateway.create(f.credential,{...f.expected,payload:body,payloadHash:hash},key);
  for (const body of [legacyCommercialPayload(input),f.payload,`${payload}\n`]) {
    await assert.rejects(create(body),code('PET_ORDER_INVALID_PAYLOAD'));
  }
  await assert.rejects(create(payload,orderPayloadHash(legacyCommercialPayload(input))),code('PET_ORDER_INVALID_PAYLOAD'));
  assert.deepEqual(calls,[]);
  assert.equal((await create(payload)).id,f.row.id);
  assert.deepEqual(calls,[{method:'POST',body:payload,key}]);
});

test('experimental balance: only strict HTTP 200 catalogue absence produces an auditable exception',async()=>{
  const f=sample(),balance={id:'account_money',type:'account_money'} as const;
  const credential=new FinancialCredential(8,f.id,'creation','123','production',2,1,'456',1,'2099-01-01T00:00:00.000Z','fixture-only');
  const card={id:'visa',payment_type_id:'credit_card',status:'active',name:'PRIVATE_SENTINEL'};
  const listed={id:'account_money',payment_type_id:'account_money',status:'active',min_allowed_amount:1,max_allowed_amount:100};
  let result:Record<string,unknown>={};
  const attempt={id:randomUUID(),record:async(phase:string,facts:Record<string,unknown>)=>{if(phase==='result')result=diagnosticFacts(facts);}};
  const read=(response:Response,allow=true,cred=credential,amount='100.00')=>createOrdersGateway(async()=>response)
    .readPaymentMethod(cred,balance,amount,attempt,allow);
  await read(Response.json([card]));
  assert.equal(result.catalogueConclusion,'not_verified_absent');assert.equal(result.catalogueDecision,'experimental_absence_allowed');
  assert.equal(result.httpStatus,200);assert.equal(result.methodActive,undefined);assert.equal(result.amountWithinLimits,undefined);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
  const malformed=Buffer.from(JSON.stringify([card]));
  malformed[malformed.indexOf('PRIVATE_SENTINEL')]=0xff;
  await assert.rejects(read(new Response(malformed,{headers:{'Content-Type':'application/json'}})),code('PET_ORDER_INVALID_RESPONSE'));
  assert.equal(result.catalogueDecision,undefined);
  await assert.rejects(read(Response.json([{...card,min_allowed_amount:'10.01',max_allowed_amount:10}])),code('PET_ORDER_INVALID_RESPONSE'));
  assert.equal(result.catalogueDecision,undefined);
  await read(Response.json([card,listed]));assert.equal(result.methodActive,true);assert.equal(result.amountWithinLimits,true);
  assert.equal(result.catalogueDecision,undefined);
  await read(Response.json([card,card]));
  assert.equal(result.catalogueDecision,'experimental_absence_allowed');
  for(const body of [[],{},[null],[card,{id:'broken'}],[card,{...card,status:'deactive'}],[{...card,settings:'invalid'}],
    [{...card,not_allowed_types:['account_money']}],[{...card,settings:[{not_allowed_types:['account_money']}]}],
    [{...card,payment_type_id:'account_money'}],[{...card,id:'Account_Money'}],
    [listed,listed],[{...listed,payment_type_id:'credit_card'}],[{...listed,status:'inactive'}],
    [{...listed,max_allowed_amount:99}],[{...listed,min_allowed_amount:null}]]){
    await assert.rejects(read(Response.json(body)),code('PET_ORDER_INVALID_RESPONSE'));assert.equal(result.catalogueDecision,undefined);
  }
  for(const status of [201,206,400,401,403,429,500]){
    await assert.rejects(read(Response.json([card],{status})));assert.equal(result.catalogueDecision,undefined);
  }
  await assert.rejects(read(Response.json([card]),false));
  await assert.rejects(read(Response.json([card]),true,f.credential));
  await assert.rejects(read(Response.json([card]),true,credential,'99.99'));
  await assert.rejects(read(new Response('{',{headers:{'Content-Type':'application/json'}})));
  await assert.rejects(read(new Response(JSON.stringify([card]))));
  await assert.rejects(createOrdersGateway(async()=>new Promise<Response>(()=>{}),10)
    .readPaymentMethod(credential,balance,'100.00',attempt,true),code('PET_ORDER_TIMEOUT'));
});

test('experimental balance: verified GET observes credited payments only and keeps raw methods out of snapshots',async()=>{
  const f=sample(),credential=new FinancialCredential(8,f.id,'reconciliation','123','production',2,1,'456',1,
    '2099-01-01T00:00:00.000Z','fixture-only');
  const paid={id:'PAY1',status:'processed',status_detail:'accredited',amount:'12.34',paid_amount:'12.34'};
  const balance={id:'account_money',type:'account_money',token:'PRIVATE_SENTINEL'},card={id:'visa',type:'credit_card'};
  for(const [payments,expected] of [[[{...paid,payment_method:balance},{id:'PAY2',status:'rejected',payment_method:card}],'account_money'],
    [[{...paid,payment_method:card}],'other'],[[paid],'indeterminate'],[[{...paid,payment_method:JSON.stringify(balance)}],'indeterminate'],
    [[{...paid,payment_method:{...balance,type:'wallet'}}],'indeterminate'],
    [[{...paid,payment_method:balance},{...paid,id:'PAY2',payment_method:card}],'indeterminate'],
    [[{...paid,payment_method:balance},{id:'PAY2',status:'canceled',status_detail:'pending_capture'}],'indeterminate']] as const){
    const gateway=createOrdersGateway(async()=>Response.json({...f.row,transactions:{payments,refunds:[],chargebacks:[]}}),
      5000,undefined,undefined,{observeAccreditedMethod:true});
    const snapshot=await gateway.get(credential,f.expected,f.row.id);
    assert.equal(snapshot.observedPaymentMethod,expected);assert.ok(!JSON.stringify(snapshot).includes('PRIVATE_SENTINEL'));
  }
  const foreign=createOrdersGateway(async()=>Response.json({...f.row,user_id:'777'}),5000,undefined,undefined,{observeAccreditedMethod:true});
  await assert.rejects(foreign.get(credential,f.expected,f.row.id),code('PET_ORDER_IDENTITY_MISMATCH'));
});

test('experimental balance: an additional attempt must be coherently terminal and unpaid to confirm balance',async t=>{
  const f=sample(),credential=new FinancialCredential(8,f.id,'reconciliation','123','production',2,1,'456',1,
    '2099-01-01T00:00:00.000Z','fixture-only');
  const cases=[
    ['rejection without optional detail',{status:'rejected'},'account_money'],
    ['issuer rejection',{status:'rejected',status_detail:'rejected_by_issuer',paid_amount:'0.00'},'account_money'],
    ['known card rejection',{status:'rejected',status_detail:'cc_rejected_bad_filled_security_code'},'account_money'],
    ['cancellation',{status:'canceled',status_detail:'cancelled',refunded_amount:'0'},'account_money'],
    ['expiration',{status:'cancelled',status_detail:'expired'},'account_money'],
    ['rejected but accredited',{status:'rejected',status_detail:'accredited',paid_amount:'0.00'},'indeterminate'],
    ['rejected but awaiting capture',{status:'rejected',status_detail:'waiting_capture',paid_amount:'0.00'},'indeterminate'],
    ['canceled but pending capture',{status:'canceled',status_detail:'pending_capture'},'indeterminate'],
    ['canceled but under review',{status:'cancelled',status_detail:'pending_review_manual'},'indeterminate'],
    ['canceled but refunded',{status:'canceled',status_detail:'refunded'},'indeterminate'],
    ['canceled with rejection detail',{status:'cancelled',status_detail:'rejected_by_issuer'},'indeterminate'],
    ['unknown explicit detail',{status:'rejected',status_detail:'new_provider_state'},'indeterminate'],
    ['unknown rejection code',{status:'rejected',status_detail:'cc_rejected_new_reason'},'indeterminate'],
    ['unknown status',{status:'new_provider_state',status_detail:'rejected_by_issuer'},'indeterminate'],
    ['rejected with money paid',{status:'rejected',status_detail:'rejected_by_issuer',paid_amount:'0.01'},'indeterminate'],
    ['canceled with money refunded',{status:'canceled',status_detail:'canceled',refunded_amount:'0.01'},'indeterminate'],
  ] as const;
  for(const [name,attempt,expected] of cases)await t.test(name,async()=>{
    const gateway=createOrdersGateway(async()=>Response.json({...f.row,status:'processed',status_detail:'accredited',
      total_paid_amount:'12.34',transactions:{payments:[
        {id:'PAY1',status:'processed',status_detail:'accredited',amount:'12.34',paid_amount:'12.34',
          payment_method:{id:'account_money',type:'account_money'}},
        {id:'PAY2',...attempt,payment_method:{id:'visa',type:'credit_card'}},
      ],refunds:[],chargebacks:[]}}),5000,undefined,undefined,{observeAccreditedMethod:true});
    const snapshot=await gateway.get(credential,f.expected,f.row.id);
    assert.equal(snapshot.observedPaymentMethod,expected);
    // The two reported contradictions affect attribution only, not monetary assessment.
    if('status_detail'in attempt&&(attempt.status_detail==='accredited'||attempt.status_detail==='waiting_capture')){
      const assessment=assessOrder(snapshot,f.expected.amount);
      assert.equal(assessment.paymentState,'paid');assert.equal(assessment.accredited,1234n);
      assert.equal(assessment.review,null);assert.equal(assessment.open,false);
    }
  });
});

test('Orders: exact canonical bytes/key, URLs without identity and deferred-method restriction; no SDK retry or raw payer output',async()=>{
  const f=sample(), key=randomUUID(); let calls=0;
  const gateway=createOrdersGateway(async(input,init)=>{
    calls++; assert.equal(String(input),'https://api.mercadopago.com/v1/orders'); assert.equal(init?.method,'POST');
    assert.equal(init?.body,f.payload); assert.equal(new Headers(init?.headers).get('X-Idempotency-Key'),key);
    assert.equal(init?.redirect,'error'); assert.equal(init?.credentials,'omit');
    const payload=JSON.parse(String(init?.body));
    assert.equal(payload.marketplace_fee,undefined); assert.equal(payload.expiration_time,'PT15M');
    assert.ok(payload.config.payment_method.not_allowed_types.includes('ticket'));
    assert.ok(payload.config.payment_method.not_allowed_types.includes('bank_transfer'));
    assert.equal(payload.config.payment_method.not_allowed_types.length,6);
    assert.equal(payload.config.online.retries.allowed,false);
    for(const kind of ['success_url','failure_url','pending_url']){
      const url=new URL(payload.config.online[kind]); assert.equal(url.origin,'https://fixture.test');
      assert.deepEqual([...url.searchParams.keys()],['pet_operation']); assert.equal(url.searchParams.get('pet_operation'),f.id);
    }
    return Response.json({...f.row,payer:{email:'PRIVATE_SENTINEL'},client_token:'PRIVATE_SENTINEL'});
  });
  const result=await gateway.create(f.credential,f.expected,key);
  assert.equal(calls,1); assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
});

test('Orders: E2 ticket-only payload is canonical only with local-test gateway capability',async()=>{
  const f=sample(),payload=buildLocalTestOrderPayload({operationId:f.id,amount:'12.34',frontendOrigin:'https://fixture.test',slug:'local-pet'});
  const expected={...f.expected,payload,payloadHash:orderPayloadHash(payload)};
  assert.deepEqual(JSON.parse(payload).config.payment_method.not_allowed_types,['ticket']);
  let calls=0;
  const denied=createOrdersGateway(async()=>{calls++;return Response.json(f.row);});
  await assert.rejects(denied.create(f.credential,expected,randomUUID()),code('PET_ORDER_INVALID_PAYLOAD'));
  assert.equal(calls,0);
  const allowed=createOrdersGateway(async(_input,init)=>{
    calls++; assert.equal(init?.body,payload); return Response.json(f.row);
  },5000,undefined,undefined,{allowLocalTestPayload:true});
  await allowed.create(f.credential,expected,randomUUID());
  assert.equal(calls,1);
});

test('Orders: tampered payload/hash, fee or different origin operation rejected before HTTP',async()=>{
  const f=sample(); let calls=0; const gateway=createOrdersGateway(async()=>{calls++;return Response.json(f.row);});
  await assert.rejects(gateway.create(f.credential,{...f.expected,payload:f.payload+' '},randomUUID()),code('PET_ORDER_INVALID_PAYLOAD'));
  const altered=JSON.stringify({...JSON.parse(f.payload),marketplace_fee:'1.00'});
  await assert.rejects(gateway.create(f.credential,{...f.expected,payload:altered,payloadHash:orderPayloadHash(altered)},randomUUID()),code('PET_ORDER_INVALID_PAYLOAD'));
  await assert.rejects(gateway.create(f.credential,{...f.expected,externalReference:randomUUID()},randomUUID()),code('PET_ORDER_INVALID_PAYLOAD'));
  assert.equal(calls,0);
});

test('Orders: receiver/app/reference/currency/amount/id mismatches and unsafe checkout fail closed',async()=>{
  const f=sample();
  for(const patch of [{user_id:'999'},{integration_data:{application_id:'999'}},{external_reference:randomUUID()},
    {currency:'BRL'},{total_amount:'12.35'},{id:'../escape'},{checkout_url:'http://www.mercadopago.com.ar/x'},
    {checkout_url:'https://www.mercadopago.com.ar.evil.test/x'},{checkout_url:'INVALID_PRIVATE_URL'}]){
    const gateway=createOrdersGateway(async()=>Response.json({...f.row,...patch}));
    await assert.rejects(gateway.create(f.credential,f.expected,randomUUID()),e=>e instanceof OrdersGatewayError&&!('cause'in e)&&!e.message.includes('INVALID_PRIVATE_URL'));
  }
});

test('Orders: timeout even for uncooperative fetch/body, redirect/network errors and oversized body are sanitized without retry',async()=>{
  const f=sample(); let calls=0;
  const timeout=createOrdersGateway(async()=>{calls++;return new Promise<Response>(()=>undefined);},10);
  await assert.rejects(timeout.create(f.credential,f.expected,randomUUID()),code('PET_ORDER_TIMEOUT')); assert.equal(calls,1);
  const stalled=createOrdersGateway(async()=>new Response(new ReadableStream({start(){}})),10);
  await assert.rejects(stalled.create(f.credential,f.expected,randomUUID()),code('PET_ORDER_TIMEOUT'));
  const thrown=createOrdersGateway(async()=>{throw new Error('PRIVATE_TRANSPORT_SENTINEL');});
  await assert.rejects(thrown.create(f.credential,f.expected,randomUUID()),code('PET_ORDER_UNAVAILABLE'));
  const large=createOrdersGateway(async()=>new Response(' '.repeat(65537)));
  await assert.rejects(large.create(f.credential,f.expected,randomUUID()),code('PET_ORDER_INVALID_RESPONSE'));
});

test('Orders: 404/409/429 remain inconclusive, preserve Retry-After, and never POST again',async()=>{
  const f=sample();
  for(const [status,error] of [[404,'PET_ORDER_NOT_FOUND'],[409,'PET_ORDER_CONFLICT'],[429,'PET_ORDER_UNAVAILABLE']] as const){
    let calls=0; const gateway=createOrdersGateway(async()=>{calls++;return new Response('PRIVATE_ERROR',{status,headers:{'Retry-After':'120'}});});
    await assert.rejects(gateway.create(f.credential,f.expected,randomUUID()),e=>code(error)(e)&&e instanceof OrdersGatewayError&&e.retryAfterMs===120000);
    assert.equal(calls,1);
  }
});

test('Orders: bounded search treats zero as inconclusive and multiple as ambiguous; only unique matching resource associates',async()=>{
  const f=sample();
  for(const [total,data,kind] of [['0',[],'inconclusive_empty'],['2',[f.row,f.row],'ambiguous'],['1',[f.row],'found']] as const){
    const gateway=createOrdersGateway(async input=>{
      const url=new URL(String(input)); assert.equal(url.searchParams.get('limit'),'2');assert.equal(url.searchParams.get('offset'),'0');
      assert.equal(url.searchParams.has('page'),false);assert.equal(url.searchParams.has('page_size'),false);
      assert.equal(url.searchParams.get('external_reference'),f.id); return Response.json({data,paging:{total}});
    });
    assert.equal((await gateway.search(f.credential,f.expected,'2026-11-27T00:00:00.000Z','2026-11-28T00:00:00.000Z')).kind,kind);
  }
});

test('Orders: cancellation validates original Order BEFORE POST and preserves its supplied persisted key',async()=>{
  const f=sample(),key=randomUUID(),calls:string[]=[];
  const gateway=createOrdersGateway(async(input,init)=>{
    calls.push(String(init?.method));
    if(init?.method==='POST'){assert.ok(String(input).endsWith('/cancel'));assert.equal(new Headers(init.headers).get('X-Idempotency-Key'),key);}
    return Response.json({...f.row,total_paid_amount:'0.00',transactions:{payments:[],refunds:[],chargebacks:[]}});
  });
  const cancel=gateway.cancel;
  await cancel(f.credential,f.expected,f.row.id,key); assert.deepEqual(calls,['GET','POST']);
  let foreignPosts=0;
  const foreign=createOrdersGateway(async(_input,init)=>{
    if(init?.method==='POST')foreignPosts++;
    return Response.json({...f.row,external_reference:randomUUID()});
  });
  await assert.rejects(foreign.cancel(f.credential,f.expected,f.row.id,key),code('PET_ORDER_IDENTITY_MISMATCH'));
  assert.equal(foreignPosts,0);
  let processedPosts=0;
  const processed=createOrdersGateway(async(_input,init)=>{
    if(init?.method==='POST')processedPosts++;
    return Response.json({...f.row,status:'processed',status_detail:'accredited',
      transactions:{payments:[{id:'PAY1',status:'processed',status_detail:'accredited',amount:'12.34',paid_amount:'12.34'}]}});
  });
  const noOp=await processed.cancel(f.credential,f.expected,f.row.id,key);
  assert.equal(noOp.status,'processed');assert.equal(processedPosts,0);
});

const emptyTransactions={payments:[],refunds:[],chargebacks:[]};
for(const [name,patch,presence,total] of [
  ['all absent',{}, {payments:false,refunds:false,chargebacks:false},null],
  ['null container',{transactions:null,total_paid_amount:null},{payments:false,refunds:false,chargebacks:false},null],
  ['missing payments',{total_paid_amount:'0.00',transactions:{refunds:[],chargebacks:[]}}, {payments:false,refunds:true,chargebacks:true},'0.00'],
  ['missing refunds',{total_paid_amount:'0.00',transactions:{payments:[],chargebacks:[]}}, {payments:true,refunds:false,chargebacks:true},'0.00'],
  ['null chargebacks',{total_paid_amount:'0.00',transactions:{payments:[],refunds:[],chargebacks:null}}, {payments:true,refunds:true,chargebacks:false},'0.00'],
  ['missing total',{transactions:emptyTransactions},{payments:true,refunds:true,chargebacks:true},null],
  ['explicit zero',{total_paid_amount:'0',transactions:emptyTransactions},{payments:true,refunds:true,chargebacks:true},'0'],
] as const){
  test(`evidence: parser preserves ${name} independently of verified identity`,async()=>{
    const f=sample(),gateway=createOrdersGateway(async()=>Response.json({...f.row,...patch}));
    const result=await gateway.get(f.credential,f.expected,f.row.id);
    assert.equal(result.id,f.row.id);assert.equal(result.totalPaidAmount,total);assert.deepEqual(result.evidencePresence,presence);
    // Creation may retain the same partial identity; it never claims money.
    if(name==='all absent')assert.equal((await gateway.create(f.credential,f.expected,randomUUID())).id,f.row.id);
  });
}

for(const [name,patch] of [
  ['numeric total',{total_paid_amount:0}],['malformed total',{total_paid_amount:'not-money'}],
  ['negative total',{total_paid_amount:'-1.00'}],['container array',{transactions:[]}],
  ['array object',{transactions:{payments:{}}}],['array scalar',{transactions:{refunds:'unknown'}}],
] as const){
  test(`evidence: parser rejects ${name} instead of synthesizing zero`,async()=>{
    const f=sample(),gateway=createOrdersGateway(async()=>Response.json({...f.row,...patch}));
    await assert.rejects(gateway.get(f.credential,f.expected,f.row.id),code('PET_ORDER_INVALID_RESPONSE'));
  });
}

test('evidence: cancellation requires explicit complete zero, including absence of other financial activity',async()=>{
  const f=sample();
  for(const patch of [{},{total_paid_amount:'0.00'}, {transactions:emptyTransactions},
    {total_paid_amount:'0.00',transactions:{payments:[],refunds:[]}},
    {total_paid_amount:'1.00',transactions:emptyTransactions},
    {total_paid_amount:'0.00',transactions:{...emptyTransactions,payments:[{id:'P',status:'rejected'}]}},
    {total_paid_amount:'0.00',transactions:{...emptyTransactions,refunds:[{id:'R',status:'approved'}]}},
    {total_paid_amount:'0.00',transactions:{...emptyTransactions,chargebacks:[{id:'C',status:'opened'}]}}]){
    const methods:string[]=[];
    const gateway=createOrdersGateway(async(_url,init)=>{methods.push(String(init?.method));return Response.json({...f.row,...patch});});
    await gateway.cancel(f.credential,f.expected,f.row.id,randomUUID());assert.deepEqual(methods,['GET']);
  }
});

test('evidence: cancellation response can remain incomplete without being fabricated into unpaid proof',async()=>{
  const f=sample(),key=randomUUID(),methods:string[]=[];
  const gateway=createOrdersGateway(async(_url,init)=>{
    methods.push(String(init?.method));
    if(init?.method==='POST'){
      assert.equal(new Headers(init.headers).get('X-Idempotency-Key'),key);
      return Response.json({...f.row,status:'canceled',status_detail:'expired'});
    }
    return Response.json({...f.row,total_paid_amount:'0.00',transactions:emptyTransactions});
  });
  const result=await gateway.cancel(f.credential,f.expected,f.row.id,key);
  assert.deepEqual(methods,['GET','POST']);assert.equal(result.status,'canceled');
  assert.equal(result.totalPaidAmount,null);assert.equal(result.evidencePresence.payments,false);
});

test('B1 payload: exact productive canonical form is distinct, immutable and closed in the default gateway',async()=>{
  const f=sample(),input={operationId:f.id,amount:'12.34',frontendOrigin:'https://fixture.test',slug:'pelu2'};
  const payload=buildProductionPilotOrderPayload(input),expected={...f.expected,payload,payloadHash:orderPayloadHash(payload)};
  const body=JSON.parse(payload);
  assert.equal(body.type,'online');assert.equal(body.processing_mode,'manual');assert.equal(body.capture_mode,'automatic');
  assert.equal(body.expiration_time,'PT15M');assert.equal(body.currency,undefined);assert.equal(body.payer,undefined);assert.equal(body.marketplace_fee,undefined);
  assert.equal(body.total_amount,'12.34');assert.deepEqual(body.items,[{title:'Seña de reserva PET',quantity:1,unit_price:'12.34'}]);
  assert.deepEqual(body.config.payment_method,{max_installments:1,not_allowed_types:['ticket']});assert.equal(body.config.online.retries.allowed,false);
  for(const name of ['success_url','failure_url','pending_url'])assert.equal(body.config.online[name],`https://fixture.test/pelu2?pet_operation=${f.id}`);
  assert.equal(isProductionPilotOrderPayload(expected),true);assert.equal(payload,buildProductionPilotOrderPayload(input));
  for(const candidate of [payload+' ',JSON.stringify({...body,marketplace_fee:'1.00'}),JSON.stringify({...body,capture_mode:'automatic_async'}),
    buildLocalTestOrderPayload(input),buildOrderPayload(input)]){
    assert.equal(isProductionPilotOrderPayload({...expected,payload:candidate,payloadHash:orderPayloadHash(candidate)}),false);
  }
  assert.throws(()=>buildProductionPilotOrderPayload({...input,slug:'another-local'}));
  let requests=0;const forbidden=createOrdersGateway(async()=>{requests++;return Response.json(f.row);});
  await assert.rejects(forbidden.create(f.credential,expected,randomUUID()),code('PET_ORDER_INVALID_PAYLOAD'));assert.equal(requests,0);
  const selected=createOrdersGateway(async(_url,init)=>{requests++;assert.equal(init?.body,payload);return Response.json({...f.row,
    status_detail:'created',processing_mode:'manual',capture_mode:'automatic'});},5000,undefined,undefined,{payloadProfile:'production_pilot'});
  assert.equal(isAwaitingPayerObservation(await selected.create(f.credential,expected,randomUUID())),true);assert.equal(requests,1);
  await assert.rejects(selected.create(f.credential,f.expected,randomUUID()),code('PET_ORDER_INVALID_PAYLOAD'));assert.equal(requests,1);
});

test('B1 observation: created can await buyer without detail, modes or full evidence',async()=>{
  const f=sample(),base={...f.row,status_detail:undefined,processing_mode:undefined,capture_mode:undefined};
  for(const patch of [{},{marketplace_fee:null},{marketplace_fee:'0.00'},{marketplace_fee:0},
    {status_detail:null,capture_mode:'automatic_async'},
    {transactions:{adjustments:[]},future_field:'PRIVATE_SENTINEL',config:'PRIVATE_SENTINEL'},
    {transactions:null,total_paid_amount:null},{total_paid_amount:'0.00'},
    {total_paid_amount:'0.00',transactions:{payments:[],refunds:[],chargebacks:[]}}]){
    const snapshot=await createOrdersGateway(async()=>Response.json({...base,...patch})).get(f.credential,f.expected,f.row.id);
    assert.equal(isAwaitingPayerObservation(snapshot),true);
    assert.ok(!JSON.stringify(snapshot).includes('PRIVATE_SENTINEL'));
    if(!('total_paid_amount'in patch)||!patch.transactions)assert.equal(hasVerifiedUnpaidEvidence(snapshot),false);
  }
  // GET need not repeat the creation URL; the stored, validated URL remains the receipt's authority.
  const noUrl=await createOrdersGateway(async()=>Response.json({...base,checkout_url:undefined})).get(f.credential,f.expected,f.row.id);
  assert.equal(noUrl.checkoutUrl,null);assert.equal(isAwaitingPayerObservation(noUrl),true);
});

test('B1 rework: explicit nonzero marketplace fee denies navigation without changing unpaid evidence checks',async()=>{
  const f=sample();
  for(const fee of ['0.01',0.01,'1.00']){
    const snapshot=await createOrdersGateway(async()=>Response.json({...f.row,marketplace_fee:fee,
      total_paid_amount:'0.00',transactions:{payments:[],refunds:[],chargebacks:[]}})).get(f.credential,f.expected,f.row.id);
    assert.equal(isAwaitingPayerObservation(snapshot),false);
    assert.equal(hasVerifiedUnpaidEvidence(snapshot),true);
  }
  await assert.rejects(createOrdersGateway(async()=>Response.json({...f.row,marketplace_fee:'not_an_amount'})).get(f.credential,f.expected,f.row.id),code('PET_ORDER_INVALID_RESPONSE'));
});

for(const [name,patch] of [
  ['other state',{status:'processing'}],
  ['other detail',{status_detail:'accredited'}],['positive total',{total_paid_amount:'0.01'}],
  ['payment activity',{transactions:{payments:[{id:'p1',status:'created',amount:'12.34'}]}}],
  ['refund activity',{transactions:{refunds:[{id:'r1',amount:'0.01'}]}}],['chargeback activity',{transactions:{chargebacks:[{id:'c1'}]}}],
] as const){
  test(`B1 observation: ${name} cannot authorize initial navigation`,async()=>{
    const f=sample(),parsed=await createOrdersGateway(async()=>Response.json({...f.row,status_detail:'created',
      processing_mode:'manual',capture_mode:'automatic',...patch})).get(f.credential,f.expected,f.row.id);
    assert.equal(isAwaitingPayerObservation(parsed),false);assert.ok(!JSON.stringify(parsed).includes('PRIVATE_SENTINEL'));
  });
}

test('B1 history: only a historical block or verified activity closes navigation',()=>{
  const row={checkout_state:'ready',financial_evidence:null as unknown,provider_status:null as string|null,provider_status_detail:null as string|null,
    payment_state:'none',accredited_amount:'0.00',refunded_amount:'0.00',requires_review:0,review_reason:null as string|null};
  assert.equal(checkoutAlreadyBlocked(row),false);
  assert.equal(checkoutAlreadyBlocked({...row,requires_review:1} as typeof row),false);
  for(const patch of [{payment_state:'processing'},{accredited_amount:'0.01'},{refunded_amount:'0.01'},
    {paid_at:new Date()},{provider_status:'processing'},{checkout_state:'rejected'},
    {financial_evidence:{initialNavigation:'blocked'}}]){
    assert.equal(checkoutAlreadyBlocked({...row,...patch}),true);
  }
});

test('B1 diagnostics: only bounded navigation/mode metadata survives, never payer, credentials or raw unknown values',async()=>{
  const f=sample();let result:Record<string,unknown>={};
  const gateway=createOrdersGateway(async()=>Response.json({...f.row,status_detail:'created',processing_mode:'manual',capture_mode:'automatic',
    payer:{email:'PRIVATE_SENTINEL'},client_token:'PRIVATE_SENTINEL'}),5000,undefined,{
    start:async()=>({id:randomUUID(),record:async(phase,facts)=>{if(phase==='result')result=diagnosticFacts(facts);}}),association:async()=>undefined,
  });
  await gateway.get(f.credential,f.expected,f.row.id);
  assert.equal(result.initialNavigationCandidate,true);assert.equal(result.paymentEvidenceComplete,false);
  assert.equal(result.processingMode,'manual');assert.equal(result.captureMode,'automatic');assert.equal(result.initialShapeKnown,undefined);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
  const unsafe=diagnosticFacts({initialNavigationCandidate:'PRIVATE_SENTINEL',initialShapeKnown:'PRIVATE_SENTINEL',
    processingMode:'PRIVATE_SENTINEL',captureMode:'PRIVATE_SENTINEL',authorization:'PRIVATE_SENTINEL'});
  assert.deepEqual(unsafe,{});
  assert.deepEqual(diagnosticFacts({processingMode:Object.create(null),captureMode:{toString:'PRIVATE_SENTINEL'}}),{});
});

test('B2 metadata: fixed GET validates the chosen id/type/range, never exports the catalogue or raw data',async()=>{
  const f=sample();let calls=0,result:Record<string,unknown>={};
  const attempt={id:randomUUID(),record:async(phase:string,facts:Record<string,unknown>)=>{if(phase==='result')result=diagnosticFacts(facts);}};
  const gateway=createOrdersGateway(async(url,init)=>{calls++;assert.equal(String(url),'https://api.mercadopago.com/v1/payment_methods');
    assert.equal(init?.method,'GET');assert.equal(init?.body,undefined);assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('X-Idempotency-Key'),null);
    return Response.json([{id:'other',payment_type_id:'debit_card',status:'active',min_allowed_amount:0,max_allowed_amount:999},
      {id:'visa',payment_type_id:'credit_card',status:'active',min_allowed_amount:0.5,max_allowed_amount:'12.34',token:'PRIVATE_SENTINEL'}]);});
  assert.equal(await gateway.readPaymentMethod(f.credential,{id:'visa',type:'credit_card'},'12.34',attempt),undefined);
  assert.equal(calls,1);assert.equal(result.methodActive,true);assert.equal(result.amountWithinLimits,true);
  assert.equal(result.selectedMethodId,'visa');assert.equal(result.selectedMethodType,'credit_card');assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
  const large=createOrdersGateway(async()=>Response.json([{id:'visa',payment_type_id:'credit_card',status:'active',min_allowed_amount:'0.50',max_allowed_amount:1000000000}]));
  await large.readPaymentMethod(f.credential,{id:'visa',type:'credit_card'},'12.34',{id:randomUUID(),record:async()=>undefined});
});
for(const [name,chosen] of [
  ['missing',null],['wrong type',{payment_type_id:'debit_card'}],['inactive',{status:'inactive'}],
  ['below minimum',{min_allowed_amount:13}],['above maximum',{max_allowed_amount:12}],['unknown minimum',{min_allowed_amount:null}],
  ['invalid limit',{max_allowed_amount:'PRIVATE_SENTINEL'}],['reversed limits',{min_allowed_amount:30,max_allowed_amount:20}],
] as const){
  test(`B2 metadata: ${name} chosen method is denied even when another method is usable`,async()=>{
    const f=sample();let calls=0;
    const selected={id:'visa',payment_type_id:'credit_card',status:'active',min_allowed_amount:0,max_allowed_amount:100,...chosen};
    const gateway=createOrdersGateway(async()=>{calls++;return Response.json([
      {id:'master',payment_type_id:'credit_card',status:'active',min_allowed_amount:0,max_allowed_amount:100},...(chosen===null?[]:[selected])]);});
    await assert.rejects(gateway.readPaymentMethod(f.credential,{id:'visa',type:'credit_card'},'12.34',{id:randomUUID(),record:async()=>undefined}),code('PET_ORDER_INVALID_RESPONSE'));
    assert.equal(calls,1);
  });
}
test('B2 metadata: duplicate method, malformed catalogue and HTTP errors fail closed with no retry or Order POST',async()=>{
  const f=sample(),method={id:'visa',type:'credit_card' as const},entry={id:'visa',payment_type_id:'credit_card',status:'active',min_allowed_amount:0,max_allowed_amount:100};
  for(const body of [[entry,entry],{data:[entry]}]){
    let calls=0;const gateway=createOrdersGateway(async()=>{calls++;return Response.json(body);});
    await assert.rejects(gateway.readPaymentMethod(f.credential,method,'12.34',{id:randomUUID(),record:async()=>undefined}),code('PET_ORDER_INVALID_RESPONSE'));
    assert.equal(calls,1);
  }
  let calls=0;const failed=createOrdersGateway(async()=>{calls++;return new Response('PRIVATE_SENTINEL',{status:503});});
  await assert.rejects(failed.readPaymentMethod(f.credential,method,'12.34',{id:randomUUID(),record:async()=>undefined}),code('PET_ORDER_UNAVAILABLE'));assert.equal(calls,1);
});

test('account money metadata: exact balance tuple is audited without returning raw catalogue or changing the payload',async()=>{
  const f=sample();let calls=0,result:Record<string,unknown>={};
  const payload=buildProductionPilotOrderPayload({operationId:f.id,amount:'12.34',frontendOrigin:'https://fixture.test',slug:'pelu2'});
  const hash=orderPayloadHash(payload);
  const gateway=createOrdersGateway(async(url,init)=>{
    calls++;assert.equal(String(url),'https://api.mercadopago.com/v1/payment_methods');assert.equal(init?.method,'GET');assert.equal(init.body,undefined);
    return Response.json([{id:'account_money',payment_type_id:'account_money',status:'active',min_allowed_amount:'0.50',max_allowed_amount:1000,
      access_token:'PRIVATE_SENTINEL',payer:{balance:'PRIVATE_SENTINEL'}}]);
  });
  const outcome=await gateway.readPaymentMethod(f.credential,{id:'account_money',type:'account_money'},'12.34',{
    id:randomUUID(),record:async(phase,facts)=>{if(phase==='result')result=diagnosticFacts(facts);}});
  assert.equal(outcome,undefined);assert.equal(calls,1);assert.equal(result.outcome,'parsed');assert.equal(result.methodActive,true);
  assert.equal(result.amountWithinLimits,true);assert.equal(result.selectedMethodId,'account_money');assert.equal(result.selectedMethodType,'account_money');
  assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));
  assert.equal(payload,buildProductionPilotOrderPayload({operationId:f.id,amount:'12.34',frontendOrigin:'https://fixture.test',slug:'pelu2'}));
  assert.ok(hash.equals(orderPayloadHash(payload)));const body=JSON.parse(payload);
  assert.deepEqual(body.config.payment_method,{max_installments:1,not_allowed_types:['ticket']});
  assert.equal(body.capture_mode,'automatic');assert.equal(body.payer,undefined);assert.equal(body.transactions,undefined);
});

test('commercial access rejection: only an exact Orders 401 invalid token blocks the observed revision',async()=>{
  const f=sample();
  const cases:[string,()=>Promise<Response>,boolean,string][]=[
    ['invalid_token',async()=>Response.json({error:'invalid_token'},{status:401}),true,'PET_ORDER_UNAVAILABLE'],
    ['invalid_access_token',async()=>Response.json({error:'invalid_access_token'},{status:401}),true,'PET_ORDER_UNAVAILABLE'],
    ['generic 401',async()=>Response.json({error:'other'},{status:401}),false,'PET_ORDER_UNAVAILABLE'],
    ['403',async()=>Response.json({error:'invalid_token'},{status:403}),false,'PET_ORDER_UNAVAILABLE'],
    ['500',async()=>Response.json({error:'invalid_token'},{status:500}),false,'PET_ORDER_UNAVAILABLE'],
    ['timeout',()=>new Promise<Response>(()=>{}),false,'PET_ORDER_TIMEOUT'],
    ['network',async()=>{throw new Error('fixture-network');},false,'PET_ORDER_UNAVAILABLE'],
  ];
  for(const [name,fetcher,expected,errorCode] of cases){
    let rejected=0;
    const gateway=createOrdersGateway(fetcher,20,undefined,undefined,{onAccessRejected:async()=>{rejected++;}});
    await assert.rejects(gateway.get(f.credential,f.expected,f.row.id),code(errorCode),name);
    assert.equal(rejected,expected?1:0,name);
  }
});

test('account money metadata: absent, inactive, mismatched, duplicate or insufficient limits cannot use another available method',async()=>{
  const f=sample(),money={id:'account_money',payment_type_id:'account_money',status:'active',min_allowed_amount:'0.50',max_allowed_amount:'100.00'};
  const alternatives=[{id:'visa',payment_type_id:'credit_card',status:'active',min_allowed_amount:0,max_allowed_amount:1000}];
  for(const chosen of [[],[{...money,status:'inactive'}],[{...money,payment_type_id:'wallet'}],[{...money,min_allowed_amount:null}],
    [{...money,max_allowed_amount:undefined}],[{...money,min_allowed_amount:'50.00'}],[money,money]]){
    let requests=0;const gateway=createOrdersGateway(async(url,init)=>{
      requests++;assert.equal(String(url),'https://api.mercadopago.com/v1/payment_methods');assert.equal(init?.method,'GET');
      return Response.json([...alternatives,...chosen]);
    });
    await assert.rejects(gateway.readPaymentMethod(f.credential,{id:'account_money',type:'account_money'},'12.34',{
      id:randomUUID(),record:async()=>undefined}),code('PET_ORDER_INVALID_RESPONSE'));assert.equal(requests,1);
  }
});
