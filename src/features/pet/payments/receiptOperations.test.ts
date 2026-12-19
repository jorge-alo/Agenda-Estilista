import assert from 'node:assert/strict';
import { before,after,beforeEach,test,type TestContext } from 'node:test';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import * as financialPolicy from './financial.policy';
import { randomBytes,randomUUID } from 'node:crypto';
import express from 'express';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import type { ResultSetHeader,RowDataPacket } from 'mysql2/promise';
import { authMiddleware } from '../../../middlewares/auth.middleware';
import { requirePetBusiness } from '../../../middlewares/requirePetBusiness';
import operationsRouter from './operations.routes';
import publicBookingRouter from '../publicBooking/publicBooking.routes';
import { hashOpaqueSecret } from '../session/opaqueSecret';
import { insertFreeBookingOperation } from './bookingOperation';
import { fixture as rawFixture,harness,operation,pool,q,state,type Fixture } from './financial.test-support';

const fetchLocal=globalThis.fetch,JWT_KEY='stage6-local-jwt-fixture';
process.env.JWT_SECRET=JWT_KEY;
harness();let server:Server,base='';
let currentTest:TestContext;
beforeEach(t=>{assert.ok('mock' in t);currentTest=t;t.mock.property(process,'env',{...process.env,
  PET_FINANCIAL_PROFILE:'disabled',PET_FINANCIAL_RECONCILIATION_ENABLED:'false'});});
async function fixture(...args:Parameters<typeof rawFixture>){const f=await rawFixture(...args);selectPrivateRolloutFixture(currentTest,f.localId);return f;}
before(async()=>{
  const app=express();app.use(express.json());app.use('/api/pet/public',publicBookingRouter);
  app.use('/api/pet/admin',authMiddleware,requirePetBusiness,operationsRouter);
  await new Promise<void>(resolve=>{server=app.listen(0,'127.0.0.1',()=>resolve());});
  const address=server.address();if(!address||typeof address==='string')throw new Error('LOCAL_RECEIPT_SERVER_FAILED');
  base=`http://127.0.0.1:${address.port}`;
});
after(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));});
async function call(path:string,token?:string,method='GET',body?:object){
  const url=new URL(path,base);assert.equal(url.hostname,'127.0.0.1');
  const response=await fetchLocal(url,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{'X-Local-Fixture':'1'}),
    ...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const data:unknown=await response.json();
  return{status:response.status,data,cache:response.headers.get('Cache-Control'),retry:response.headers.get('Retry-After')};
}
function record(value:{data:unknown}):Record<string,unknown>{assert.ok(value.data&&typeof value.data==='object');return value.data as Record<string,unknown>;}
function admin(f:Fixture,role='admin'){selectPrivateRolloutFixture(currentTest,f.localId);return jwt.sign({localId:f.localId,userId:f.ctx.userId,rol:role},JWT_KEY,{expiresIn:'5m'});}
async function session(f:Fixture,clienteId=f.clienteId){
  const token=randomBytes(32).toString('base64url');
  const row=await q<ResultSetHeader>(`INSERT INTO pet_client_sessions(local_id,cliente_id,token_hash,created_at,expires_at)
    VALUES (?,?,?,UTC_TIMESTAMP(3),TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3)))`,[f.localId,clienteId,hashOpaqueSecret(token)]);
  return{token,id:row.insertId};
}

