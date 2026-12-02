import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import type { Request, Response } from 'express';
import { createPetOrderWebhookHandler } from './webhook.routes';
import { createPetOrderWebhookQueue, PetWebhookQueueError } from './webhook.service';
import { PET_WEBHOOK_TIMESTAMP_TOLERANCE_MS, resolvePetWebhookSecret, verifyOrderWebhook } from './webhook.signature';
import { fixture, harness, operation, pool, q, state } from './financial.test-support';

harness();
const SECRET='local-fixture-signing-secret';
function signature(secret:string,dataId:string,requestId:string,seconds:string):string{
  const manifest=`id:${dataId.toLowerCase()};request-id:${requestId};ts:${seconds};`;
  return `ts=${seconds},v1=${createHmac('sha256',secret).update(manifest,'utf8').digest('hex')}`;
}
function request(dataId:string,bodyId:string,type='order',nowMs=1704908010000,seconds=Math.floor(nowMs/1000).toString(),secret=SECRET){
  const requestId='request-fixture-01';
  return {nowMs,requestId,headers:{'x-signature':signature(secret,dataId,requestId,seconds),'x-request-id':requestId},
    query:{'data.id':dataId},body:{type,data:{id:bodyId}}};
}
async function invoke(runtime:Parameters<typeof createPetOrderWebhookHandler>[0],input:ReturnType<typeof request>){
  let statusCode=0,body:unknown;
  const response = { status(code:number){statusCode=code;return this;}, json(value:unknown){body=value;return this;},
    send(value:string){body=value;return this;} } as unknown as Response;
  const req = { get:(name:string)=>input.headers[name as keyof typeof input.headers], query:input.query, body:input.body } as unknown as Request;
  await createPetOrderWebhookHandler({...runtime,now:()=>input.nowMs})(req,response);
  return {statusCode,body};
}

test('official manifest uses exact field order, lowercase only for signed data.id, epoch seconds and inclusive local tolerance',()=>{
  const now=1704908010000, id='ORD-AbC_123', rid='request-fixture-01', secret=SECRET;
  const signed=request(id,id,'order',now);
  assert.deepEqual(verifyOrderWebhook({secret,signature:signed.headers['x-signature'],requestId:rid,
    queryDataId:id,body:signed.body,nowMs:now}),{ok:true,envelope:{topic:'order',dataId:id}});
  const exactOld=Math.floor((now-PET_WEBHOOK_TIMESTAMP_TOLERANCE_MS)/1000).toString();
  const atBoundary=request(id,id,'order',now,exactOld);
  assert.equal(verifyOrderWebhook({secret,signature:atBoundary.headers['x-signature'],requestId:rid,
    queryDataId:id,body:atBoundary.body,nowMs:now}).ok,true);
  for(const ts of [String(Number(exactOld)-1),String(Math.floor((now+PET_WEBHOOK_TIMESTAMP_TOLERANCE_MS)/1000)+1),
    String(Math.floor(now/1000)*1000)]){
    const stale=request(id,id,'order',now,ts);
    assert.equal(verifyOrderWebhook({secret,signature:stale.headers['x-signature'],requestId:rid,
      queryDataId:id,body:stale.body,nowMs:now}).ok,false);
  }
});

test('invalid, duplicated, mismatched or stale signature inputs fail closed; whitespace secret is unavailable',()=>{
  const input=request('Ord-001','Ord-001');
  const verify=(patch:Partial<Parameters<typeof verifyOrderWebhook>[0]>)=>verifyOrderWebhook({secret:SECRET,
    signature:input.headers['x-signature'],requestId:input.requestId,queryDataId:input.query['data.id'],body:input.body,nowMs:input.nowMs,...patch});
  assert.equal(verify({signature:`${input.headers['x-signature']},ts=1`}).ok,false);
  assert.equal(verify({requestId:['request-fixture-01']}).ok,false);
  assert.equal(verify({queryDataId:['Ord-001']}).ok,false);
  assert.equal(verify({body:{type:'order',data:{id:'ord-001'}}}).ok,false);
  assert.equal(verify({signature:`ts=${Math.floor(input.nowMs/1000)},v1=${'0'.repeat(64)}`}).ok,false);
  assert.equal(resolvePetWebhookSecret({MP_DEPOSITS_WEBHOOK_SECRET:' secret'}),null);
  assert.equal(resolvePetWebhookSecret({}),null);
});

