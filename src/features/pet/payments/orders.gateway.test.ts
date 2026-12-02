import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { FinancialCredential } from './credentials';
import { buildLocalTestOrderPayload, buildOrderPayload, createOrdersGateway, orderPayloadHash, OrdersGatewayError } from './orders.gateway';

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
    return Response.json(f.row);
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
