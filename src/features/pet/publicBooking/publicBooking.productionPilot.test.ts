import assert from 'node:assert/strict';
import { randomUUID,randomBytes } from 'node:crypto';
import { beforeEach,afterEach,test, type TestContext } from 'node:test';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import jwt from 'jsonwebtoken';
import { obtenerOpcionesReserva,crearReservaPublicaIdempotente } from './publicBooking.service';
import { crearTurnoPetDesdeSesion, crearTurnoPetIdempotenteDesdeSesion } from '../turnos/turnos.service';
import { BookingOperationError } from '../payments/bookingOperation';
import * as bookingPolicy from '../payments/booking.policy';
import * as bookingOffer from '../payments/bookingOffer';
import { selectPrivateRolloutFixture } from '../shared/rolloutScope.test-support';
import { admin, body, call, context, counts, fixture, instrument, post, q, record, rejected, session,pool,
  useBookingHarness, type Fixture } from './publicBooking.turnos.test-support';
import { CredentialCipher } from '../../mercadopago/oauth/credentialCipher';
import { createMpOAuthStore } from '../../mercadopago/oauth/oauth.store';
import { createPetFinancialRuntime } from '../payments/financial.runtime';
import { getOwnBookingReceipt } from '../payments/receipt.service';

const b2Users:{id:number;localId:number}[]=[];
// This hook precedes the shared harness's local DELETE (usuarios.local_id is NO ACTION).
afterEach(async()=>{for(const user of b2Users.splice(0))await q('DELETE FROM usuarios WHERE id=? AND local_id=?',[user.id,user.localId]);});
useBookingHarness('production-pilot-isolation');
beforeEach(t=>{
  if(!('mock' in t))throw new Error('TEST_MOCKS_UNAVAILABLE');
  const localFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(input:string|URL|Request,init?:RequestInit)=>{
    assert.equal(new URL(input instanceof Request?input.url:String(input)).hostname,'127.0.0.1','REMOTE_HTTP_FORBIDDEN');
    return localFetch(input,init);
  });
  process.env.PET_BOOKING_MODE='pilot_compatible';
  process.env.PET_FINANCIAL_PROFILE='disabled';
});
function configure(f:Fixture){
  Object.assign(process.env,{NODE_ENV:'production',PET_FINANCIAL_PROFILE:'production_pilot',MP_DEPOSITS_LOCAL_SANDBOX:'false',
    MP_DEPOSITS_CLIENT_ID:'456',MP_DEPOSITS_ENVIRONMENT:'production',PET_BOOKING_MODE:'pilot_compatible',
    PET_FINANCIAL_PILOT_LOCAL_ID:String(f.localId),PET_FINANCIAL_PILOT_CLIENT_ID:String(f.clienteId),
    PET_FINANCIAL_PILOT_BINDING_ID:'12',PET_FINANCIAL_PILOT_SELLER_ID:'123',PET_FINANCIAL_PILOT_AMOUNT:'1.00',
    PET_FINANCIAL_PILOT_STARTS_AT:'2000-01-01T00:00:00.000Z',PET_FINANCIAL_PILOT_ENDS_AT:'2099-01-01T00:00:00.000Z',
    PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false',PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false'});
}
function projectPrivateFixtureAsPelu2(t:TestContext,f:Fixture){
  instrument(t,connection=>{
    const query=connection.query.bind(connection);
    t.mock.method(connection,'query',(async(sql:string,values?:unknown[])=>{
      const result=await query(sql,values);
      if(sql.includes('pet_concurrent_capacity, activo, slug, pet_deposit_enabled')&&values?.[0]===f.localId){
        return [(result[0] as RowDataPacket[]).map(row=>({...row,slug:'pelu2'})),result[1]];
      }
      return result;
    }) as PoolConnection['query']);
  });
}
const options=(f:Fixture)=>call(`/api/pet/public/${f.slug}/mascotas/${f.mascotaId}/opciones-reserva`,{
  headers:{Authorization:`Bearer ${f.secret}`}});

