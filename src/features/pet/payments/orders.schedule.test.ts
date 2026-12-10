import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import { createFinancialCredentialResolver } from './credentials';
import * as policy from './financial.policy';
import { cipher, fixture, harness, operation, pool, q, response, state, type Fixture, type Operation } from './financial.test-support';
import { cancelPendingPetHoldLocked, expirePetHoldsForLocal } from './holds';
import { requestPaymentReconciliation } from './operations.service';
import { createPetOrderDispatcher } from './orders.dispatch';
import { createOrdersGateway, financialEvidenceObject } from './orders.gateway';
import type { FinancialDiagnostics } from './financial.diagnostics';
import { createPetOrderReconciler } from './orders.reconcile';
import { createPetOrderWebhookQueue } from './webhook.service';

harness();

function signal() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const throttle = () => Response.json({}, { status:429, headers:{ 'Retry-After':'600' } });

async function setup(t:TestContext,seconds=900,admitted=true) {
  const f=await fixture(),op=await operation(f,seconds), orderId=`ORD_${op.id}`;
  const previousLocal=process.env.PET_FINANCIAL_PILOT_LOCAL_ID;
  selectPrivateRolloutFixture(t,f.localId);
  t.after(()=>{
    if(previousLocal===undefined)delete process.env.PET_FINANCIAL_PILOT_LOCAL_ID;
    else process.env.PET_FINANCIAL_PILOT_LOCAL_ID=previousLocal;
  });
  const env={ PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId) };
  const scope:policy.FinancialOperationScope={applicationId:f.ctx.applicationId,environment:f.ctx.environment,
    local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
    pilot:{clienteId:f.clienteId,slug:f.slug as 'pelu2',amount:'1.00'}};
  if(admitted)await q(`UPDATE pet_booking_operations SET order_id=?,create_admitted_at=created_at,checkout_state='ready',
    next_reconcile_at=UTC_TIMESTAMP(3),reconcile_generation=1 WHERE id=? AND local_id=?`,[orderId,op.id,f.localId]);
  const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{
    exchangeAuthorizationCode:async()=>{throw new Error('AUTH_EXCHANGE_FORBIDDEN');},
    refreshCredentials:async()=>{throw new Error('UNEXPECTED_REFRESH');},
  },()=>true);
  let requests=0;
  function worker(fetchImpl:typeof fetch,timeout=5000,options?:{
    beforeRequest?:Parameters<typeof createOrdersGateway>[2];diagnostics?:FinancialDiagnostics;
  }) {
    // Ordinarily no gateway journal writer: queued backoff must also survive on the operation itself.
    return createPetOrderReconciler({db:pool,scope,rolloutEnv:env,resolver,
      gateway:createOrdersGateway(async(url,init)=>{requests++;return fetchImpl(url,init);},timeout,
        options?.beforeRequest,options?.diagnostics),
      dispatcher:{dispatchCreation:async()=>{assert.fail('Unexpected CREATE dispatch');}}});
  }
  return {f,op,scope,resolver,worker,requests:()=>requests, orderId, current:()=>state(f,op),
    wake:()=>createPetOrderWebhookQueue(pool,env).enqueue(f.ctx.applicationId,f.ctx.environment,orderId,scope),
    read:(values:Record<string,unknown>={})=>Response.json(response(f,op,values))};
}

async function timing(f:Fixture,op:Operation) {
  const [row]=await q(`SELECT TIMESTAMPDIFF(SECOND,last_attempt_at,next_reconcile_at) AS delay_seconds,
    (next_reconcile_at<=UTC_TIMESTAMP(3)) AS due FROM pet_booking_operations WHERE id=? AND local_id=?`,[op.id,f.localId]);
  return row;
}

// Advance a fixture's scheduling clock without changing its persisted interval or the success/backoff distinction.
async function elapse(f:Fixture,op:Operation,seconds:number) {
  await q(`UPDATE pet_booking_operations SET next_reconcile_at=TIMESTAMPADD(SECOND,-?,next_reconcile_at),
    last_attempt_at=TIMESTAMPADD(SECOND,-?,last_attempt_at),verified_at=TIMESTAMPADD(SECOND,-?,verified_at)
    WHERE id=? AND local_id=?`,[seconds,seconds,seconds,op.id,f.localId]);
}