test('discovery: second session finds own operations, keeps old exposure and paginates without mutations',async()=>{
  const f=await fixture(),first=await session(f),again=await session(f);
  const live=await operation(f),recent=await operation(f,-1);
  const oldSeconds=-31*24*60*60;
  const oldExposed=await operation(f,oldSeconds),oldLate=await operation(f,oldSeconds),oldClosed=await operation(f,oldSeconds);
  const stranger=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Other','1123452001')",[f.localId]);
  const foreign=await operation({...f,clienteId:stranger.insertId}),foreignSession=await session(f,stranger.insertId);
  const otherLocal=await rawFixture(),otherLocalSession=await session(otherLocal);
  const link='https://www.mercadopago.com.ar/checkout/v1/redirect?p=PRIVATE_DISCOVERY';
  await q("UPDATE pet_booking_operations SET checkout_state='ready',order_id=?,checkout_url=? WHERE id=? AND local_id=?",[`ORD_${live.id}`,link,live.id,f.localId]);
  await q("UPDATE pet_booking_operations SET create_admitted_at=created_at,checkout_state='uncertain' WHERE id=? AND local_id=?",[oldExposed.id,f.localId]);
  await q(`UPDATE pet_booking_operations SET create_admitted_at=created_at,payment_state='paid',accredited_amount=amount,
      requires_review=1,review_opened_at=created_at,review_reason='PAYMENT_LATE' WHERE id=? AND local_id=?`,[oldLate.id,f.localId]);
  await q("UPDATE turnos SET estado='cancelado' WHERE id IN (?,?) AND local_id=?",[oldLate.turnoId,oldClosed.turnoId,f.localId]);
  await q("UPDATE pet_booking_operations SET cancellation_reason='expired' WHERE id IN (?,?) AND local_id=?",[oldLate.id,oldClosed.id,f.localId]);
  const before=await state(f,live),path=`/api/pet/public/${f.slug}/reservas`;
  const page=await call(`${path}?limit=2`,first.token),payload=record(page);
  assert.equal(page.status,200);assert.equal(page.cache,'no-store');assert.equal(typeof payload.nextCursor,'string');
  assert.equal((await call(`${path}?cursor=${payload.nextCursor}`,foreignSession.token)).status,400);
  const second=await call(`${path}?limit=2&cursor=${payload.nextCursor}`,again.token);
  assert.equal(second.status,200);assert.equal(record(second).nextCursor,null);
  const items=[...(payload.items as Record<string,unknown>[]),...(record(second).items as Record<string,unknown>[])];
  assert.deepEqual(items.slice(0,2).map(row=>row.operationId),[live.id,recent.id]);
  assert.deepEqual(new Set(items.map(row=>row.operationId)),new Set([live.id,recent.id,oldExposed.id,oldLate.id]));
  assert.equal(items[1].estado,'cancelado');assert.equal(items[1].paymentStatus,'none');
  assert.equal(items.find(row=>row.operationId===oldLate.id)?.paymentWithoutConfirmedBooking,true);
  assert.ok(!JSON.stringify(items).includes('PRIVATE_DISCOVERY'));
  assert.deepEqual((record(await call(path,foreignSession.token)).items as Record<string,unknown>[]).map(row=>row.operationId),[foreign.id]);
  assert.equal((await call(path,otherLocalSession.token)).status,401);
  assert.equal((await call(`/api/pet/public/${otherLocal.slug}/reservas`,otherLocalSession.token)).status,404);
  assert.equal((await call(path)).status,401);
  assert.equal((await call(`${path}?limit=51`,first.token)).status,400);
  assert.equal((await call(`${path}?local_id=8`,first.token)).status,400);
  const detail=record(await call(`${path}/${live.id}`,again.token));
  assert.equal((detail.checkout as Record<string,unknown>).url,link);
  assert.equal((detail.deposit as Record<string,unknown>).expiresAt,items[0].expiresAt);
  assert.deepEqual(await state(f,live),before);
  assert.equal((await state(f,recent)).estado,'pendiente_pago');
});

test('receipt enforces original customer/local/session, survives SaaS/online changes and never exposes provider context',async()=>{
  const f=await fixture(),op=await operation(f),own=await session(f),again=await session(f);
  await q(`UPDATE pet_booking_operations SET checkout_state='ready',checkout_url=?,order_id=? WHERE id=? AND local_id=?`,
    [`https://www.mercadopago.com.ar/checkout/v1/redirect?p=${op.id}`,`ORD_${op.id}`,op.id,f.localId]);
  await q("UPDATE locales SET suscripcion_estado='vencido',pet_deposit_enabled=0 WHERE id=?",[f.localId]);
  await q('UPDATE mascotas SET activo=0,reserva_online_habilitada=0 WHERE id=? AND local_id=?',[f.mascotaId,f.localId]);
  const path=`/api/pet/public/${f.slug}/reservas/${op.id}`,result=await call(path,own.token);
  assert.equal(result.status,200);assert.equal(result.cache,'no-store');
  const data=record(result);assert.equal(data.operationId,op.id);assert.equal((data.checkout as Record<string,unknown>).status,'ready');
  assert.equal((await call(path,again.token)).status,200);
  const text=JSON.stringify(data);for(const field of ['account_id','seller_id','order_payload','accessToken','financial_evidence','cliente_original_id'])assert.ok(!text.includes(field));
  const other=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Other','1123452001')",[f.localId]);
  const foreignSession=await session(f,other.insertId);
  assert.deepEqual(record(await call(path,foreignSession.token)),{error:'PET_RESERVATION_NOT_FOUND'});
  assert.deepEqual(record(await call(`/api/pet/public/${f.slug}/reservas/${randomUUID()}`,own.token)),{error:'PET_RESERVATION_NOT_FOUND'});
  const foreign=await fixture(),foreignAuth=await session(foreign);
  assert.equal((await call(path,foreignAuth.token)).status,401);
  assert.equal((await call(path)).status,401);
  assert.equal((await call(`/api/pet/public/${f.slug}/reservas/not-a-uuid`,own.token)).status,404);
});