function postOffer(f:Fixture,key:string,expectedOfferVersion?:string, hora='10:00'){
  return call(`/api/pet/public/${f.slug}/turnos`,{method:'POST',headers:{Authorization:`Bearer ${f.secret}`,
    'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({...body(f,{hora}),expectedOfferVersion})});
}

test('2A offer: OFF/ON and manifest amount changes reject before writes; a matching unavailable offer cannot book',async t=>{
  const f=await fixture();configure(f);selectPrivateRolloutFixture(t,f.localId);
  const off=record(await options(f));
  assert.deepEqual(off.offerPrecondition,{version:1,required:false});
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  const on=record(await options(f));
  assert.deepEqual(on.deposit,{required:true,amount:'1.00',currency:'ARS',available:false});
  let mutations=0;
  instrument(t,connection=>{
    const query=connection.query.bind(connection);
    t.mock.method(connection,'query',((sql:string,values?:unknown[])=>{
      if(/^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql))mutations++;
      return query(sql,values);
    }) as PoolConnection['query']);
  });
  await rejected(await postOffer(f,randomUUID(),String(off.offerVersion)),409,'PET_BOOKING_OFFER_CHANGED');
  assert.equal(mutations,0);
  process.env.PET_FINANCIAL_PILOT_AMOUNT='2.00';
  await rejected(await postOffer(f,randomUUID(),String(on.offerVersion)),409,'PET_BOOKING_OFFER_CHANGED');
  assert.equal(mutations,0);
  const current=record(await options(f));
  assert.deepEqual(current.deposit,{required:true,amount:'2.00',currency:'ARS',available:false});
  await rejected(await postOffer(f,randomUUID(),String(current.offerVersion)),409,'PET_DEPOSIT_NOT_READY');
  await q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);
  mutations=0;
  await rejected(await postOffer(f,randomUUID(),String(current.offerVersion)),409,'PET_BOOKING_OFFER_CHANGED');
  assert.equal(mutations,0);
  assert.deepEqual(await counts(f),{turnos:0,extras:0});
  const [rows]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=?',[f.localId]);
  assert.equal(Number(rows.n),0);
});

test('2A offer: optional rollout keeps old clients; strict fixture resolves replay and conflicts first',async t=>{
  const f=await fixture(),other=await fixture();configure(f);selectPrivateRolloutFixture(t,f.localId);
  const caps=record(await options(f)),key=randomUUID();
  const created=await postOffer(f,key);assert.equal(created.status,201);
  assert.equal(record(created).estado,'activo');
  t.mock.method(bookingOffer,'bookingOfferCapability',()=>({version:1,required:true}));
  assert.deepEqual(record(await options(f)).offerPrecondition,{version:1,required:true});
  await rejected(await postOffer(f,randomUUID(),undefined,'11:00'),400,'PET_BOOKING_CLIENT_OUTDATED');
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  for(const expected of [undefined,String(caps.offerVersion)]){
    const replay=await postOffer(f,key,expected);assert.equal(replay.status,200);
    assert.equal(record(replay).operationId,record(created).operationId);
  }
  await rejected(await postOffer(f,key,String(caps.offerVersion),'11:00'),409,'PET_IDEMPOTENCY_CONFLICT');
  assert.ok(!('offerVersion' in record(await options(other))));
  await rejected(await postOffer(other,randomUUID(),String(caps.offerVersion)),400,'PET_BOOKING_INVALID');
  assert.equal((await post(other)).status,201);
  assert.deepEqual(await counts(f),{turnos:1,extras:0});
});

test('production pilot: other PET local retains identical options/UI contract and headerless active booking despite saved deposit',async()=>{
  const pilot=await fixture(),other=await fixture();
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='7500.00' WHERE id=?",[other.localId]);
  const before=await options(other);configure(pilot);const after=await options(other);
  assert.equal(after.status,200);assert.deepEqual(after.data,before.data);
  assert.ok(!('deposit' in record(after)));
  assert.ok(!('bookingContract' in record(after)));
  const created=await post(other);assert.equal(created.status,201);assert.equal(record(created).estado,'activo');
  assert.ok(!('operationId' in record(created)));
  const [financial]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=? AND deposit_required=1',[other.localId]);
  assert.equal(Number(financial.n),0);
});

test('production pilot: another authenticated customer of pelu2 keeps the free interface and cannot initiate pilot charges',async t=>{
  const f=await fixture();
  selectPrivateRolloutFixture(t,f.localId);
  const client=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Private fixture','1123452001')",[f.localId]);
  await q('INSERT INTO mascota_clientes(local_id,mascota_id,cliente_id) VALUES (?,?,?)',[f.localId,f.mascotaId,client.insertId]);
  const other={...f,clienteId:client.insertId,...await session(f.localId,client.insertId)};
  const before=await obtenerOpcionesReserva(other.localId,other.clienteId,other.mascotaId,'pelu2');
  configure(f);projectPrivateFixtureAsPelu2(t,f);
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  const after=await obtenerOpcionesReserva(other.localId,other.clienteId,other.mascotaId,'pelu2');
  assert.deepEqual(after,before);
  const turn=await crearTurnoPetDesdeSesion(context(other),'pelu2',body(other));assert.equal(turn.estado,'activo');
  const [financial]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_booking_operations WHERE local_id=? AND deposit_required=1',[f.localId]);
  assert.equal(Number(financial.n),0);
});

test('production pilot: authorized cohort sees fixed/unavailable deposit; no key or predeploy pending cannot create a free or paid booking',async t=>{
  const f=await fixture();configure(f);projectPrivateFixtureAsPelu2(t,f);
  selectPrivateRolloutFixture(t,f.localId);
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  const caps=await obtenerOpcionesReserva(f.localId,f.clienteId,f.mascotaId,'pelu2');
  assert.deepEqual(caps.bookingContract,{version:1,idempotencyRequired:true});
  assert.deepEqual(caps.deposit,{required:true,amount:'1.00',currency:'ARS',available:false});
  const code=(value:string)=>(error:unknown)=>error instanceof BookingOperationError&&error.code===value;
  await assert.rejects(crearTurnoPetDesdeSesion(context(f),'pelu2',body(f)),code('PET_BOOKING_CLIENT_OUTDATED'));
  await assert.rejects(crearTurnoPetIdempotenteDesdeSesion(context(f),'pelu2',body(f),randomUUID()),code('PET_DEPOSIT_NOT_READY'));
  assert.deepEqual(await counts(f),{turnos:0,extras:0});
  // ADMIN is outside the public pilot and continues its current no-payment flow.
  const manual=await admin(f);assert.equal(manual.status,201);assert.equal(record(manual).estado,'activo');
});

test('production pilot: BEAUTY public local response is byte-for-byte equivalent at DTO level',async()=>{
  const pilot=await fixture(),beauty=await fixture();
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?",[beauty.localId]);
  const route=`/api/public/local/${beauty.slug}`,before=await call(route);configure(pilot);const after=await call(route);
  assert.equal(before.status,200);assert.deepEqual(after,before);
});

const b2Apps=new Set<string>();
afterEach(async()=>{for(const app of b2Apps)await q('DELETE FROM mp_oauth_accounts WHERE application_id=?',[app]);b2Apps.clear();});
async function b2Public(t:TestContext){
  const f=await fixture(),key=randomBytes(32),applicationId=`9${Date.now()}${f.localId}`,sellerId='7712345';b2Apps.add(applicationId);
  const user=await q<ResultSetHeader>("INSERT INTO usuarios(local_id,email,rol) VALUES (?,?,'admin')",[f.localId,`${f.slug}@test.invalid`]);
  b2Users.push({id:user.insertId,localId:f.localId});
  const store=createMpOAuthStore(pool,new CredentialCipher('v1',new Map([['v1',key]])));
  const binding=await store.saveVerifiedGrant({localId:f.localId,userId:user.insertId,applicationId,environment:'production'},
    {sellerId,accessToken:'fixture-protected-access',refreshToken:'fixture-protected-refresh',scopes:['read','write','offline_access'],expiresInSeconds:3600,expectedRevision:0});
  configure(f);selectPrivateRolloutFixture(t,f.localId);
  Object.assign(process.env,{MP_DEPOSITS_CLIENT_ID:applicationId,MP_DEPOSITS_CLIENT_SECRET:'fixture-only',FRONTEND_URL:'https://fixture.test',
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:key.toString('base64'),PET_FINANCIAL_PILOT_BINDING_ID:String(binding.id),
     PET_FINANCIAL_PILOT_SELLER_ID:sellerId,PET_FINANCIAL_PILOT_CREATION_ENABLED:'true',PET_FINANCIAL_RECONCILIATION_ENABLED:'true'});
  await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  // Project only this private fixture's slug for real SQL; never rename the existing Docker pelu2.
  const args=(values?:unknown[])=>values?.map(value=>value==='pelu2'?f.slug:value);
  const projected=<T>(result:[T,unknown]):[T,unknown]=>[Array.isArray(result[0])?result[0].map(row=>row&&typeof row==='object'&&row.slug===f.slug?{...row,slug:'pelu2'}:row) as T:result[0],result[1]];
  const query=pool.query.bind(pool);
  t.mock.method(pool,'query',(async(sql:string,values?:unknown[])=>projected(await query(sql,args(values)))) as typeof pool.query);
  instrument(t,connection=>{const original=connection.query.bind(connection);
    t.mock.method(connection,'query',(async(sql:string,values?:unknown[])=>projected(await original(sql,args(values)))) as PoolConnection['query']);});
  return {f,applicationId,sellerId,userId:user.insertId};
}
async function b2Rows(f:Fixture){return q<RowDataPacket[]>('SELECT o.*,t.estado FROM pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id WHERE o.local_id=?',[f.localId]);}

test('2A settings: eligible buyer-scoped pilot is not general commercial availability',async t=>{
  const {f,userId}=await b2Public(t), publicFixture={...f,slug:'pelu2'};
  const route='/api/pet/admin/payments/settings';
  const auth=jwt.sign({userId,localId:f.localId,rol:'admin'},process.env.JWT_SECRET!,{expiresIn:'1m'});
  const headers={Authorization:`Bearer ${auth}`};
  const summary=(enabled:boolean)=>({pet_deposit_enabled:enabled,pet_deposit_amount:'1.00',currency:'ARS',mpConfigured:true,
    depositReadiness:'integration_unavailable',commercial:{version:1,connection:'linked',credentialStatus:'usable',
      serviceAvailable:false,effectiveStatus:enabled?'temporarily_unavailable':'disabled'}});

  const on=await call(route,{headers});
  assert.equal(on.status,200);assert.deepEqual(on.data,summary(true));

  const eligible=await options(publicFixture);
  assert.equal(eligible.status,200);
  assert.deepEqual(record(eligible).deposit,{required:true,amount:'1.00',currency:'ARS',available:true});
  const client=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Private fixture','1123452001')",[f.localId]);
  await q('INSERT INTO mascota_clientes(local_id,mascota_id,cliente_id) VALUES (?,?,?)',[f.localId,f.mascotaId,client.insertId]);
  const other={...publicFixture,clienteId:client.insertId,...await session(f.localId,client.insertId)};
  const denied=await bookingPolicy.readDepositIntegration(pool,f.localId,process.env,{...context(other),slug:other.slug});
  assert.equal(denied.readiness,'integration_unavailable');assert.equal(denied.payloadProfile,null);
  const free=await options(other);
  assert.equal(free.status,200);
  assert.deepEqual(record(free).deposit,{required:false,amount:null,currency:'ARS',available:true});

  const off=await call(route,{method:'PUT',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({pet_deposit_enabled:false,pet_deposit_amount:null})});
  assert.equal(off.status,200);assert.deepEqual(off.data,summary(false));
});

test('production pilot: HTTP uses locked preference for new bookings; explicit OFF stays free with either creation gate',async t=>{
  const {f}=await b2Public(t), publicFixture={...f,slug:'pelu2'};
  const setPreference=(enabled:boolean)=>q('UPDATE locales SET pet_deposit_enabled=? WHERE id=?',[Number(enabled),f.localId]);
  const freeOptions=async()=>{
    const response=await options(publicFixture);
    assert.equal(response.status,200);
    assert.deepEqual(record(response).bookingContract,{version:1,idempotencyRequired:false});
    assert.deepEqual(record(response).deposit,{required:false,amount:null,currency:'ARS',available:true});
  };
  const readiness=t.mock.method(bookingPolicy,'readDepositIntegration',async()=>{throw new Error('READINESS_FORBIDDEN_FOR_FREE_BOOKING');});
  process.env.PET_FINANCIAL_PILOT_CREATION_ENABLED='false';
  process.env.PET_FINANCIAL_RECONCILIATION_ENABLED='false';
  await setPreference(false);
  await freeOptions();
  await setPreference(true);
  rejected(await post(publicFixture),400,'PET_BOOKING_CLIENT_OUTDATED');
  assert.deepEqual(await counts(f),{turnos:0,extras:0});
  readiness.mock.restore();
  const blocked=await options(publicFixture);
  assert.equal(blocked.status,200);
  assert.deepEqual(record(blocked).deposit,{required:true,amount:'1.00',currency:'ARS',available:false});
  const keyed=(hora:string)=>call('/api/pet/public/pelu2/turnos',{method:'POST',headers:{Authorization:`Bearer ${f.secret}`,
    'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify(body(f,{hora}))});
  rejected(await keyed('10:00'),409,'PET_DEPOSIT_NOT_READY');
  await setPreference(false);
  const freeReadiness=t.mock.method(bookingPolicy,'readDepositIntegration',async()=>{throw new Error('READINESS_FORBIDDEN_FOR_FREE_BOOKING');});
  const legacy=await post(publicFixture); // The GET had required a deposit, but the locked preference now says OFF.
  assert.equal(legacy.status,201);assert.equal(record(legacy).estado,'activo');assert.ok(!('operationId' in record(legacy)));
  process.env.PET_FINANCIAL_RECONCILIATION_ENABLED='true';
  process.env.PET_FINANCIAL_PILOT_CREATION_ENABLED='true';
  await freeOptions();
  const current=await keyed('12:00');
  assert.equal(current.status,201);assert.equal(record(current).estado,'activo');
  const [row]=await b2Rows(f);
  assert.equal(row.id,record(current).operationId);assert.equal(row.deposit_required,0);assert.equal(row.order_payload,null);
  assert.equal(freeReadiness.mock.callCount(),0);
  const [events]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_financial_attempt_events WHERE local_id=?',[f.localId]);
  assert.equal(Number(events.n),0);
});

test('Orders stage 1: admin pause preserves own Checkout and reconciliation; resume uses the same runtime and history',async t=>{
  const {f,applicationId,sellerId,userId}=await b2Public(t);
  process.env.PET_FINANCIAL_PILOT_MAX_OPERATIONS='10';
  const localFetch=globalThis.fetch;
  let paid=false,posts=0;
  const provider:typeof fetch=async(url,init)=>{
    const target=new URL(String(url));
    if(target.hostname==='127.0.0.1')return localFetch(url,init);
    assert.equal(target.hostname,'api.mercadopago.com');
    assert.match(target.pathname,/^\/v1\/orders(?:\/ORD_.*)?$/);
    const id=init?.method==='POST'?JSON.parse(String(init.body)).external_reference:target.pathname.slice(target.pathname.lastIndexOf('/')+5);
    if(init?.method==='POST')posts++;
    return Response.json({id:`ORD_${id}`,type:'online',user_id:sellerId,integration_data:{application_id:applicationId},external_reference:id,
      currency:'ARS',total_amount:'1.00',processing_mode:'manual',capture_mode:'automatic',status:paid?'processed':'created',status_detail:paid?'accredited':'created',
      checkout_url:`https://www.mercadopago.com.ar/checkout/v1/redirect?p=${id}`,...(paid?{total_paid_amount:'1.00',transactions:{
        payments:[{id:'PAY1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]}}:{})});
  };
  t.mock.method(globalThis,'fetch',provider);
  const runtime=createPetFinancialRuntime({db:pool,env:process.env,fetchImpl:provider})!;
  const created=await crearReservaPublicaIdempotente(context(f),'pelu2',body(f),randomUUID());
  const first=created.receipt;assert.equal(first.checkout.status,'ready');
  const second=()=>crearTurnoPetIdempotenteDesdeSesion(context(f),'pelu2',body(f,{hora:'12:00'}),randomUUID());
  const denied=(error:unknown)=>error instanceof BookingOperationError&&error.code==='PET_DEPOSIT_NOT_READY';
  await assert.rejects(second(),denied); // Sequential slot, even with settings ON.
  const auth=jwt.sign({userId,localId:f.localId,rol:'admin'},process.env.JWT_SECRET!,{expiresIn:'1m'});
  const settings=async(enabled:boolean)=>{
    const result=await call('/api/pet/admin/payments/settings',{method:'PUT',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json'},
      body:JSON.stringify({pet_deposit_enabled:enabled,pet_deposit_amount:'1.00'})});
    assert.equal(result.status,200);assert.equal(record(result).pet_deposit_enabled,enabled);assert.equal(record(result).pet_deposit_amount,'1.00');
  };
  await settings(false);
  const free=await crearReservaPublicaIdempotente(context(f),'pelu2',body(f,{hora:'11:00'}),randomUUID());
  assert.equal(free.receipt.estado,'activo');assert.equal(free.receipt.deposit.required,false);
  assert.deepEqual((await getOwnBookingReceipt(context(f),'pelu2',first.operationId)).checkout,first.checkout);
  paid=true;await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE local_id=? AND id=?',[f.localId,first.operationId]);
  assert.equal((await runtime.reconciler.runOperation(f.localId,first.operationId)).status,'processed');
  const done=await getOwnBookingReceipt(context(f),'pelu2',first.operationId);
  assert.equal(done.deposit.paymentStatus,'paid');assert.equal(done.checkout.status,'closed');
  assert.equal((await b2Rows(f)).filter(row=>row.deposit_required===1).length,1);
  await settings(true);const next=await second();assert.equal(next.receipt.checkout.status,'generating');
  paid=false;assert.equal((await runtime.dispatcher.dispatchCreation(f.localId,next.receipt.operationId)).status,'ready');
  assert.equal(posts,2);assert.equal((await b2Rows(f)).filter(row=>row.deposit_required===1).length,2);
  await settings(false);
  await q(`UPDATE pet_booking_operations o JOIN turnos t ON t.id=o.turno_id AND t.local_id=o.local_id
    SET o.created_at=TIMESTAMPADD(SECOND,-901,UTC_TIMESTAMP(3)),o.expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)),
      t.pet_deposit_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE o.local_id=? AND o.id=?`,[f.localId,next.receipt.operationId]);
  const expired=await getOwnBookingReceipt(context(f),'pelu2',next.receipt.operationId);
  assert.equal(expired.checkout.status,'closed');assert.equal(expired.checkout.url,null);
});

test('Orders stage 1: options -> committed hold -> one Order without preflight -> verified active receipt',async t=>{
  const {f,applicationId,sellerId}=await b2Public(t);let active=0;const calls:string[]=[];
  instrument(t,connection=>{
    const begin=connection.beginTransaction.bind(connection),commit=connection.commit.bind(connection),rollback=connection.rollback.bind(connection);
    t.mock.method(connection,'beginTransaction',async()=>{await begin();active++;});
    t.mock.method(connection,'commit',async()=>{await commit();active--;});
    t.mock.method(connection,'rollback',async()=>{await rollback();active=Math.max(0,active-1);});
  });
  let paid=false;
  t.mock.method(globalThis,'fetch',async(url:string|URL|Request,init?:RequestInit)=>{
    const target=String(url);assert.equal(new URL(target).hostname,'api.mercadopago.com');calls.push(`${init?.method} ${target}`);
    assert.equal(active,0,'Provider I/O cannot run inside any booking/admission transaction');
    const [op]=await b2Rows(f);assert.ok(op);assert.equal(op.estado,'pendiente_pago');
    if(init?.method==='POST'){assert.ok(op.create_admitted_at);assert.equal(init.body,op.order_payload);}
    return Response.json({id:`ORD_${op.id}`,type:'online',user_id:sellerId,integration_data:{application_id:applicationId},external_reference:op.id,
      currency:'ARS',total_amount:'1.00',processing_mode:'manual',capture_mode:'automatic',status:paid?'processed':'created',status_detail:paid?'accredited':'created',
      checkout_url:'https://www.mercadopago.com.ar/checkout/v1/redirect?p=fixture',...(paid?{total_paid_amount:'1.00',transactions:{
        payments:[{id:'PAY1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00'}],refunds:[],chargebacks:[]}}:{})});
  });
  const caps=await obtenerOpcionesReserva(f.localId,f.clienteId,f.mascotaId,'pelu2');
  assert.deepEqual(caps.deposit,{required:true,amount:'1.00',currency:'ARS',available:true});assert.equal(calls.length,0);
  const key=randomUUID(),created=await crearReservaPublicaIdempotente(context(f),'pelu2',body(f),key);
  assert.equal(created.receipt.estado,'pendiente_pago');assert.equal(created.receipt.checkout.status,'ready');assert.equal(created.receipt.deposit.paymentStatus,'none');
  assert.deepEqual(calls,['POST https://api.mercadopago.com/v1/orders']);
  assert.equal((await b2Rows(f)).length,1);
  const journal=await q<RowDataPacket[]>(`SELECT kind,phase FROM pet_financial_attempt_events WHERE local_id=? AND operation_id=?`,
    [f.localId,created.receipt.operationId]);
  assert.ok(journal.some(event=>event.kind==='create'&&event.phase==='started'));
  assert.ok(journal.some(event=>event.kind==='create'&&event.phase==='result'));
  assert.equal(journal.some(event=>event.kind==='get'),false);
  assert.equal((await obtenerOpcionesReserva(f.localId,f.clienteId,f.mascotaId,'pelu2')).deposit?.available,false);
  process.env.PET_FINANCIAL_PILOT_CREATION_ENABLED='false';await q('UPDATE locales SET pet_deposit_enabled=0 WHERE id=?',[f.localId]);
  const replay=await crearReservaPublicaIdempotente(context(f),'pelu2',body(f),key);assert.equal(replay.replay,true);assert.equal(replay.receipt.operationId,created.receipt.operationId);
  assert.deepEqual(replay.receipt.deposit,created.receipt.deposit);
  assert.equal(calls.length,1);paid=true;
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[created.receipt.operationId,f.localId]);
  const runtime=createPetFinancialRuntime({db:pool,env:process.env})!;assert.equal((await runtime.reconciler.runCycle()).processed,1);
  const final=await getOwnBookingReceipt(context(f),'pelu2',created.receipt.operationId);
  assert.equal(final.estado,'activo');assert.equal(final.deposit.paymentStatus,'paid');assert.equal(final.checkout.status,'closed');
  assert.deepEqual(calls,['POST https://api.mercadopago.com/v1/orders',`GET https://api.mercadopago.com/v1/orders/ORD_${created.receipt.operationId}`]);
  process.env.PET_FINANCIAL_PILOT_MAX_OPERATIONS='10';
  process.env.PET_FINANCIAL_PILOT_CREATION_ENABLED='true';
  await q('UPDATE locales SET pet_deposit_enabled=1 WHERE id=?',[f.localId]);
  assert.equal((await obtenerOpcionesReserva(f.localId,f.clienteId,f.mascotaId,'pelu2')).deposit?.available,true);
  await q(`UPDATE pet_booking_operations SET requires_review=1,review_reason='REMOTE_UNCERTAIN',review_opened_at=UTC_TIMESTAMP(3)
    WHERE id=? AND local_id=?`,[created.receipt.operationId,f.localId]);
  assert.deepEqual((await obtenerOpcionesReserva(f.localId,f.clienteId,f.mascotaId,'pelu2')).deposit,
    {required:true,amount:'1.00',currency:'ARS',available:false});
  await assert.rejects(crearTurnoPetIdempotenteDesdeSesion(context(f),'pelu2',body(f,{hora:'12:00'}),randomUUID()),
    (error:unknown)=>error instanceof BookingOperationError&&error.code==='PET_DEPOSIT_NOT_READY');
  assert.equal((await b2Rows(f)).length,1);
});

test('B2 public: with settings ON, closed gates, wrong amount and used quota never produce free fallback or another financial row',async t=>{
  const {f}=await b2Public(t);let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;throw new Error('HTTP_FORBIDDEN');});
  for(const setting of ['gate','amount'] as const){
    if(setting==='gate')process.env.PET_FINANCIAL_PILOT_CREATION_ENABLED='false';
    if(setting==='amount')await q("UPDATE locales SET pet_deposit_amount='2.00' WHERE id=?",[f.localId]);
    assert.equal((await obtenerOpcionesReserva(f.localId,f.clienteId,f.mascotaId,'pelu2')).deposit?.available,false);
    await assert.rejects(crearTurnoPetIdempotenteDesdeSesion(context(f),'pelu2',body(f),randomUUID()),
      (error:unknown)=>error instanceof BookingOperationError&&error.code==='PET_DEPOSIT_NOT_READY');
    assert.deepEqual(await counts(f),{turnos:0,extras:0});assert.equal((await b2Rows(f)).length,0);
    process.env.PET_FINANCIAL_PILOT_CREATION_ENABLED='true';
    await q("UPDATE locales SET pet_deposit_enabled=1,pet_deposit_amount='1.00' WHERE id=?",[f.localId]);
  }
  const created=await crearTurnoPetIdempotenteDesdeSesion(context(f),'pelu2',body(f),randomUUID());
  await assert.rejects(crearTurnoPetIdempotenteDesdeSesion(context(f),'pelu2',body(f,{hora:'12:00'}),randomUUID()),BookingOperationError);
  assert.equal((await b2Rows(f)).length,1);assert.equal(created.receipt.checkout.status,'generating');assert.equal(calls,0);
});

test('Orders stage 1: gate or contract change after INSERT rolls back hold and extras before COMMIT',async t=>{
  const {f}=await b2Public(t);let change='gate';
  instrument(t,connection=>{const query=connection.query.bind(connection);
    t.mock.method(connection,'query',(async(sql:string,values?:unknown[])=>{
      const result=await query(sql,values);
      if(sql.includes('INSERT INTO pet_booking_operations')){
        if(change==='gate')process.env.PET_FINANCIAL_PILOT_CREATION_ENABLED='false';else process.env.PET_FINANCIAL_PILOT_MAX_OPERATIONS='2';
      }return result;
    }) as PoolConnection['query']);});
  for(change of ['gate','budget']){
    process.env.PET_FINANCIAL_PILOT_CREATION_ENABLED='true';process.env.PET_FINANCIAL_PILOT_MAX_OPERATIONS='1';
    await assert.rejects(crearTurnoPetIdempotenteDesdeSesion(context(f),'pelu2',body(f,{extraIds:f.extraIds}),randomUUID()),BookingOperationError);
    assert.deepEqual(await counts(f),{turnos:0,extras:0});assert.equal((await b2Rows(f)).length,0);
    const [events]=await q<RowDataPacket[]>('SELECT COUNT(*) AS n FROM pet_financial_attempt_events WHERE local_id=?',[f.localId]);assert.equal(Number(events.n),0);
  }
});