for(const [hold,interval] of [[900,60],[115,15]]) {
  test(`stage 4: live hold at ${hold}s schedules ${interval}s`,async t=>{
    const c=await setup(t,hold),worker=c.worker(async()=>c.read());
    assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'processed'});
    assert.equal((await timing(c.f,c.op)).delay_seconds,interval);
    assert.equal((await c.current()).estado,'pendiente_pago');
  });
}

test('stage 4: expired open work spaces unchanged financial reads at 60/120/300 and resets on attempt changes',async t=>{
  const c=await setup(t,-3600);
  await q(`UPDATE pet_booking_operations SET last_attempt_at=TIMESTAMPADD(SECOND,-55,expires_at),
    next_reconcile_at=TIMESTAMPADD(SECOND,5,expires_at) WHERE id=? AND local_id=?`,[c.op.id,c.f.localId]);
  const from=Date.now();let tick=0,detail='in_process';
  const worker=c.worker(async(_url,init)=>{
    assert.equal(init?.method,'GET');
    return c.read({status:'processing',total_paid_amount:'0.00',last_updated_date:new Date(from+(++tick)*1000).toISOString(),
      processing_mode:tick%2?'manual':'automatic',transactions:{payments:[{id:'p1',status:'processing',status_detail:detail,amount:tick%2?'1.00':'1',
        updated_at:new Date(from+tick*1000).toISOString()}]}});
  });
  for(const [index,seconds] of [60,120,300,300,60,120].entries()) {
    if(index===4)detail='in_review';
    assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'processed'});
    const row=await c.current();
    assert.equal(row.estado,'cancelado');assert.equal(row.payment_state,'processing');assert.equal(row.accredited_amount,'0.00');
    assert.equal((await timing(c.f,c.op)).delay_seconds,seconds,`read ${index+1}`);
    await elapse(c.f,c.op,seconds+1);
  }
  assert.equal(c.requests(),6);
});

test('stage 4: a new technical failure starts at 15s after normal polling and progresses independently',async t=>{
  const c=await setup(t);let fail=false;
  const worker=c.worker(async()=>fail?Response.json({}, {status:503}):c.read());
  await worker.runOperation(c.f.localId,c.op.id);
  assert.equal((await timing(c.f,c.op)).delay_seconds,60);
  await elapse(c.f,c.op,61);fail=true;
  for(const seconds of [15,30,60,120,300,300]) {
    assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'processed'});
    assert.equal((await timing(c.f,c.op)).delay_seconds,seconds);
    await elapse(c.f,c.op,seconds+1);
  }
});

test('stage 4: webhook prioritizes even a normal read with a diagnostic code',async t=>{
  const c=await setup(t),worker=c.worker(async()=>c.read({status:'canceled',status_detail:'expired'}));
  await worker.runOperation(c.f.localId,c.op.id);
  const before=await c.current();
  assert.equal(before.last_error_code,'PET_ORDER_INVALID_RESPONSE');
  assert.equal((await timing(c.f,c.op)).due,0);
  assert.equal(await c.wake(),true);
  assert.equal((await timing(c.f,c.op)).due,1);
  assert.equal((await c.current()).reconcile_generation,before.reconcile_generation+1);
});

for(const result of ['success','retry-after'] as const) {
  test(`stage 4: webhook during a GET retains the new generation after ${result}`,async t=>{
    const c=await setup(t),started=signal(),resume=signal();
    const worker=c.worker(async()=>{started.release();await resume.wait;return result==='success'?c.read():throttle();});
    const running=worker.runOperation(c.f.localId,c.op.id);
    try {
      await started.wait;
      const owned=await c.current();assert.ok(owned.claim_id);
      assert.equal(await c.wake(),true);
      const queued=await c.current();assert.equal(queued.claim_id,owned.claim_id);
      assert.equal(queued.reconcile_generation,owned.reconcile_generation+1);
      assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'deferred'});
    } finally {resume.release();await running;}
    const after=await c.current();assert.equal(after.claim_id,null);assert.equal(after.reconcile_generation,2);
    if(result==='success') {
      assert.equal((await timing(c.f,c.op)).due,1);
      assert.equal(after.verified_at,null);
      await worker.runOperation(c.f.localId,c.op.id);
      assert.ok((await c.current()).verified_at);assert.equal(c.requests(),2);
    } else {
      assert.equal((await timing(c.f,c.op)).delay_seconds,600);
      assert.equal(await c.wake(),true);
      const again=await c.current();assert.deepEqual(again.next_reconcile_at,after.next_reconcile_at);
      assert.equal(again.reconcile_generation,3);
      assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'deferred'});
      assert.equal(c.requests(),1);
    }
  });
}