test('signed Orders webhook queues only its selected tenant tuple and increments durable generation',async t=>{
  const f=await fixture(),op=await operation(f),orderId=`ORD_${op.id}`;
  selectPrivateRolloutFixture(t,f.localId);
  await q(`UPDATE pet_booking_operations SET order_id=?,create_admitted_at=UTC_TIMESTAMP(3),checkout_state='ready',
    next_reconcile_at=NULL,reconcile_generation=7 WHERE id=? AND local_id=?`,[orderId,op.id,f.localId]);
  const queue=createPetOrderWebhookQueue(pool);
  const runtime={applicationId:f.ctx.applicationId,environment:'test' as const,secret:SECRET,queue,
    scope:{applicationId:f.ctx.applicationId,environment:f.ctx.environment,local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
      pilot:{clienteId:f.clienteId,slug:f.slug as 'pelu2',amount:'1.00'}}};
  const event=request(orderId,orderId);
  assert.deepEqual(await invoke(runtime,event),{statusCode:200,body:'OK'});
  let row=await state(f,op);assert.equal(row.reconcile_generation,8);assert.ok(row.next_reconcile_at);
  assert.equal(row.estado,'pendiente_pago');assert.equal(row.payment_state,'none');assert.equal(row.financial_evidence,null);
  assert.deepEqual(await invoke(runtime,event),{statusCode:200,body:'OK'});
  row=await state(f,op);assert.equal(row.reconcile_generation,9);assert.equal(row.financial_evidence,null);
  const foreign=await fixture(f.ctx.applicationId),other=await operation(foreign),foreignOrder=`ORD_${other.id}`;
  await q('UPDATE pet_booking_operations SET order_id=?,create_admitted_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',
    [foreignOrder,other.id,foreign.localId]);
  const wrongTenant={...event,query:{'data.id':foreignOrder},body:{type:'order',data:{id:foreignOrder}},
    headers:{'x-signature':signature(SECRET,foreignOrder,event.requestId,String(Math.floor(event.nowMs/1000))),
      'x-request-id':event.requestId}};
  assert.deepEqual(await invoke(runtime,wrongTenant),{statusCode:200,body:'OK'});
  row=await state(f,op);assert.equal(row.reconcile_generation,9);
  assert.equal((await state(foreign,other)).reconcile_generation,0);
});

test('pre-association/unknown or non-order events ACK without deriving a tenant; missing secret is 503',async t=>{
  const f=await fixture(),op=await operation(f);selectPrivateRolloutFixture(t,f.localId);
  const queue=createPetOrderWebhookQueue(pool),runtime={
    applicationId:f.ctx.applicationId,environment:'test' as const,secret:SECRET,queue,
    scope:{applicationId:f.ctx.applicationId,environment:f.ctx.environment,local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
      pilot:{clienteId:f.clienteId,slug:f.slug as 'pelu2',amount:'1.00'}}};
  const unknown=randomUUID(),event=request(unknown,unknown);
  assert.deepEqual(await invoke(runtime,event),{statusCode:200,body:'OK'});
  const otherTopic=request(unknown,unknown,'payment');
  assert.deepEqual(await invoke(runtime,otherTopic),{statusCode:200,body:'OK'});
  assert.deepEqual(await invoke({...runtime,secret:null},event),{statusCode:503,body:{error:'PET_WEBHOOK_VERIFICATION_UNAVAILABLE'}});
  const failedQueue={enqueue:async()=>{throw new PetWebhookQueueError();}};
  assert.deepEqual(await invoke({...runtime,queue:failedQueue},event),
    {statusCode:503,body:{error:'PET_WEBHOOK_QUEUE_UNAVAILABLE'}});
  const mismatch=request(unknown,`${unknown}x`);
  assert.deepEqual(await invoke(runtime,mismatch),{statusCode:401,body:{error:'PET_WEBHOOK_SIGNATURE_INVALID'}});
  assert.equal((await state(f,op)).reconcile_generation,0);
});
