import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import { createMpOAuthController } from '../../mercadopago/oauth/oauth.controller';
import { createMpOAuthRouter } from '../../mercadopago/oauth/oauth.routes';
import { createMpOAuthService } from '../../mercadopago/oauth/oauth.service';
import { MpOAuthError, OAuthUnlinkObligationsError } from '../../mercadopago/oauth/oauth.types';
import { completarTurnoPet } from '../turnos/turnos.service';
import { historicalRecoveryScope } from './financial.policy';
import { createPetHistoricalRecoveryRuntime } from './financial.runtime';
import { createPetOrderDispatcher } from './orders.dispatch';
import { createOrdersGateway } from './orders.gateway';
import { createFinancialCredentialResolver } from './credentials';
import { createPetOrderWebhookQueue } from './webhook.service';
import { adminStore, cipher, fixture, harness, nextGrant, operation, pool, q, response, state, type Fixture, type Operation } from './financial.test-support';

const loopback = globalThis.fetch;
harness();

const rejectsWith = (code:string) => (error:unknown) => error instanceof MpOAuthError && error.code===code;
const blocked = (op:Operation,reason:string) => (error:unknown) => {
  assert.ok(error instanceof OAuthUnlinkObligationsError);
  assert.deepEqual(error.obligations,[{operationId:op.id,turnoId:op.turnoId,reason}]);
  return true;
};
const unlink = (f:Fixture) => adminStore.disconnectCurrentBinding(f.ctx);
const setOff = (f:Fixture) => q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);
const orderId = (op:Operation) => `ORD_${op.id}`;
const scope = (f:Fixture) => historicalRecoveryScope(f.ctx.applicationId,f.ctx.environment);
function history(f:Fixture,fetchImpl:typeof fetch) {
  const runtime=createPetHistoricalRecoveryRuntime({db:pool,cipher,config:f.config,scope:scope(f),fetchImpl,executionEnabled:true});
  assert.ok(runtime);
  return runtime.reconciler;
}
async function admitted(f:Fixture,op:Operation,associate=true) {
  await q(`UPDATE pet_booking_operations SET create_admitted_at=created_at,credential_revision_used=1,checkout_state=?,order_id=?
    WHERE id=? AND local_id=?`,[associate?'ready':'uncertain',associate?orderId(op):null,op.id,f.localId]);
}
function gate() {
  let open!:()=>void;
  const wait=new Promise<void>(resolve=>{open=resolve;});
  return {wait,open};
}

test('3C.1: HTTP exige OFF; sella sin obligaciones propias y preserva importe, par y operaciones ajenas',async t=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346'),foreign=await operation(b);
  await q('UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount=23.50 WHERE id=?',[a.localId]);
  const provider={exchangeAuthorizationCode:async()=>assert.fail('Unexpected OAuth I/O')};
  const service=createMpOAuthService(a.config,adminStore,provider);
  const app=express(); app.use(createMpOAuthRouter(createMpOAuthController(service)));
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
  await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject));
  const address=server.address(); assert.ok(address&&typeof address!=='string');
  const secret='fixture-unlink-jwt'; t.mock.property(process,'env',{...process.env,JWT_SECRET:secret});
  const call=async(f:Fixture)=>{
    const token=jwt.sign({localId:f.localId,userId:f.ctx.userId,rol:'admin'},secret);
    const res=await loopback(`http://127.0.0.1:${address.port}/binding`,{method:'DELETE',headers:{Authorization:`Bearer ${token}`}});
    assert.equal(res.headers.get('cache-control'),'no-store');
    return {status:res.status,body:await res.json()};
  };
  assert.deepEqual(await call(a),{status:409,body:{code:'UNLINK_DEPOSITS_ENABLED',error:'Desactivá las señas antes de desvincular Mercado Pago.'}});
  const pending=await call(b);
  assert.deepEqual(pending,{status:409,body:{code:'UNLINK_OBLIGATIONS_PENDING',
    error:'Hay cobros de señas que requieren resolución antes de desvincular Mercado Pago.',
    obligations:[{operationId:foreign.id,turnoId:foreign.turnoId,reason:'checkout_open'}],hasMore:false}});
  await setOff(a);
  assert.deepEqual(await call(a),{status:200,body:{disconnected:true}});
  assert.deepEqual(await q('SELECT pet_deposit_enabled,pet_deposit_amount FROM locales WHERE id=?',[a.localId]),
    [{pet_deposit_enabled:0,pet_deposit_amount:'23.50'}]);
  assert.deepEqual((await adminStore.getEvents(a.ctx)).map(event=>event.type),['connected','disconnected']);
  assert.ok((await adminStore.readCredentialsForBinding(a.ctx,a.bindingId)).refreshToken===a.grant.refreshToken);
  assert.ok(await adminStore.getCurrentBinding(b.ctx));
  assert.equal((await state(b,foreign)).checkout_state,'prepared');
});