for(const reason of ['expired','admin'] as const) {
  test(`stage 4: ${reason} closes the hold by DB clock without shortening remote backoff`,async t=>{
    const c=await setup(t,reason==='expired'?-20:100),worker=c.worker(async()=>throttle());
    await worker.runOperation(c.f.localId,c.op.id);
    const limited=await c.current();assert.equal(limited.estado,'pendiente_pago');
    if(reason==='expired')assert.equal(await expirePetHoldsForLocal(c.f.localId),1);
    else {
      const conn=await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query('SELECT id FROM locales WHERE id=? FOR UPDATE',[c.f.localId]);
        await conn.query('SELECT id FROM turnos WHERE id=? AND local_id=? FOR UPDATE',[c.op.turnoId,c.f.localId]);
        await cancelPendingPetHoldLocked(conn,c.f.localId,c.op.turnoId);
        await conn.commit();
      } catch(error) {await conn.rollback();throw error;} finally {conn.release();}
    }
    const closed=await c.current();assert.equal(closed.estado,'cancelado');assert.equal(closed.cancellation_reason,reason);
    assert.deepEqual(closed.next_reconcile_at,limited.next_reconcile_at);
    assert.equal(closed.reconcile_generation,limited.reconcile_generation+1);
    assert.equal((await worker.runCycle()).processed,0);assert.equal(c.requests(),1);
  });
}

test('stage 4: manual reconciliation observes the persisted backoff and coalesces requests',async t=>{
  const c=await setup(t),worker=c.worker(async()=>throttle());
  t.mock.method(policy,'resolvePetFinancialPolicy',()=>({profile:'production_pilot',executionEnabled:true,scope:c.scope}));
  await worker.runOperation(c.f.localId,c.op.id);
  const before=await c.current();
  for(let request=0;request<2;request++) {
    const result=await requestPaymentReconciliation(c.f.ctx,c.op.id,{});
    assert.ok(result.retryAfter>=595);assert.equal(result.detail.reconciliation.status,'scheduled');
  }
  assert.deepEqual(await c.current(),before);assert.equal(c.requests(),1);
});

test('stage 4: acquisition repairs a due row from the latest active journal deadline and leaves discovery idle',async t=>{
  const c=await setup(t),other=await fixture(),foreign=await operation(other),worker=c.worker(async()=>c.read());
  for(const [f,op,delay] of [[c.f,c.op,650000],[c.f,c.op,100000],[other,foreign,800000]] as const) {
    await q(`INSERT INTO pet_financial_attempt_events (attempt_id,phase,local_id,operation_id,kind,credential_revision,facts)
      VALUES (?,'headers',?,?,'get',1,JSON_OBJECT('retryAfterMs',?))`,[randomUUID(),f.localId,op.id,delay]);
  }
  const before=await c.current(),outside=await state(other,foreign);
  assert.deepEqual(await worker.runOperation(other.localId,foreign.id),{status:'deferred'});
  assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'deferred'});
  const repaired=await c.current();
  const [expected]=await q(`SELECT TIMESTAMPADD(SECOND,650,created_at) AS deadline FROM pet_financial_attempt_events
    WHERE local_id=? AND operation_id=? AND JSON_EXTRACT(facts,'$.retryAfterMs')=650000`,[c.f.localId,c.op.id]);
  assert.deepEqual(repaired.next_reconcile_at,expected.deadline);
  assert.equal(repaired.claim_id,null);assert.equal(repaired.reconcile_generation,before.reconcile_generation);
  assert.equal(await c.wake(),true);
  assert.deepEqual((await c.current()).next_reconcile_at,repaired.next_reconcile_at);
  assert.deepEqual(await worker.runCycle(),{locals:0,processed:0,deferred:0,failures:0,nextLocalId:0});
  assert.equal(c.requests(),0);assert.deepEqual(await state(other,foreign),outside);
});