test('receipt reads after locks hide expired/canceled/review checkout without writing reservation, money or deadline',async()=>{
  const f=await fixture(),op=await operation(f,-1),auth=await session(f),before=await state(f,op);
  await q("UPDATE pet_booking_operations SET checkout_state='ready',order_id=?,checkout_url='https://www.mercadopago.com.ar/checkout/v1/redirect?p=fixture' WHERE id=? AND local_id=?",[`ORD_${op.id}`,op.id,f.localId]);
  const result=record(await call(`/api/pet/public/${f.slug}/reservas/${op.id}`,auth.token));
  assert.equal(result.estado,'cancelado');assert.equal(result.cancellationReason,'expired');
  assert.deepEqual(result.checkout,{status:'closed',url:null,code:null});
  const after=await state(f,op);assert.equal(after.estado,'pendiente_pago');assert.equal(after.version,before.version);assert.equal(after.payment_state,'none');
  const review=await operation(f);
  await q("UPDATE pet_booking_operations SET requires_review=1,review_opened_at=UTC_TIMESTAMP(3),review_reason='CREDENTIAL_UNAVAILABLE',checkout_state='ready',order_id=?,checkout_url='https://www.mercadopago.com.ar/checkout/v1/redirect?p=fixture' WHERE id=? AND local_id=?",[`ORD_${review.id}`,review.id,f.localId]);
  const blocked=record(await call(`/api/pet/public/${f.slug}/reservas/${review.id}`,auth.token));
  assert.deepEqual(blocked.checkout,{status:'unavailable',url:null,code:'PET_MP_CREDENTIAL_UNAVAILABLE'});
});

test('free receipt uses same projection as keyed creation and does not open an admin financial resource',async()=>{
  const f=await fixture(),op=await operation(f),auth=await session(f);
  await q('DELETE FROM pet_booking_operations WHERE id=? AND local_id=?',[op.id,f.localId]);
  await q("UPDATE turnos SET estado='activo',pet_deposit_expires_at=NULL WHERE id=? AND local_id=?",[op.turnoId,f.localId]);
  const connection=await pool.getConnection();
  let created;try{created=await insertFreeBookingOperation(connection,f.localId,f.clienteId,op.turnoId,randomUUID(),Buffer.alloc(32));}finally{connection.release();}
  const received=record(await call(`/api/pet/public/${f.slug}/reservas/${created.operationId}`,auth.token));
  assert.equal(received.estado,'activo');assert.deepEqual(received.deposit,created.deposit);assert.deepEqual(received.checkout,created.checkout);
  assert.equal((await call(`/api/pet/admin/payments/operations/${created.operationId}`,admin(f))).status,404);
});

