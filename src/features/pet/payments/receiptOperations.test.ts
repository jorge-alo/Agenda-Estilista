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

test('admin reconcile coalesces and respects provider backoff when execution is authorized; no Orders are created',async t=>{
  const f=await fixture(),op=await operation(f),path=`/api/pet/admin/payments/operations/${op.id}/reconcile`;
  await q("UPDATE pet_booking_operations SET create_admitted_at=created_at,order_id=?,checkout_state='ready' WHERE id=? AND local_id=?",[`ORD_${op.id}`,op.id,f.localId]);
  const before=await state(f,op);
  // Pure policy double only: no process gate/scheduler/transport is enabled.
  t.mock.method(financialPolicy,'resolvePetFinancialPolicy',()=>({profile:'production_pilot',executionEnabled:true,scope:{
    applicationId:f.ctx.applicationId,environment:f.ctx.environment,local:{localId:f.localId,bindingId:f.bindingId,sellerId:f.grant.sellerId},
    pilot:{clienteId:f.clienteId,slug:f.slug as 'pelu2',amount:'1.00'}}}));
  const results=await Promise.all([call(path,admin(f),'POST',{}),call(path,admin(f),'POST',{})]);
  assert.ok(results.every(result=>result.status===202&&Number(result.retry)>=2));
  let row=await state(f,op);assert.equal(row.reconcile_generation,before.reconcile_generation+1);assert.equal(row.mp_idempotency_key,before.mp_idempotency_key);
  assert.equal(row.payment_state,'none');assert.equal(row.order_id,before.order_id);assert.equal(row.account_id,before.account_id);
  await q("UPDATE pet_booking_operations SET next_reconcile_at=TIMESTAMPADD(SECOND,120,UTC_TIMESTAMP(3)),last_error_code='PET_ORDER_UNAVAILABLE' WHERE id=? AND local_id=?",[op.id,f.localId]);
  const generation=row.reconcile_generation,result=await call(path,admin(f),'POST',{});
  assert.equal(result.status,202);assert.ok(Number(result.retry)>=115);row=await state(f,op);assert.equal(row.reconcile_generation,generation);
});