test('3C.1: acreditación completa aplicada por 3A, turno completado y recuperación de incidencia posterior',async()=>{
  const f=await fixture(),op=await operation(f); await admitted(f,op);
  const paid={...response(f,op),status:'processed',status_detail:'accredited',total_paid_amount:'1.00',transactions:{
    payments:[{id:'P1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',currency:'ARS'}],refunds:[],chargebacks:[]}};
  let answer:ReturnType<typeof response> & {transactions:Record<string,unknown>} = paid;
  let reads=0;
  const entered=gate(),resume=gate();
  const worker=history(f,async(url,init)=>{
    assert.ok(String(url).endsWith(`/${orderId(op)}`)); assert.equal(init?.method,'GET');
    assert.ok(new Headers(init?.headers).get('Authorization')===`Bearer ${f.grant.accessToken}`);
    if (++reads===2) {entered.open();await resume.wait;}
    return Response.json(answer);
  });
  assert.deepEqual(await worker.runOperation(f.localId,op.id),{status:'processed'});
  await assert.rejects(unlink(f),blocked(op,'service_not_completed'));
  await completarTurnoPet(f.localId,op.turnoId);
  await q("UPDATE mp_oauth_accounts SET credential_state='reconnect_required' WHERE id=?",[f.accountId]);
  await assert.rejects(unlink(f),blocked(op,'historical_receiver_unavailable'));
  await q("UPDATE mp_oauth_accounts SET credential_state='ready' WHERE id=?",[f.accountId]);
  const wake=()=>createPetOrderWebhookQueue(pool,{}).enqueue(f.ctx.applicationId,f.ctx.environment,orderId(op),scope(f));
  assert.equal(await wake(),true);
  const verifying=worker.runOperation(f.localId,op.id);
  try {
    assert.equal(await Promise.race([entered.wait.then(()=>true),verifying.then(()=>false)]),true);
    await assert.rejects(unlink(f),blocked(op,'financial_result_unverified'));
  } finally { resume.open();await verifying; }
  assert.deepEqual(await verifying,{status:'processed'});
  const before=await state(f,op);
  assert.ok((await unlink(f))?.disconnectedAt);
  assert.deepEqual(await state(f,op),before);
  answer={...paid,transactions:{...paid.transactions,chargebacks:[{id:'CB1',status:'pending'}]}};
  assert.equal(await wake(),true);
  assert.deepEqual(await worker.runOperation(f.localId,op.id),{status:'processed'});
  const after=await state(f,op);
  assert.equal(reads,3); assert.equal(after.review_reason,'DISPUTED'); assert.equal(after.estado,'completado');
  assert.equal(after.binding_id,f.bindingId); assert.equal(after.account_id,f.accountId); assert.equal(after.seller_id,f.grant.sellerId);
  assert.equal(await adminStore.getCurrentBinding(f.ctx),null);
});