test('admin list is paginated/scoped, has durable reviewCount and excludes free/foreign data, payloads and checkout links',async()=>{
  const f=await fixture(),a=await operation(f),b=await operation(f),other=await fixture(f.ctx.applicationId),foreign=await operation(other);
  for(const own of [a,b])await q("UPDATE pet_booking_operations SET requires_review=1,review_reason='PAYMENT_LATE',review_opened_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?",[own.id,f.localId]);
  await q("UPDATE pet_booking_operations SET requires_review=1,review_opened_at=UTC_TIMESTAMP(3),review_reason='DISPUTED' WHERE id=? AND local_id=?",[foreign.id,other.localId]);
  const first=await call('/api/pet/admin/payments/operations?limit=1',admin(f)),dto=record(first);
  assert.equal(first.status,200);assert.equal(first.cache,'no-store');assert.equal(dto.reviewCount,2);assert.equal((dto.items as unknown[]).length,1);
  assert.ok(dto.nextCursor);const next=record(await call(`/api/pet/admin/payments/operations?limit=1&cursor=${dto.nextCursor}`,admin(f)));
  assert.equal((next.items as unknown[]).length,1);assert.notDeepEqual(dto.items,next.items);
  assert.equal((await call(`/api/pet/admin/payments/operations?cursor=${dto.nextCursor}`,admin(other))).status,400);
  const invalidCursor=Buffer.from(JSON.stringify({v:1,localId:f.localId,review:'required',required:1,at:'2026-99-99 99:99:99.000000',id:a.id})).toString('base64url');
  assert.equal((await call(`/api/pet/admin/payments/operations?cursor=${invalidCursor}`,admin(f))).status,400);
  assert.equal((await call('/api/pet/admin/payments/operations?local_id=1',admin(f))).status,400);
  assert.equal((await call('/api/pet/admin/payments/operations?limit=101',admin(f))).status,400);
  assert.equal((await call(`/api/pet/admin/payments/operations/${foreign.id}`,admin(f))).status,404);
  assert.equal((await call('/api/pet/admin/payments/operations',admin(f,'estilista'))).status,403);
  assert.equal((await call('/api/pet/admin/payments/operations')).status,401);
  const detail=record(await call(`/api/pet/admin/payments/operations/${a.id}`,admin(f)));
  const text=JSON.stringify(detail);for(const key of ['account_id','accountId','checkout_url','checkoutUrl','order_payload','refreshToken'])assert.ok(!text.includes(key));
});