for(const action of ['get','cancel'] as const) {
  test(`stage 4: late Retry-After fences replacement ${action} without releasing its claim`,async t=>{
    const c=await setup(t,action==='cancel'?-20:900),first=signal(),second=signal(),oldResume=signal(),newResume=signal();
    const worker=c.worker(async(_url,init)=>{
      assert.equal(init?.method,'GET');
      if(c.requests()===1){first.release();await oldResume.wait;return throttle();}
      second.release();await newResume.wait;
      return c.read({total_paid_amount:'0.00',transactions:{payments:[],refunds:[],chargebacks:[]}});
    });
    const old=worker.runOperation(c.f.localId,c.op.id);let replacement:ReturnType<typeof worker.runOperation>|undefined;
    try {
      await first.wait;const owned=await c.current();assert.equal(owned.claim_action,action);
      await q(`UPDATE pet_booking_operations SET claim_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))
        WHERE id=? AND local_id=?`,[c.op.id,c.f.localId]);
      replacement=worker.runOperation(c.f.localId,c.op.id);
      await second.wait;const newer=await c.current();assert.notEqual(newer.claim_id,owned.claim_id);
      oldResume.release();assert.deepEqual(await old,{status:'processed'});
      const limited=await c.current();assert.equal(limited.claim_id,newer.claim_id);assert.equal(limited.reconcile_generation,newer.reconcile_generation+1);
      assert.equal((await timing(c.f,c.op)).due,0);
      newResume.release();assert.deepEqual(await replacement,{status:'processed'});
      const after=await c.current();assert.equal(after.claim_id,null);assert.equal(after.verified_at,null);
      assert.deepEqual(after.next_reconcile_at,limited.next_reconcile_at);
      assert.equal((await worker.runCycle()).processed,0);assert.equal(c.requests(),2);
    } finally {oldResume.release();newResume.release();await old;await replacement;}
  });
}

test('stage 4: Retry-After survives a timed out error body without a journal',async t=>{
  const c=await setup(t),worker=c.worker(async()=>new Response(new ReadableStream({pull:()=>new Promise(()=>{})}),{
    status:503,headers:{'Retry-After':'600'},
  }),50);
  await worker.runOperation(c.f.localId,c.op.id);
  assert.equal((await c.current()).last_error_code,'PET_ORDER_TIMEOUT');
  assert.equal((await timing(c.f,c.op)).delay_seconds,600);
});

test('stage 4: late dispatcher association cannot advance a scheduled remote retry',async t=>{
  const c=await setup(t,900,false),started=signal(),resume=signal();
  const dispatcher=createPetOrderDispatcher(pool,c.resolver,createOrdersGateway(async()=>{
    started.release();await resume.wait;return c.read();
  }),()=>true);
  const sending=dispatcher.dispatchCreation(c.f.localId,c.op.id);
  let restricted:Awaited<ReturnType<typeof c.current>>|undefined;
  const replacement=randomUUID();
  try {
    await started.wait;
    await q(`UPDATE pet_booking_operations SET claim_id=?,claim_action='search',claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3)),
      last_error_code='PET_ORDER_UNAVAILABLE',next_reconcile_at=TIMESTAMPADD(SECOND,600,UTC_TIMESTAMP(3)),
      reconcile_generation=reconcile_generation+1 WHERE id=? AND local_id=?`,[replacement,c.op.id,c.f.localId]);
    restricted=await c.current();
  } finally {resume.release();await sending;}
  const associated=await c.current();
  assert.equal(associated.order_id,c.orderId);assert.equal(associated.claim_id,replacement);
  assert.deepEqual(associated.next_reconcile_at,restricted?.next_reconcile_at);
  assert.equal(associated.reconcile_generation,(restricted?.reconcile_generation as number)+1);
});

