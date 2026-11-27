import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { createFinancialCredentialResolver } from './credentials';
import { createOrdersGateway } from './orders.gateway';
import { createPetOrderDispatcher } from './orders.dispatch';
import { cancelarTurnoPet } from '../turnos/turnos.service';
import { adminStore,cipher,fixture,harness,operation,pool,q,response,state,type Fixture,type Operation } from './financial.test-support';

harness();
function resolver(f:Fixture) {
  return createFinancialCredentialResolver(pool,cipher,f.config,
    {exchangeAuthorizationCode:async()=>{throw new Error('AUTH_EXCHANGE_FORBIDDEN');},refreshCredentials:async()=>{throw new Error('UNEXPECTED_REFRESH');}},()=>true);
}
function runtime(f:Fixture,op:Operation,hook?:(init?:RequestInit)=>Promise<Response>) {
  const seen:{body:unknown;key:string|null}[]=[];
  const gateway=createOrdersGateway(async(input,init)=>{
    assert.equal(String(input),'https://api.mercadopago.com/v1/orders');
    seen.push({body:init?.body,key:new Headers(init?.headers).get('X-Idempotency-Key')});
    const persisted=await state(f,op);
    assert.ok(persisted.create_admitted_at); assert.equal(persisted.credential_revision_used,1);
    return hook?hook(init):Response.json(response(f,op));
  });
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

test('Orders admission: late valid response after cancel/unlink records identity without revival or clearing another claim',async()=>{
  const f=await fixture(),op=await operation(f),entered=deferred(),finish=deferred();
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