test('acknowledge CAS records only actor/time and a conflicting update returns current own detail without clearing review or work',async()=>{
  const f=await fixture(),op=await operation(f);
  await q("UPDATE pet_booking_operations SET requires_review=1,review_opened_at=UTC_TIMESTAMP(3),review_reason='PAYMENT_LATE',next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?",[op.id,f.localId]);
  const initial=await state(f,op),path=`/api/pet/admin/payments/operations/${op.id}/acknowledge`;
  const results=await Promise.all([call(path,admin(f),'POST',{expectedVersion:initial.version}),call(path,admin(f),'POST',{expectedVersion:initial.version})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const row=await state(f,op);assert.equal(row.requires_review,1);assert.ok(row.review_acknowledged_at);assert.equal(row.review_actor_user_id,f.ctx.userId);
  assert.ok(row.next_reconcile_at);assert.equal(row.payment_state,initial.payment_state);assert.equal(row.reconcile_generation,initial.reconcile_generation);
  const conflict=results.find(r=>r.status===409)!;assert.equal(record(conflict).error,'PET_OPERATION_VERSION_CONFLICT');assert.ok(record(conflict).current);
  await call(path,admin(f),'POST',{expectedVersion:row.version});const acknowledged=await state(f,op);
  assert.equal(acknowledged.version,row.version);assert.equal(new Date(acknowledged.review_acknowledged_at).getTime(),new Date(row.review_acknowledged_at).getTime());
  assert.equal((await call(path,admin(f),'POST',{expectedVersion:row.version,localId:f.localId})).status,400);
});

test('admin commercial views paginate in order, preserve review and exclude expired, incoherent and foreign holds from activity',async t=>{
  const remote=t.mock.method(globalThis,'fetch',async()=>{throw new Error('REAL_NETWORK_FORBIDDEN');});
  const f=await fixture(),other=await rawFixture();
  const slow=await operation(f,800),soon=await operation(f,300),tie=await operation(f,300);
  const expired=await operation(f,-20),expiredProcessing=await operation(f,-10),incoherent=await operation(f,600);
  const recent=await operation(f,-86400),older=await operation(f,-172800),old=await operation(f,-864000);
  const reviewed=await operation(f,-500),foreign=await operation(other);
  await q('UPDATE turnos SET pet_deposit_expires_at=TIMESTAMPADD(SECOND,1,pet_deposit_expires_at) WHERE id=? AND local_id=?',[incoherent.turnoId,f.localId]);
  await q("UPDATE pet_booking_operations SET payment_state='processing' WHERE local_id=? AND id IN (?,?)",[f.localId,tie.id,expiredProcessing.id]);
  await q(`UPDATE pet_booking_operations a JOIN pet_booking_operations b ON b.id=? AND b.local_id=a.local_id
    SET a.created_at=b.created_at,a.expires_at=b.expires_at WHERE a.id=? AND a.local_id=?`,[soon.id,tie.id,f.localId]);
  await q(`UPDATE turnos t JOIN pet_booking_operations o ON o.turno_id=t.id AND o.local_id=t.local_id
    SET t.pet_deposit_expires_at=o.expires_at WHERE t.id=? AND t.local_id=?`,[tie.turnoId,f.localId]);
  await q(`UPDATE pet_booking_operations SET payment_state='paid',accredited_amount=amount,paid_at=expires_at
    WHERE local_id=? AND id IN (?,?,?)`,[f.localId,recent.id,older.id,old.id]);
  await q(`UPDATE pet_booking_operations SET requires_review=1,review_reason='REMOTE_UNCERTAIN',
    review_opened_at=created_at,review_acknowledged_at=created_at WHERE id=? AND local_id=?`,[reviewed.id,f.localId]);
  const path='/api/pet/admin/payments/operations',token=admin(f);
  async function pages(query:string){
    let next:string|null=null;const ids:string[]=[];let firstCursor:string|null=null;
    do{
      const result=await call(`${path}?${query}&limit=1${next?`&cursor=${next}`:''}`,token);
      assert.equal(result.status,200);const page=record(result);
      assert.equal(page.reviewCount,1);
      const rows=page.items as Array<{operationId:string}>;
      assert.ok(rows.length<=1);ids.push(...rows.map(item=>item.operationId));
      next=page.nextCursor as string|null;firstCursor??=next;
      assert.ok(ids.length<=10,'unexpected extra pages or cursor loop');
    }while(next);
    return {ids,firstCursor};
  }
  const tied=[soon.id,tie.id].sort().reverse();
  const activity=await pages('view=activity');
  assert.deepEqual(activity.ids,[...tied,slow.id,recent.id,older.id]);
  assert.deepEqual((await pages('view=history')).ids,[slow.id,incoherent.id,...tied,expiredProcessing.id,expired.id,reviewed.id,recent.id,older.id,old.id]);
  assert.deepEqual((await pages('review=required')).ids,[reviewed.id]);
  const legacy=await pages('review=all');
  assert.equal(legacy.ids[0],reviewed.id);assert.equal(legacy.ids.length,10);
  assert.equal(legacy.ids.includes(foreign.id),false);
  for(const query of [`view=history&cursor=${activity.firstCursor}`,`review=all&cursor=${activity.firstCursor}`,
    `view=activity&cursor=${legacy.firstCursor}`,'view=activity&review=all','view=other']){
    assert.equal((await call(`${path}?${query}`,token)).status,400);
  }
  assert.equal((await call(`${path}?view=activity&cursor=${activity.firstCursor}`,admin(other))).status,400);
  selectPrivateRolloutFixture(currentTest,f.localId);
  const detail=record(await call(`${path}/${expiredProcessing.id}`,token));
  assert.equal(detail.holdExpired,true);assert.equal(detail.canRequestReconciliation,false);
  assert.equal((detail.deposit as Record<string,unknown>).paidAt,null);
  assert.match(String((detail.deposit as Record<string,unknown>).expiresAt),/Z$/);
  assert.equal((await state(f,expiredProcessing)).estado,'pendiente_pago');
  assert.equal((await state(f,expiredProcessing)).payment_state,'processing');
  assert.equal(remote.mock.callCount(),0);
});

test('admin reconcile coalesces and respects provider backoff when execution is authorized; no Orders are created',async t=>{
  const f=await fixture(),op=await operation(f),path=`/api/pet/admin/payments/operations/${op.id}/reconcile`;
  await q("UPDATE pet_booking_operations SET create_admitted_at=created_at,order_id=?,checkout_state='ready' WHERE id=? AND local_id=?",[`ORD_${op.id}`,op.id,f.localId]);
  const before=await state(f,op);
  // Pure policy double only: no process gate/scheduler/transport is enabled.
  t.mock.method(financialPolicy,'resolvePetFinancialPolicy',()=>({profile:'production_pilot',executionEnabled:true,scope:{
    applicationId:f.ctx.applicationId,environment:f.ctx.environment,local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
    pilot:{clienteId:f.clienteId,slug:f.slug as 'pelu2',amount:'1.00'}}}));
  assert.equal(record(await call(path.replace('/reconcile',''),admin(f))).canRequestReconciliation,true);
  const results=await Promise.all([call(path,admin(f),'POST',{}),call(path,admin(f),'POST',{})]);
  assert.ok(results.every(result=>result.status===202&&Number(result.retry)>=2));
  let row=await state(f,op);assert.equal(row.reconcile_generation,before.reconcile_generation+1);assert.equal(row.mp_idempotency_key,before.mp_idempotency_key);
  assert.equal(row.payment_state,'none');assert.equal(row.order_id,before.order_id);assert.equal(row.account_id,before.account_id);
  await q("UPDATE pet_booking_operations SET next_reconcile_at=TIMESTAMPADD(SECOND,120,UTC_TIMESTAMP(3)),last_error_code='PET_ORDER_UNAVAILABLE' WHERE id=? AND local_id=?",[op.id,f.localId]);
  const generation=row.reconcile_generation,result=await call(path,admin(f),'POST',{});
  assert.equal(result.status,202);assert.ok(Number(result.retry)>=115);row=await state(f,op);assert.equal(row.reconcile_generation,generation);
});

test('B1 observability: owner sees unknown evidence and navigation latch, customer sees only the existing receipt contract',async()=>{
  const f=await fixture(),op=await operation(f),own=await session(f);
  const initial={initialNavigation:'awaiting_payer',order:{status:'created',status_detail:'created',processing_mode:'manual',
    capture_mode:'automatic',total_paid_amount:null},evidencePresence:{payments:false,refunds:false,chargebacks:false},
    payments:[],refunds:[],chargebacks:[],payer:{email:'PRIVATE_SENTINEL'},client_token:'PRIVATE_SENTINEL'};
  await q(`UPDATE pet_booking_operations SET checkout_state='ready',order_id=?,checkout_url=?,financial_evidence=CAST(? AS JSON)
    WHERE id=? AND local_id=?`,[`ORD_${op.id}`,'https://www.mercadopago.com.ar/checkout/v1/redirect?p=fixture',JSON.stringify(initial),op.id,f.localId]);
  const publicPath=`/api/pet/public/${f.slug}/reservas/${op.id}`,adminPath=`/api/pet/admin/payments/operations/${op.id}`;
  const receipt=record(await call(publicPath,own.token));assert.equal((receipt.checkout as Record<string,unknown>).status,'ready');
  assert.equal((receipt.deposit as Record<string,unknown>).paymentStatus,'none');assert.equal((receipt.deposit as Record<string,unknown>).requiresReview,false);
  assert.ok(!JSON.stringify(receipt).includes('initialNavigation'));assert.ok(!JSON.stringify(receipt).includes('PRIVATE_SENTINEL'));
  const detail=record(await call(adminPath,admin(f))),summary=detail.financialSummary as Record<string,unknown>;
  assert.equal(summary.initialNavigation,'awaiting_payer');assert.equal(summary.totalPaidAmountPresent,false);
  assert.deepEqual(summary.evidencePresence,{payments:false,refunds:false,chargebacks:false});
  assert.deepEqual(summary.providerOrder,{status:'created',status_detail:'created',processing_mode:'manual',capture_mode:'automatic'});
  assert.ok(!JSON.stringify(summary).includes('PRIVATE_SENTINEL'));
  const blocked={...initial,initialNavigation:'blocked',lastObservation:{order:{status:'processed',status_detail:'accredited',
    processing_mode:'PRIVATE_SENTINEL',capture_mode:'PRIVATE_SENTINEL',total_paid_amount:'1.00',client_token:'PRIVATE_SENTINEL'},
    evidencePresence:{payments:true,refunds:false,chargebacks:false,private_key:'PRIVATE_SENTINEL'},payer:{email:'PRIVATE_SENTINEL'},
    payments:[{id:'p1',amount:'1.00',paid_amount:'1.00',payment_method:{token:'PRIVATE_SENTINEL'},access_token:'PRIVATE_SENTINEL'}]}};
  await q(`UPDATE pet_booking_operations SET checkout_state='rejected',checkout_url=NULL,financial_evidence=CAST(? AS JSON),
    requires_review=1,review_reason='UNKNOWN_PROVIDER_STATE',review_opened_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,
  [JSON.stringify(blocked),op.id,f.localId]);
  const before=await state(f,op);
  assert.equal((await call(`${adminPath}/acknowledge`,admin(f),'POST',{expectedVersion:before.version})).status,200);
  const after=record(await call(adminPath,admin(f))),safe=after.financialSummary as Record<string,unknown>;
  assert.equal(safe.initialNavigation,'blocked');assert.equal(safe.totalPaidAmountPresent,true);
  assert.deepEqual(safe.payments,[]);assert.deepEqual(safe.observedTransactions,{payments:[{id:'p1',amount:'1.00',paid_amount:'1.00'}]});
  assert.deepEqual(safe.providerOrder,{status:'processed',status_detail:'accredited'});assert.ok(!JSON.stringify(safe).includes('PRIVATE_SENTINEL'));
  assert.equal((record(await call(publicPath,own.token)).checkout as Record<string,unknown>).status,'unavailable');
  assert.ok((await state(f,op)).review_acknowledged_at);assert.equal((await state(f,op)).requires_review,1);
  await q(`UPDATE pet_booking_operations SET requires_review=0,review_reason=NULL,review_opened_at=NULL,review_acknowledged_at=NULL
    WHERE id=? AND local_id=?`,[op.id,f.localId]);
  assert.equal((record(await call(publicPath,own.token)).checkout as Record<string,unknown>).status,'unavailable');
});

test('B1 receipt: a valid URL without durable association or with a blocked marker is never exposed',async()=>{
  const f=await fixture(),op=await operation(f),own=await session(f),path=`/api/pet/public/${f.slug}/reservas/${op.id}`;
  const url='https://www.mercadopago.com.ar/checkout/v1/redirect?p=fixture';
  await q(`UPDATE pet_booking_operations SET checkout_state='ready',checkout_url=? WHERE id=? AND local_id=?`,[url,op.id,f.localId]);
  const unassociated=await call(path,own.token);assert.equal(unassociated.status,200);
  assert.equal((record(unassociated).checkout as Record<string,unknown>).url,null);
  await q(`UPDATE pet_booking_operations SET order_id=?,create_admitted_at=created_at,provider_status='created',
    financial_evidence=JSON_OBJECT('initialNavigation','awaiting_payer') WHERE id=? AND local_id=?`,[`ORD_${op.id}`,op.id,f.localId]);
  assert.deepEqual(record(await call(path,own.token)).checkout,{status:'ready',url,code:null});
  await q(`UPDATE pet_booking_operations SET financial_evidence=JSON_OBJECT('initialNavigation','blocked')
    WHERE id=? AND local_id=?`,[op.id,f.localId]);
  assert.deepEqual(record(await call(path,own.token)).checkout,{status:'unavailable',url:null,code:'PET_PAYMENT_VERIFICATION_DELAYED'});
});

test('B1 review: administrative money projection omits malformed amounts without losing valid facts or raw evidence',async()=>{
  const f=await fixture(),op=await operation(f);
  const valid={id:'verified-payment',amount:'1.00',paid_amount:'1.00',refunded_amount:'0.00'};
  const evidence={initialNavigation:'blocked',payments:[valid],lastObservation:{payments:[
    {id:'observed-payment',status:'created',amount:'PRIVATE_AMOUNT_SENTINEL',paid_amount:'PRIVATE_AMOUNT_SENTINEL',refunded_amount:'PRIVATE_AMOUNT_SENTINEL'},
    {id:'bad-numbers',amount:'-1.00',paid_amount:'1e3',refunded_amount:'1.001'},
    {id:'valid-observation',amount:'2',paid_amount:'2.0',refunded_amount:'0.00'}]}};
  await q('UPDATE pet_booking_operations SET financial_evidence=CAST(? AS JSON) WHERE id=? AND local_id=?',
    [JSON.stringify(evidence),op.id,f.localId]);
  const before=await state(f,op),detail=record(await call(`/api/pet/admin/payments/operations/${op.id}`,admin(f)));
  const summary=detail.financialSummary as Record<string,unknown>;
  assert.ok(!JSON.stringify(summary).includes('PRIVATE_AMOUNT_SENTINEL'));
  assert.deepEqual(summary.payments,[valid]);
  assert.deepEqual(summary.observedTransactions,{payments:[{id:'observed-payment',status:'created'},{id:'bad-numbers'},
    {id:'valid-observation',amount:'2',paid_amount:'2.0',refunded_amount:'0.00'}]});
  const after=await state(f,op);assert.deepEqual(after.financial_evidence,before.financial_evidence);
  assert.equal(after.version,before.version);assert.equal(after.accredited_amount,before.accredited_amount);
});