type Scenario=Awaited<ReturnType<typeof setup>>;
function verifiedObservation(c:Scenario,prior:'paid'|'closed_unpaid',at:number){
  return c.read(prior==='paid'
    ? {status:'processed',status_detail:'accredited',total_paid_amount:'1.00',last_updated_date:new Date(at).toISOString(),
       transactions:{payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],
         refunds:[],chargebacks:[]}}
    : {status:'canceled',status_detail:'canceled',total_paid_amount:'0.00',last_updated_date:new Date(at).toISOString(),
       transactions:{payments:[],refunds:[],chargebacks:[]}});
}
function olderObservation(c:Scenario,at:number){
  return c.read({status:'created',status_detail:'created',total_paid_amount:'0.00',last_updated_date:new Date(at).toISOString(),
    transactions:{payments:[],refunds:[],chargebacks:[]}});
}
function adverseObservation(c:Scenario,at:number){
  return c.read({status:'processed',status_detail:'accredited',total_paid_amount:'1.00',last_updated_date:new Date(at).toISOString(),
    transactions:{payments:[{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],
      chargebacks:[{id:'cb1',transaction_id:'p1',status:'opened'}]}});
}

for(const prior of ['paid','closed_unpaid'] as const) {
  for(const expired of [false,true]) {
    test(`stage 4 correction: a ${prior} webhook keeps ${expired?'progressive':'short'} follow-up after an older response`,async t=>{
      const c=await setup(t,expired?-40:900),at=Date.now();
      let mode:'verified'|'older'='verified';
      const worker=c.worker(async()=>mode==='older'?olderObservation(c,at-60000):verifiedObservation(c,prior,at));
      assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'processed'});
      const closed=await c.current();
      assert.equal(closed.payment_state,prior);assert.equal(closed.next_reconcile_at,null);
      const facts={accredited_amount:closed.accredited_amount,refunded_amount:closed.refunded_amount,
        paid_at:closed.paid_at,order_id:closed.order_id};
      assert.equal(await c.wake(),true);
      assert.ok((await c.current()).next_reconcile_at);
      mode='older';
      assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'processed'});
      const stale=await c.current();
      assert.ok(stale.next_reconcile_at);
      assert.equal((await timing(c.f,c.op)).delay_seconds,expired?60:15);
      assert.equal(stale.payment_state,prior);assert.equal(stale.accredited_amount,facts.accredited_amount);
      assert.equal(stale.refunded_amount,facts.refunded_amount);
      assert.deepEqual(stale.paid_at,facts.paid_at);assert.equal(stale.order_id,facts.order_id);
      assert.equal(c.requests(),2);
    });
  }
}

for(const prior of ['paid','closed_unpaid'] as const) {
  test(`stage 4 correction: a later apt ${prior} observation resolves the follow-up opened by an older response`,async t=>{
    const c=await setup(t),at=Date.now();
    let mode:'verified'|'older'|'apt'='verified';
    const worker=c.worker(async()=>mode==='older'?olderObservation(c,at-60000):verifiedObservation(c,prior,mode==='apt'?at+60000:at));
    await worker.runOperation(c.f.localId,c.op.id);
    assert.equal(await c.wake(),true);
    mode='older';await worker.runOperation(c.f.localId,c.op.id);
    assert.ok((await c.current()).next_reconcile_at);
    await elapse(c.f,c.op,16);
    mode='apt';assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'processed'});
    const resolved=await c.current();
    assert.equal(resolved.payment_state,prior);assert.equal(resolved.next_reconcile_at,null);
    assert.equal(resolved.accredited_amount,prior==='paid'?'1.00':'0.00');
    assert.equal(resolved.claim_id,null);
  });
}

for(const prior of ['paid','closed_unpaid'] as const) {
  test(`stage 4 correction: a later adverse observation after a ${prior} stale response keeps its review`,async t=>{
    const c=await setup(t),at=Date.now();
    let mode:'verified'|'older'|'adverse'='verified';
    const worker=c.worker(async()=>mode==='older'?olderObservation(c,at-60000):
      mode==='adverse'?adverseObservation(c,at+60000):verifiedObservation(c,prior,at));
    await worker.runOperation(c.f.localId,c.op.id);
    const closed=await c.current();
    assert.equal(await c.wake(),true);
    mode='older';await worker.runOperation(c.f.localId,c.op.id);
    assert.ok((await c.current()).next_reconcile_at);
    await elapse(c.f,c.op,16);
    mode='adverse';assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'processed'});
    const reviewed=await c.current();
    assert.equal(reviewed.requires_review,1);assert.equal(reviewed.review_reason,'DISPUTED');
    assert.ok(reviewed.next_reconcile_at);assert.equal(reviewed.accredited_amount,closed.accredited_amount);
    assert.equal(reviewed.refunded_amount,closed.refunded_amount);assert.deepEqual(reviewed.paid_at,closed.paid_at);
  });
}