test('3C.1: nunca admitida cerrada e impago con listas explícitas, no deducido por vencimiento',async()=>{
  const f=await fixture(),local=await operation(f,-20),remote=await operation(f,-20);
  await q("UPDATE turnos SET estado='cancelado' WHERE local_id=?",[f.localId]);
  await q("UPDATE pet_booking_operations SET checkout_state='rejected',cancellation_reason='expired' WHERE id=? AND local_id=?",[local.id,f.localId]);
  await admitted(f,remote);
  await assert.rejects(unlink(f),blocked(remote,'financial_result_unverified'));
  const worker=history(f,async()=>Response.json(response(f,remote,{status:'canceled',status_detail:'expired',total_paid_amount:'0.00',
    transactions:{payments:[],refunds:[],chargebacks:[]},checkout_url:null})));
  assert.deepEqual(await worker.runOperation(f.localId,remote.id),{status:'processed'});
  const before=[await state(f,local),await state(f,remote)];
  assert.equal(before[1].payment_state,'closed_unpaid');
  await q("UPDATE pet_booking_operations SET financial_evidence=JSON_SET(financial_evidence,'$.knownAttempt',JSON_OBJECT('id','P1')) WHERE id=? AND local_id=?",
    [remote.id,f.localId]);
  await assert.rejects(unlink(f),blocked(remote,'financial_result_unverified'));
  const saved=before[1].financial_evidence;
  await q('UPDATE pet_booking_operations SET financial_evidence=CAST(? AS JSON) WHERE id=? AND local_id=?',
    [typeof saved==='string'?saved:JSON.stringify(saved),remote.id,f.localId]);
  assert.ok((await unlink(f))?.disconnectedAt);
  assert.deepEqual([await state(f,local),await state(f,remote)],before);
});

test('3C.1: obligación histórica ambigua, procesando, en revisión o con seller incoherente no permite sellar otro binding',async()=>{
  const f=await fixture(); assert.ok(await unlink(f));
  const active=await adminStore.saveVerifiedGrant(f.ctx,{...f.grant,expectedRevision:1});
  assert.notEqual(active.id,f.bindingId);
  const op=await operation(f,-10); await admitted(f,op,false);
  await assert.rejects(unlink(f),blocked(op,'financial_result_unverified'));
  await q("UPDATE pet_booking_operations SET payment_state='processing' WHERE id=? AND local_id=?",[op.id,f.localId]);
  await assert.rejects(unlink(f),blocked(op,'payment_in_progress'));
  await q(`UPDATE pet_booking_operations SET payment_state='paid',requires_review=1,review_reason='PAYMENT_LATE',
    review_opened_at=UTC_TIMESTAMP(3),review_acknowledged_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[op.id,f.localId]);
  await assert.rejects(unlink(f),blocked(op,'financial_review'));
  await q("UPDATE pet_booking_operations SET seller_id='99999' WHERE id=? AND local_id=?",[op.id,f.localId]);
  await assert.rejects(unlink(f),blocked(op,'historical_receiver_unavailable'));
  assert.equal((await adminStore.getCurrentBinding(f.ctx))?.id,active.id);
});

test('3C.1: prepared y CREATE admitido en vuelo bloquean unlink sin alterar el claim ni reenviar',async()=>{
  const f=await fixture(),op=await operation(f),beforeAdmission=gate(),admit=gate(),entered=gate(),resume=gate(); let calls=0;
  const resolver=createFinancialCredentialResolver(pool,cipher,f.config,{exchangeAuthorizationCode:async()=>assert.fail('UNEXPECTED_OAUTH')},()=>true);
  const gateway=createOrdersGateway(async()=>{calls++;entered.open();await resume.wait;return Response.json(response(f,op));});
  const dispatcher=createPetOrderDispatcher(pool,{...resolver,resolveForCreation:async(...args)=>{
    const credential=await resolver.resolveForCreation(...args); beforeAdmission.open(); await admit.wait;return credential;
  }},gateway,()=>true);
  const dispatch=dispatcher.dispatchCreation(f.localId,op.id);
  try {
    assert.equal(await Promise.race([beforeAdmission.wait.then(()=>true),dispatch.then(()=>false)]),true);
    await assert.rejects(unlink(f),blocked(op,'checkout_open'));
    assert.equal((await state(f,op)).create_admitted_at,null); assert.equal(calls,0);
    admit.open();
    assert.equal(await Promise.race([entered.wait.then(()=>true),dispatch.then(()=>false)]),true);
    const before=await state(f,op); assert.ok(before.create_admitted_at); assert.equal(before.claim_action,'create');
    await assert.rejects(unlink(f),blocked(op,'financial_result_unverified'));
    assert.deepEqual(await state(f,op),before);
  } finally { admit.open(); resume.open(); await dispatch; }
  await assert.rejects(unlink(f),blocked(op,'checkout_open'));
  assert.equal((await dispatcher.dispatchCreation(f.localId,op.id)).status,'already_admitted'); assert.equal(calls,1);
});

test('3C.1: callback tardío falla; unlink repetido cierra nuevos intentos pendientes sin duplicar el evento',async()=>{
  const f=await fixture(),entered=gate(),resume=gate(); let calls=0;
  const service=createMpOAuthService(f.config,adminStore,{exchangeAuthorizationCode:async()=>{
    calls++; entered.open(); await resume.wait; return nextGrant(f.grant.sellerId);
  }});
  const start=async()=>new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  const callback=service.callback({state:await start(),code:'fixture-code'});
  try {
    assert.equal(await Promise.race([entered.wait.then(()=>true),callback.then(()=>false)]),true);
    assert.ok(await unlink(f));
    const newer=await start();
    assert.equal(await unlink(f),null);
    assert.equal(new URL((await service.callback({state:newer,code:'not-sent'})).redirectUrl).searchParams.get('mp_oauth'),'error');
  } finally { resume.open(); await callback; }
  assert.equal(new URL((await callback).redirectUrl).searchParams.get('mp_oauth'),'error');
  assert.equal(calls,1); assert.equal(await adminStore.getCurrentBinding(f.ctx),null);
  assert.deepEqual((await adminStore.getEvents(f.ctx)).map(event=>event.type),['connected','disconnected']);
});

test('3C.1: refresh ya despachado conserva el par histórico sin reactivar ni alterar bindings',async()=>{
  const f=await fixture(),entered=gate(),resume=gate(),next=nextGrant(f.grant.sellerId);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,60,UTC_TIMESTAMP(3)) WHERE id=?',[f.accountId]);
  const service=createMpOAuthService(f.config,adminStore,{exchangeAuthorizationCode:async()=>assert.fail('UNEXPECTED_CODE'),
    refreshCredentials:async(_input,retain)=>{entered.open();await resume.wait;await retain?.({...next,environment:'test'});return next;}});
  const refreshing=service.refresh(f.ctx);
  try {
    assert.equal(await Promise.race([entered.wait.then(()=>true),refreshing.then(()=>false)]),true);
    assert.ok(await unlink(f));
  } finally { resume.open(); await refreshing; }
  assert.deepEqual(await refreshing,{status:'renewed'});
  assert.equal(await adminStore.getCurrentBinding(f.ctx),null);
  const historical=await adminStore.readCredentialsForBinding(f.ctx,f.bindingId);
  assert.equal(historical.binding.credentialRevision,2); assert.ok(historical.accessToken===next.accessToken);
});

test('VERIFY 3C.1: el cierre aparente no oculta listas omitidas ni una mutación sin admisión',async()=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346');
  const unpaid=await operation(a,-20),never=await operation(b,-20);
  await q("UPDATE turnos SET estado='cancelado' WHERE local_id IN (?,?)",[a.localId,b.localId]);
  await admitted(a,unpaid);
  const worker=history(a,async()=>Response.json(response(a,unpaid,{status:'canceled',status_detail:'expired',total_paid_amount:'0.00',
    transactions:{payments:[],refunds:[],chargebacks:[]},checkout_url:null})));
  assert.deepEqual(await worker.runOperation(a.localId,unpaid.id),{status:'processed'});
  assert.equal((await state(a,unpaid)).payment_state,'closed_unpaid');
  await q(`UPDATE pet_booking_operations SET financial_evidence=JSON_REMOVE(financial_evidence,'$.chargebacks','$.evidencePresence.chargebacks')
    WHERE id=? AND local_id=?`,[unpaid.id,a.localId]);
  await assert.rejects(unlink(a),blocked(unpaid,'financial_result_unverified'));
  await q("UPDATE pet_booking_operations SET checkout_state='rejected',cancellation_reason='expired' WHERE id=? AND local_id=?",[never.id,b.localId]);
  await q(`INSERT INTO pet_financial_attempt_events(attempt_id,phase,local_id,operation_id,kind,credential_revision,facts)
    VALUES (?,'headers',?,?,'create',1,JSON_OBJECT('httpStatus',201))`,[randomUUID(),b.localId,never.id]);
  await assert.rejects(unlink(b),blocked(never,'financial_result_unverified'));
  assert.ok(await adminStore.getCurrentBinding(a.ctx)); assert.ok(await adminStore.getCurrentBinding(b.ctx));
});

test('VERIFY 3C.1: 409 acota referencias propias y revierte el intento OAuth y el sellado',async t=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346'),foreign=await operation(b);
  const own=[];
  for(let i=0;i<21;i++) own.push(await operation(a));
  const expected=own.sort((x,y)=>x.id.localeCompare(y.id)).slice(0,20).map(op=>({operationId:op.id,turnoId:op.turnoId,reason:'checkout_open'}));
  const service=createMpOAuthService(a.config,adminStore,{exchangeAuthorizationCode:async()=>assert.fail('UNEXPECTED_OAUTH')});
  await service.start(a.ctx);
  const attempts=()=>q('SELECT id,callback_status FROM mp_oauth_attempts WHERE local_id=?',[a.localId]);
  const beforeAttempts=await attempts(),beforeBinding=await adminStore.getCurrentBinding(a.ctx),beforeEvents=await adminStore.getEvents(a.ctx);
  assert.equal(beforeAttempts[0].callback_status,'pending');
  const app=express();app.use(createMpOAuthRouter(createMpOAuthController(service)));
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
  await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const secret='fixture-verify-unlink-jwt';t.mock.property(process,'env',{...process.env,JWT_SECRET:secret});
  const token=jwt.sign({localId:a.localId,userId:a.ctx.userId,rol:'admin'},secret);
  const res=await loopback(`http://127.0.0.1:${address.port}/binding`,{method:'DELETE',headers:{Authorization:`Bearer ${token}`}});
  assert.equal(res.status,409);assert.equal(res.headers.get('cache-control'),'no-store');
  assert.deepEqual(await res.json(),{error:'Hay cobros de señas que requieren resolución antes de desvincular Mercado Pago.',
    code:'UNLINK_OBLIGATIONS_PENDING',obligations:expected,hasMore:true});
  assert.deepEqual(await attempts(),beforeAttempts);
  assert.deepEqual(await adminStore.getCurrentBinding(a.ctx),beforeBinding);
  assert.deepEqual(await adminStore.getEvents(a.ctx),beforeEvents);
  assert.equal((await state(b,foreign)).checkout_state,'prepared');
});

test('VERIFY 3C.1: acreditación con turno completado no libera ante revisión, devolución o disputa',async()=>{
  const f=await fixture(),op=await operation(f);await admitted(f,op);
  const paid={...response(f,op),status:'processed',status_detail:'accredited',total_paid_amount:'1.00',transactions:{
    payments:[{id:'P1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]}};
  const worker=history(f,async()=>Response.json(paid));
  assert.deepEqual(await worker.runOperation(f.localId,op.id),{status:'processed'});
  await completarTurnoPet(f.localId,op.turnoId);
  for(const reason of ['UNKNOWN_PROVIDER_STATE','PARTIAL_REFUND','DISPUTED']){
    await q(`UPDATE pet_booking_operations SET requires_review=1,review_reason=?,review_opened_at=UTC_TIMESTAMP(3)
      WHERE id=? AND local_id=?`,[reason,op.id,f.localId]);
    await assert.rejects(unlink(f),blocked(op,'financial_review'));
  }
  assert.ok(await adminStore.getCurrentBinding(f.ctx));
});

for(const [label,refunds,chargebacks] of [
  ['ambas omitidas',false,false],['solo devoluciones omitidas',false,true],
  ['solo contracargos omitidos',true,false],['ambas presentes y vacías',true,true],
] as const){
  test(`REVERIFY 3C.1: listas ${label}`,async t=>{
    const f=await fixture(),op=await operation(f);await admitted(f,op);
    const worker=history(f,async()=>Response.json(response(f,op,{status:'processed',status_detail:'accredited',total_paid_amount:'1.00',
      transactions:{payments:[{id:'P1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],
        ...(refunds?{refunds:[]}:{}),...(chargebacks?{chargebacks:[]}:{}),
      }})));
    assert.deepEqual(await worker.runOperation(f.localId,op.id),{status:'processed'});
    await completarTurnoPet(f.localId,op.turnoId);
    await q('UPDATE locales SET pet_deposit_amount=21.50 WHERE id=?',[f.localId]);
    const row=await state(f,op);
    assert.equal(row.payment_state,'paid');assert.equal(row.estado,'completado');
    const saved=typeof row.financial_evidence==='string'?JSON.parse(row.financial_evidence):row.financial_evidence;
    assert.equal(saved.evidencePresence.refunds,refunds);assert.equal(saved.evidencePresence.chargebacks,chargebacks);

    const service=createMpOAuthService(f.config,adminStore,{exchangeAuthorizationCode:async()=>assert.fail('UNEXPECTED_OAUTH')});
    await service.start(f.ctx);
    const snapshot=async()=>({binding:await adminStore.getCurrentBinding(f.ctx),events:await adminStore.getEvents(f.ctx),
      preference:await q('SELECT pet_deposit_enabled,pet_deposit_amount FROM locales WHERE id=?',[f.localId]),
      attempts:await q(`SELECT id,callback_status,consumed_at,verifier_ciphertext<>'' AS has_verifier
        FROM mp_oauth_attempts WHERE local_id=? ORDER BY id`,[f.localId]),operation:await state(f,op)});
    const before=await snapshot();
    assert.ok(before.binding);assert.equal(before.attempts[0].callback_status,'pending');
    const app=express();app.use(createMpOAuthRouter(createMpOAuthController(service)));
    const server=app.listen(0,'127.0.0.1');
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
    await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const secret='fixture-reverify-unlink-jwt';t.mock.property(process,'env',{...process.env,JWT_SECRET:secret});
    const token=jwt.sign({localId:f.localId,userId:f.ctx.userId,rol:'admin'},secret);
    const res=await loopback(`http://127.0.0.1:${address.port}/binding`,{method:'DELETE',headers:{Authorization:`Bearer ${token}`}});
    if(refunds&&chargebacks){
      assert.equal(res.status,200);assert.deepEqual(await res.json(),{disconnected:true});
      assert.equal(await adminStore.getCurrentBinding(f.ctx),null);
    }else{
      assert.equal(res.status,409);assert.deepEqual(await res.json(),{
        error:'Hay cobros de señas que requieren resolución antes de desvincular Mercado Pago.',code:'UNLINK_OBLIGATIONS_PENDING',
        obligations:[{operationId:op.id,turnoId:op.turnoId,reason:'financial_result_unverified'}],hasMore:false,
      });
      assert.deepEqual(await snapshot(),before);
    }
  });
}

async function completedCredit(f:Fixture) {
  const op=await operation(f); await admitted(f,op);
  const worker=history(f,async()=>Response.json(response(f,op,{status:'processed',status_detail:'accredited',total_paid_amount:'1.00',
    transactions:{payments:[{id:'P1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]}})));
  assert.deepEqual(await worker.runOperation(f.localId,op.id),{status:'processed'});
  await completarTurnoPet(f.localId,op.turnoId);
  return op;
}

test('REWORK 3C.1: token manual intacto, sin veto a OAuth utilizable ni sustitución si necesita refresh',async()=>{
  const f=await fixture(),op=await completedCredit(f);
  let calls=0;
  const service=createMpOAuthService(f.config,adminStore,{exchangeAuthorizationCode:async()=>{
    calls++; return nextGrant(f.grant.sellerId);
  }});
  const pending=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  const token='fixture-only-manual-token';
  await q('UPDATE locales SET mp_access_token=? WHERE id=?',[token,f.localId]);
  const manualIntact=async()=>assert.equal((await q('SELECT BINARY mp_access_token=BINARY ? AS intact FROM locales WHERE id=?',
    [token,f.localId]))[0].intact,1);
  const before=await state(f,op);
  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,60,UTC_TIMESTAMP(3)) WHERE id=?',[f.accountId]);
  await assert.rejects(unlink(f),blocked(op,'historical_receiver_unavailable'));
  await manualIntact();
  assert.equal((await adminStore.getCurrentBinding(f.ctx))?.id,f.bindingId);

  await q('UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,3600,UTC_TIMESTAMP(3)) WHERE id=?',[f.accountId]);
  assert.ok((await unlink(f))?.disconnectedAt);
  await manualIntact();
  assert.deepEqual(await state(f,op),before);
  const result=await service.callback({state:pending,code:'fixture-code'});
  assert.equal(new URL(result.redirectUrl).searchParams.get('mp_oauth'),'error');
  assert.equal(calls,0);
  assert.equal(await adminStore.getCurrentBinding(f.ctx),null);
});

test('REWORK 3C.1: intercambio despachado protege al receptor acreditado incluso antes de conocer el seller',async()=>{
  const f=await fixture(),op=await completedCredit(f),entered=gate(),resume=gate();
  const grant=nextGrant(f.grant.sellerId);
  const service=createMpOAuthService(f.config,adminStore,{exchangeAuthorizationCode:async(_input,retain,subject)=>{
    entered.open(); await resume.wait;
    await subject?.(grant.sellerId);
    await retain?.({...grant,environment:f.ctx.environment});
    return grant;
  }});
  const pending=new URL((await service.start(f.ctx)).authorizationUrl).searchParams.get('state')!;
  const callback=service.callback({state:pending,code:'fixture-code'});
  const before=await adminStore.getCurrentBinding(f.ctx);
  try {
    assert.equal(await Promise.race([entered.wait.then(()=>true),callback.then(()=>false)]),true);
    await assert.rejects(unlink(f),blocked(op,'historical_receiver_unavailable'));
    assert.deepEqual(await adminStore.getCurrentBinding(f.ctx),before);
  } finally { resume.open(); await callback; }
  assert.equal(new URL((await callback).redirectUrl).searchParams.get('mp_oauth'),'confirmation');
  // Once known, the impact on this seller still blocks unlink, even with no exchange in flight.
  await assert.rejects(unlink(f),blocked(op,'historical_receiver_unavailable'));
  assert.deepEqual(await adminStore.getCurrentBinding(f.ctx),before);
  assert.deepEqual((await adminStore.getEvents(f.ctx)).map(event=>event.type),['connected']);
});