for(const settlement of ['paid','closed_unpaid'] as const) {
  test(`stage 4: ${settlement} stops normal polling`,async t=>{
    const c=await setup(t),paid=settlement==='paid';
    const worker=c.worker(async()=>c.read({status:paid?'processed':'canceled',status_detail:paid?'accredited':'canceled',
      total_paid_amount:paid?'1.00':'0.00',transactions:{refunds:[],chargebacks:[],payments:paid?
        [{id:'p1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}]:[]}}));
    await worker.runOperation(c.f.localId,c.op.id);
    const closed=await c.current();assert.equal(closed.payment_state,settlement);assert.equal(closed.next_reconcile_at,null);
    assert.equal(closed.claim_id,null);assert.equal(closed.accredited_amount,paid?'1.00':'0.00');
    assert.deepEqual(await worker.runOperation(c.f.localId,c.op.id),{status:'deferred'});
    assert.equal((await worker.runCycle()).processed,0);assert.equal(c.requests(),1);
  });
}

for(const gate of ['clear','retry-after','journal','generation','expired-claim','replaced-claim'] as const) {
  test(`stage 4 review fixes: final cancellation guard checks ${gate} after preparation`,async t=>{
    const c=await setup(t,-20),methods:string[]=[];
    let preparing=false,checked=false,persisted:Awaited<ReturnType<typeof c.current>>|undefined;
    const previousStarted=signal(),previousResume=signal();
    const worker=c.worker(async(_url,init)=>{
      methods.push(String(init?.method));
      if(gate==='retry-after'&&methods.length===1){previousStarted.release();await previousResume.wait;return throttle();}
      const canceled=init?.method==='POST';
      return c.read({status:canceled?'canceled':'created',status_detail:canceled?'canceled':'created',total_paid_amount:'0.00',
        transactions:{payments:[],refunds:[],chargebacks:[]}});
    },5000,{
      diagnostics:{start:async(_credential,kind)=>{
        if(kind==='cancel')preparing=true;
        return {id:randomUUID(),record:async()=>{}};
      },association:async()=>{}},
      beforeRequest:async()=>{
        if(!preparing||checked)return;
        checked=true;
        if(gate==='retry-after'){
          previousResume.release();await previous;
        }else if(gate==='journal'){
          await q(`INSERT INTO pet_financial_attempt_events (attempt_id,phase,local_id,operation_id,kind,credential_revision,facts)
            VALUES (?,'headers',?,?,'get',1,JSON_OBJECT('retryAfterMs',600000))`,[randomUUID(),c.f.localId,c.op.id]);
        }else if(gate==='generation'){
          assert.equal(await c.wake(),true);
        }else if(gate==='expired-claim'){
          await q(`UPDATE pet_booking_operations SET claim_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))
            WHERE local_id=? AND id=?`,[c.f.localId,c.op.id]);
        }else if(gate==='replaced-claim'){
          await q(`UPDATE pet_booking_operations SET claim_id=?,claim_expires_at=TIMESTAMPADD(SECOND,30,UTC_TIMESTAMP(3))
            WHERE local_id=? AND id=?`,[randomUUID(),c.f.localId,c.op.id]);
        }
        persisted=await c.current();
      },
    });
    const run=()=>worker.runOperation(c.f.localId,c.op.id);
    const previous=gate==='retry-after'?run():undefined;
    try {
      if(previous){
        await previousStarted.wait;
        await q(`UPDATE pet_booking_operations SET claim_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))
          WHERE local_id=? AND id=?`,[c.f.localId,c.op.id]);
      }
      assert.deepEqual(await run(),{status:'processed'});
    }finally{previousResume.release();await previous;}
    assert.equal(checked,true,'the cancellation reached preparation after the first successful guard');
    assert.ok(persisted);
    const after=await c.current();
    assert.equal(after.reconcile_generation,persisted.reconcile_generation);
    if(gate==='clear'){
      assert.deepEqual(methods,['GET','POST']);assert.equal(after.payment_state,'closed_unpaid');
      assert.equal(after.next_reconcile_at,null);
    }else{
      assert.deepEqual(methods,gate==='retry-after'?['GET','GET']:['GET']);
      assert.equal(after.claim_id,gate==='replaced-claim'?persisted.claim_id:null);
      assert.equal(after.verified_at,null);assert.equal(after.accredited_amount,'0.00');
      if(gate==='retry-after')assert.deepEqual(after.next_reconcile_at,persisted.next_reconcile_at);
      if(gate==='journal'||gate==='retry-after')assert.equal((await timing(c.f,c.op)).due,0);
      if(gate==='generation'||gate==='expired-claim')assert.equal((await timing(c.f,c.op)).due,1);
    }
  });
}

for(const [settlement,wakeup] of [['paid','webhook'],['closed_unpaid','manual']] as const) {
  test(`stage 4 review fixes: late 429 leaves ${settlement} idle and protects the next ${wakeup}`,async t=>{
    const c=await setup(t),started=signal(),resume=signal();
    const worker=c.worker(async()=>{
      if(c.requests()===1){started.release();await resume.wait;return throttle();}
      return verifiedObservation(c,settlement,Date.now());
    });
    const run=()=>worker.runOperation(c.f.localId,c.op.id);
    const previous=run();
    let closed:Awaited<ReturnType<typeof c.current>>|undefined;
    try {
      await started.wait;
      await q(`UPDATE pet_booking_operations SET claim_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))
        WHERE id=? AND local_id=?`,[c.op.id,c.f.localId]);
      assert.deepEqual(await run(),{status:'processed'});
      closed=await c.current();assert.equal(closed.payment_state,settlement);assert.equal(closed.next_reconcile_at,null);
    }finally{resume.release();assert.deepEqual(await previous,{status:'processed'});}
    assert.deepEqual(await c.current(),closed,'the obsolete error does not change the closed operation');
    assert.equal((await worker.runCycle()).locals,0);
    const [wait]=await q(`SELECT TIMESTAMPADD(SECOND,600,created_at) AS deadline FROM pet_financial_attempt_events
      WHERE operation_id=? AND local_id=? AND phase='application' AND JSON_EXTRACT(facts,'$.retryAfterMs')=600000`,[c.op.id,c.f.localId]);
    assert.ok(wait?.deadline,'keep the restriction even without a gateway journal writer');
    if(wakeup==='webhook')assert.equal(await c.wake(),true);
    else{
      t.mock.method(policy,'resolvePetFinancialPolicy',()=>({profile:'production_pilot',executionEnabled:true,scope:c.scope}));
      assert.ok((await requestPaymentReconciliation(c.f.ctx,c.op.id,{})).retryAfter>=595);
    }
    const deferred=await c.current();assert.deepEqual(deferred.next_reconcile_at,wait.deadline);
    assert.equal(deferred.payment_state,settlement);assert.equal(deferred.claim_id,null);
    assert.deepEqual(await run(),{status:'deferred'});assert.equal(c.requests(),2);
  });
}

test('stage 4 review fixes: compatible repeated reads progress while the retained credit stays anchored',async t=>{
  const c=await setup(t,-3600),at=Date.now();
  const funds=()=>({payments:[{id:'p1',status:'processing',status_detail:'in_process',amount:'1.00',paid_amount:'0.00',
    ...(moreFacts?{transaction_id:'tx1'}:{})}],refunds:[],chargebacks:[]});
  let retainCredit=false,moreFacts=false;
  const worker=c.worker(async(_url,init)=>{
    assert.equal(init?.method,'GET');
    if(retainCredit){
      assert.equal(await c.wake(),true); // Fence the credit response without changing its financial facts.
      return verifiedObservation(c,'paid',at+1000);
    }
    return c.read({status:'processing',status_detail:'in_process',last_updated_date:new Date(at).toISOString(),
      total_paid_amount:'0.00',transactions:funds()});
  });
  const run=()=>worker.runOperation(c.f.localId,c.op.id);
  assert.deepEqual(await run(),{status:'processed'});
  assert.equal(await c.wake(),true);
  retainCredit=true;assert.deepEqual(await run(),{status:'processed'});retainCredit=false;
  const before=await c.current(),anchored=financialEvidenceObject(before.financial_evidence);
  assert.ok(anchored?.unappliedCredit);assert.deepEqual(anchored?.lastObservation,anchored?.unappliedCredit);
  for(const [i,seconds] of [60,120,300,300,60,120].entries()){
    if(i===4)moreFacts=true;
    assert.deepEqual(await run(),{status:'processed'});
    const row=await c.current(),saved=financialEvidenceObject(row.financial_evidence);
    assert.equal(row.payment_state,'processing');assert.equal(row.accredited_amount,'0.00');
    assert.deepEqual(saved?.unappliedCredit,anchored?.unappliedCredit);
    assert.deepEqual(saved?.lastObservation,anchored?.lastObservation);
    assert.equal((await timing(c.f,c.op)).delay_seconds,seconds,`read ${i+1}`);
    await elapse(c.f,c.op,seconds+1);
  }
});
