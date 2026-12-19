import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { ResultSetHeader } from 'mysql2/promise';
import { mountPetBackend } from './pet.bootstrap';
import { hashOpaqueSecret } from './session/opaqueSecret';
import { selectPrivateRolloutFixture } from './shared/rolloutScope.test-support';
import { bindFixtureScope, cipher, fixture, harness, operation, q, response, state, type Fixture } from './payments/financial.test-support';
import { PET_HOLD_EXPIRATION_CRON } from './payments/holds.scheduler';
import { PET_FINANCIAL_RECONCILIATION_CRON } from './payments/orders.reconcile.scheduler';

const loopback=globalThis.fetch;
const jwtKey='pet-bootstrap-fixture-jwt',webhookSecret='pet-bootstrap-fixture-webhook';
const date='2099-10-20';
harness();

async function session(f:Fixture,clientId=f.clienteId){
  const token=randomBytes(32).toString('base64url');
  await q(`INSERT INTO pet_client_sessions(local_id,cliente_id,token_hash,created_at,expires_at)
    VALUES (?,?,?,UTC_TIMESTAMP(3),TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3)))`,[f.localId,clientId,hashOpaqueSecret(token)]);
  return token;
}
async function bookable(f:Fixture){
  await q("UPDATE locales SET activo=1,suscripcion_estado='activo',suscripcion_vencimiento='2099-12-31' WHERE id=?",[f.localId]);
  await q('UPDATE mascotas SET activo=1,reserva_online_habilitada=1 WHERE id=? AND local_id=?',[f.mascotaId,f.localId]);
  await q('INSERT INTO mascota_clientes(local_id,mascota_id,cliente_id) VALUES (?,?,?)',[f.localId,f.mascotaId,f.clienteId]);
  await q('INSERT INTO mascota_servicios(local_id,mascota_id,servicio_id,duracion_minutos) VALUES (?,?,?,60)',[f.localId,f.mascotaId,f.servicioId]);
  await q("INSERT INTO horarios_local(local_id,dia_semana,hora_inicio,hora_fin) VALUES (?,?,'09:00','15:00')",
    [f.localId,new Date(`${date}T00:00:00Z`).getUTCDay()]);
  return {...f,token:await session(f),admin:jwt.sign({localId:f.localId,userId:f.ctx.userId,rol:'admin'},jwtKey),
    selection:{mascotaId:f.mascotaId,servicioId:f.servicioId,extraIds:[],fecha:date,hora:'10:00'}};
}
type Buyer=Awaited<ReturnType<typeof bookable>>;
const publicPath=(f:Buyer)=>`/api/pet/public/${f.slug}`;
const adminPath='/api/pet/admin',settingsPath=`${adminPath}/payments/settings`,operationsPath=`${adminPath}/payments/operations`;
const offerPath=(f:Buyer)=>`${publicPath(f)}/mascotas/${f.mascotaId}/opciones-reserva`;
const adminSlots=`${adminPath}/disponibilidad`;
const amount='12.34';
const config=(b:Buyer,fetchImpl:typeof fetch,flags:{admissionEnabled?:boolean;executionEnabled?:boolean}={})=>
  ({localId:b.localId,config:b.config,cipher,fetchImpl,webhookSecret,...flags});

async function http(t:TestContext,composition?:Parameters<typeof mountPetBackend>[2],env:Parameters<typeof mountPetBackend>[1]={NODE_ENV:'test'}){
  const app=express();app.use(express.json());
  const workers=mountPetBackend(app,env,composition);
  const ticks=new Map<string,()=>Promise<void>>();
  const tasks=workers.startWorkers((name,callback)=>{ticks.set(name,callback);return {stop:()=>ticks.delete(name)};});
  const server=app.listen(0,'127.0.0.1');
  async function stop(){
    tasks.stop();
    if (server.listening){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  }
  t.after(stop);
  await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const {port}=address;
  async function call(path:string,token?:string,method='GET',body?:object,headers:Record<string,string>={}){
    const res=await loopback(`http://127.0.0.1:${port}${path}`,{method,signal:AbortSignal.timeout(8000),
      headers:{...(token?{Authorization:`Bearer ${token}`} : {}),...(body?{'Content-Type':'application/json'}:{}),...headers},
      body:body?JSON.stringify(body):undefined});
    return {status:res.status,body:res.headers.get('content-type')?.includes('json')?await res.json():await res.text()};
  }
  const post=(b:Buyer,body:object,key:string)=>call(`${publicPath(b)}/turnos`,b.token,'POST',body,{'Idempotency-Key':key});
  return {call,post,ticks,stop};
}

function webhook(api:Awaited<ReturnType<typeof http>>,id:string,valid=true){
  const ts=String(Math.floor(Date.now()/1000)),requestId='fixture-commercial-order';
  const sig=createHmac('sha256',valid?webhookSecret:'fixture-mismatch')
    .update(`id:${id.toLowerCase()};request-id:${requestId};ts:${ts};`).digest('hex');
  return api.call(`/api/mercadopago/webhooks?data.id=${id}`,undefined,'POST',{type:'order',data:{id}},
    {'x-request-id':requestId,'x-signature':`ts=${ts},v1=${sig}`});
}

test('arranque cerrado: sin opt-in conserva legacy; scope explícito conserva contrato con ambos gates OFF',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey,PET_FINANCIAL_PILOT_LOCAL_ID:undefined});
  const b=await bookable(await fixture()),other=await bookable(await fixture(b.ctx.applicationId,'7712346'));
  const transport=t.mock.fn<typeof fetch>(async()=>assert.fail('Unexpected provider I/O'));
  const defaultApi=await http(t);
  assert.equal((await defaultApi.call(settingsPath,b.admin)).body.commercial,undefined);
  assert.equal((await defaultApi.call(`${publicPath(b)}/session/me`,b.token)).body.cliente.id,undefined);
  assert.equal(defaultApi.ticks.size,0);
  assert.throws(()=>mountPetBackend(express(),{NODE_ENV:'production'},config(b,transport)),/PET_FINANCIAL_CONFIGURATION_UNAVAILABLE/);
  assert.throws(()=>mountPetBackend(express(),{NODE_ENV:'test',PET_COMMERCIAL_LOCAL_ID:String(b.localId)}),/PET_FINANCIAL_CONFIGURATION_UNAVAILABLE/);
  assert.throws(()=>mountPetBackend(express(),{NODE_ENV:'test'},{...config(b,transport),localId:8}),/PET_FINANCIAL_CONFIGURATION_UNAVAILABLE/);

  const api=await http(t,undefined,{
    NODE_ENV:'test',DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db',
    PET_COMMERCIAL_LOCAL_ID:String(b.localId),MP_DEPOSITS_CLIENT_ID:b.ctx.applicationId,
    MP_DEPOSITS_CLIENT_SECRET:'fixture-only',MP_DEPOSITS_ENVIRONMENT:'test',FRONTEND_URL:b.config.frontendUrl,
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64'),
  });
  assert.deepEqual([...api.ticks.keys()],[PET_HOLD_EXPIRATION_CRON]);
  const set=(enabled:boolean)=>api.call(settingsPath,b.admin,'PUT',{pet_deposit_enabled:enabled,pet_deposit_amount:enabled?amount:null});
  assert.equal((await set(true)).body.commercial.serviceAvailable,false);
  const offer=(await api.call(offerPath(b),b.token)).body;
  assert.equal(offer.deposit.required,true);assert.equal(offer.deposit.available,false);
  assert.deepEqual(await api.post(b,{...b.selection,expectedOfferVersion:offer.offerVersion},randomUUID()),
    {status:409,body:{error:'PET_DEPOSIT_NOT_READY'}});
  assert.deepEqual(await q('SELECT id FROM turnos WHERE local_id=?',[b.localId]),[]);
  assert.equal((await webhook(api,'ORD_fixture')).status,503);
  assert.equal((await api.call(settingsPath,other.admin)).body.commercial,undefined);
  assert.equal((await api.call(`${publicPath(other)}/reservas`,other.token)).status,404);
  const off=await set(false);assert.equal(off.body.pet_deposit_amount,amount);
  const free=await api.call(`${publicPath(b)}/turnos`,b.token,'POST',b.selection);
  assert.equal(free.status,201);assert.equal(free.body.estado,'activo');
});

test('composición de un PET no piloto: agenda, recibo/replay y continuidad de Orders tras pausar admisión',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey,PET_FINANCIAL_PILOT_LOCAL_ID:undefined});
  const b=await bookable(await fixture()),outside=await bookable(await fixture(b.ctx.applicationId,'7712346'));
  const foreign=await operation(outside,-1),foreignOrder=`ORD_${foreign.id}`;
  await q(`UPDATE pet_booking_operations SET order_id=?,create_admitted_at=created_at,checkout_state='ready',
    next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[foreignOrder,foreign.id,outside.localId]);
  const otherBuyer=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Otro','1123452001')",[b.localId]);
  const otherToken=await session(b,otherBuyer.insertId),secondDevice=await session(b);
  const transport=t.mock.fn<typeof fetch>(async(url,init)=>{
    const method=init?.method;
    assert.ok(method==='POST'||method==='GET');
    assert.ok(new Headers(init?.headers).get('authorization')===`Bearer ${b.grant.accessToken}`);
    const id=method==='POST'?JSON.parse(String(init?.body)).external_reference as string
      :new URL(String(url)).pathname.split('/').pop()?.replace(/^ORD_/,'');
    assert.ok(id);
    const [stored]=await q('SELECT create_admitted_at FROM pet_booking_operations WHERE id=? AND local_id=?',[id,b.localId]);
    assert.ok(stored?.create_admitted_at);
    return Response.json(response(b,{id},{total_amount:amount,...(method==='GET'?{
      status:'processed',status_detail:'accredited',total_paid_amount:amount,
      transactions:{payments:[{id:'P1',status:'processed',status_detail:'accredited',amount,paid_amount:amount,currency:'ARS'}],refunds:[],chargebacks:[]},
    }:{})}));
  });
  const active=await http(t,config(b,transport,{admissionEnabled:true,executionEnabled:true}));
  const {body:settings}=await active.call(settingsPath,b.admin,'PUT',{pet_deposit_enabled:true,pet_deposit_amount:amount});
  assert.equal(settings.commercial.effectiveStatus,'active');
  const {body:offer}=await active.call(offerPath(b),b.token);
  const book=async(hora:string)=>{
    const key=randomUUID(),selection={...b.selection,hora};
    const result=await active.post(b,{...selection,expectedOfferVersion:offer.offerVersion},key);
    assert.equal(result.status,201);assert.equal(result.body.checkout.status,'ready');
    return {id:result.body.operationId as string,key,selection};
  };
  const held=await book('10:00'),late=await book('12:00');
  const [{ttl}]=await q('SELECT TIMESTAMPDIFF(SECOND,created_at,expires_at) AS ttl FROM pet_booking_operations WHERE id=? AND local_id=?',[held.id,b.localId]);
  assert.equal(ttl,900);
  const query=`mascotaId=${b.mascotaId}&servicioId=${b.servicioId}&fecha=${date}`;
  async function hasSlot(api:Awaited<ReturnType<typeof http>>,mode:'admin'|'public',hora:string){
    const result=mode==='admin'?await api.call(`${adminSlots}?${query}`,b.admin):await api.call(`${publicPath(b)}/disponibilidad`,b.token,
      'POST',{mascotaId:b.mascotaId,servicioId:b.servicioId,extraIds:[],fecha:date});
    assert.equal(result.status,200);return result.body.slots.some((slot:{horaInicio:string})=>slot.horaInicio===hora);
  }
  for(const mode of ['admin','public'] as const)assert.equal(await hasSlot(active,mode,'10:00'),false);
  const adminCreate=(hora:string)=>active.call(`${adminPath}/turnos`,b.admin,'POST',{...b.selection,clienteId:b.clienteId,hora});
  assert.equal((await adminCreate('10:00')).status,409);
  const adminBooking=await adminCreate('14:00');assert.equal(adminBooking.status,201);
  const reschedule=`${adminPath}/turnos/${adminBooking.body.id}`;
  const rescheduleSlots=await active.call(`${reschedule}/disponibilidad?fecha=${date}`,b.admin);
  assert.equal(rescheduleSlots.status,200);
  assert.equal(rescheduleSlots.body.slots.some((slot:{horaInicio:string})=>slot.horaInicio==='10:00'),false);
  assert.equal((await active.call(`${reschedule}/reprogramar`,b.admin,'PATCH',{fecha:date,hora:'10:00'})).status,409);
  const cancelled=await book('09:00');
  const cancelledRow=await state(b,cancelled);
  assert.equal((await active.call(`${adminPath}/turnos/${cancelledRow.turno_id}/cancelar`,b.admin,'PATCH')).status,200);
  assert.equal((await state(b,cancelled)).cancellation_reason,'admin');
  await active.stop();

  const paused=await http(t,config(b,transport,{executionEnabled:true}));
  const {body:pausedSettings}=await paused.call(settingsPath,b.admin);
  assert.equal(pausedSettings.pet_deposit_enabled,true);assert.equal(pausedSettings.commercial.serviceAvailable,false);
  assert.deepEqual(await paused.post(b,{...b.selection,hora:'11:00',expectedOfferVersion:offer.offerVersion},randomUUID()),
    {status:409,body:{error:'PET_DEPOSIT_NOT_READY'}});
  assert.equal((await paused.call(`${publicPath(b)}/session/me`,secondDevice)).body.cliente.id,b.clienteId);
  const reservations=`${publicPath(b)}/reservas`;
  assert.ok((await paused.call(reservations,secondDevice)).body.items.some((item:{operationId:string})=>item.operationId===held.id));
  assert.deepEqual((await paused.call(reservations,otherToken)).body.items,[]);
  assert.equal((await paused.call(`${reservations}/${held.id}`,otherToken)).status,404);
  assert.equal((await paused.call(`${publicPath(outside)}/reservas/${held.id}`,outside.token)).status,404);
  assert.equal((await paused.call(`${operationsPath}/${held.id}`,outside.admin)).status,404);
  assert.equal((await paused.call(`${operationsPath}?review=all`,b.admin)).body.items.length,3);
  assert.equal((await paused.call(`${operationsPath}/${held.id}/reconcile`,b.admin,'POST',{})).status,202);
  const replay=await paused.post({...b,token:secondDevice},held.selection,held.key);
  assert.equal(replay.status,200);assert.equal(replay.body.operationId,held.id);
  assert.equal(transport.mock.callCount(),3);

  // Age only this fixture (all three timestamps together); tick the real scheduled hold runner.
  await q(`UPDATE turnos t JOIN pet_booking_operations o ON o.turno_id=t.id AND o.local_id=t.local_id
    SET t.pet_deposit_expires_at=TIMESTAMPADD(SECOND,-901,o.expires_at),
        o.created_at=TIMESTAMPADD(SECOND,-901,o.created_at),o.expires_at=TIMESTAMPADD(SECOND,-901,o.expires_at)
    WHERE o.id=? AND o.local_id=?`,[late.id,b.localId]);
  const expire=paused.ticks.get(PET_HOLD_EXPIRATION_CRON);assert.ok(expire);await expire();
  const expired=await state(b,late);
  assert.equal(expired.estado,'cancelado');assert.equal(expired.cancellation_reason,'expired');assert.equal(expired.payment_state,'none');
  for(const mode of ['admin','public'] as const)assert.equal(await hasSlot(paused,mode,'12:00'),true);

  const orderId=`ORD_${held.id}`,before=(await state(b,held)).reconcile_generation;
  assert.equal((await webhook(paused,orderId,false)).status,401);
  assert.equal((await state(b,held)).reconcile_generation,before);
  assert.equal((await webhook(paused,foreignOrder)).status,200);
  assert.equal((await state(outside,foreign)).reconcile_generation,0);
  assert.equal((await webhook(paused,orderId)).status,200);
  assert.equal((await state(b,held)).reconcile_generation,before+1);
  const reconcile=paused.ticks.get(PET_FINANCIAL_RECONCILIATION_CRON);assert.ok(reconcile);await reconcile();
  const paid=await state(b,held),latePaid=await state(b,late),foreignAfter=await state(outside,foreign);
  assert.equal(paid.estado,'activo');assert.equal(paid.accredited_amount,amount);assert.equal(paid.binding_id,b.bindingId);
  assert.equal(latePaid.estado,'cancelado');assert.equal(latePaid.review_reason,'PAYMENT_LATE');assert.equal(latePaid.accredited_amount,amount);
  assert.equal(foreignAfter.estado,'pendiente_pago');assert.equal(foreignAfter.reconcile_generation,0);assert.equal(foreignAfter.last_attempt_at,null);
  assert.deepEqual(transport.mock.calls.map(({arguments:[,init]})=>init?.method),['POST','POST','POST','GET','GET','GET']);
  assert.equal((await paused.call(`${reservations}/${held.id}`,secondDevice)).body.estado,'activo');
  const {body:detail}=await paused.call(`${operationsPath}/${late.id}`,b.admin);
  assert.equal(detail.reservation.estado,'cancelado');assert.equal(detail.deposit.paymentStatus,'paid');
  await paused.stop();

  const readOnly=await http(t,config(b,transport));
  assert.deepEqual([...readOnly.ticks.keys()],[PET_HOLD_EXPIRATION_CRON]);
  assert.equal((await readOnly.call(`${reservations}/${late.id}`,secondDevice)).status,200);
  assert.equal((await readOnly.call(`${operationsPath}/${late.id}`,b.admin)).status,200);
  assert.deepEqual(await readOnly.call(`${operationsPath}/${late.id}/reconcile`,b.admin,'POST',{}),
    {status:409,body:{error:'PET_INTEGRATION_UNAVAILABLE'}});
  assert.equal(transport.mock.callCount(),6);
});

test('VERIFY: el arranque sin opt-in conserva el barrido del selector piloto',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey});
  const pilot=await bookable(await fixture()),outside=await bookable(await fixture(pilot.ctx.applicationId,'7712346'));
  selectPrivateRolloutFixture(t,pilot.localId);
  const selected=await operation(pilot,-1),foreign=await operation(outside,-1);
  const api=await http(t,undefined,{NODE_ENV:'test',PET_FINANCIAL_PROFILE:'disabled',PET_FINANCIAL_PILOT_LOCAL_ID:String(pilot.localId)});
  assert.deepEqual([...api.ticks.keys()],[PET_HOLD_EXPIRATION_CRON]);
  assert.equal((await api.call(`${publicPath(pilot)}/session/me`,pilot.token)).body.cliente.id,pilot.clienteId);
  assert.equal((await api.call(`${publicPath(outside)}/session/me`,outside.token)).body.cliente.id,undefined);
  const expire=api.ticks.get(PET_HOLD_EXPIRATION_CRON);assert.ok(expire);await expire();
  assert.equal((await state(pilot,selected)).cancellation_reason,'expired');
  assert.equal((await state(outside,foreign)).estado,'pendiente_pago');
});

test('VERIFY: con ejecución OFF, los holds vigentes y vencidos conservan su alcance y la sesión su autoridad',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey,PET_FINANCIAL_PILOT_LOCAL_ID:undefined});
  const b=await bookable(await fixture()),outside=await bookable(await fixture(b.ctx.applicationId,'7712346'));
  const expired=await operation(b,-1),foreign=await operation(outside,-1);
  const orderId=`ORD_${expired.id}`;
  await q(`UPDATE pet_booking_operations SET order_id=?,create_admitted_at=created_at,checkout_state='ready',
    next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[orderId,expired.id,b.localId]);
  const transport=t.mock.fn<typeof fetch>(async()=>assert.fail('Unexpected provider I/O'));
  const api=await http(t,config(b,transport,{admissionEnabled:true,executionEnabled:false}));
  const reservations=`${publicPath(b)}/reservas`;
  assert.equal((await api.call(`${publicPath(b)}/session/me`,outside.token)).status,401);
  assert.equal((await api.call(reservations,outside.token)).status,401);
  assert.equal((await api.call(`${operationsPath}/${expired.id}`,b.token)).status,401);
  assert.equal((await api.call(`${operationsPath}/${expired.id}`,b.admin)).status,200);
  assert.equal((await webhook(api,orderId)).status,503);
  assert.equal((await state(b,expired)).reconcile_generation,0);
  assert.deepEqual([...api.ticks.keys()],[PET_HOLD_EXPIRATION_CRON]);
  const expire=api.ticks.get(PET_HOLD_EXPIRATION_CRON);assert.ok(expire);await expire();
  const row=await state(b,expired);
  assert.equal(row.estado,'cancelado');assert.equal(row.payment_state,'none');assert.equal(row.order_id,orderId);
  assert.equal((await state(outside,foreign)).estado,'pendiente_pago');
  assert.equal((await api.call(`${reservations}/${expired.id}`,b.token)).body.estado,'cancelado');

  const live=await operation(b);
  const free=await api.call(settingsPath,b.admin,'PUT',{pet_deposit_enabled:false,pet_deposit_amount:null});
  assert.equal(free.status,200);
  assert.deepEqual(await api.post(b,b.selection,randomUUID()),{status:409,body:{error:'PET_SLOT_UNAVAILABLE'}});
  assert.equal((await api.call(`${adminPath}/turnos`,b.admin,'POST',{...b.selection,clienteId:b.clienteId})).status,409);
  assert.equal((await state(b,live)).estado,'pendiente_pago');
  assert.equal(transport.mock.callCount(),0);
});

test('retrabajo: la agenda ocupa holds de otra app o ambiente del mismo local sin adquirir autoridad financiera',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey,PET_FINANCIAL_PILOT_LOCAL_ID:undefined});
  const b=await bookable(await fixture());
  const outside=await bookable(await fixture(b.ctx.applicationId,'7712346'));
  const otherApp={...b,...await bindFixtureScope(b)};
  const otherEnvironment={...b,...await bindFixtureScope(b,b.ctx.applicationId,'production')};
  const appHold=await operation(otherApp), envHold=await operation(otherEnvironment);
  const ownExpired=await operation(b,-2), outsideHold=await operation(outside);
  async function position(f:Fixture,op:typeof appHold,hora:string,fin:string){
    await q('UPDATE turnos SET hora=?,hora_fin=? WHERE id=? AND local_id=?',[hora,fin,op.turnoId,f.localId]);
  }
  await position(b,envHold,'11:00','12:00');
  await position(b,ownExpired,'12:00','13:00');
  await position(outside,outsideHold,'13:00','14:00');
  const foreign=[[b,appHold],[b,envHold],[outside,outsideHold]] as const;
  for(const [f,op] of [...foreign,[b,ownExpired] as const]){
    await q(`UPDATE pet_booking_operations SET order_id=?,create_admitted_at=created_at,checkout_state='ready',
      next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,[`ORD_${op.id}`,op.id,f.localId]);
  }
  const foreignState=()=>Promise.all(foreign.map(([f,op])=>state(f,op)));
  const liveState=await foreignState();
  const transport=t.mock.fn<typeof fetch>(async()=>assert.fail('Unexpected provider I/O'));
  const readOnly=await http(t,config(b,transport));
  const expire=readOnly.ticks.get(PET_HOLD_EXPIRATION_CRON);assert.ok(expire);await expire();
  const expired=await state(b,ownExpired);
  assert.equal(expired.estado,'cancelado');assert.equal(expired.cancellation_reason,'expired');
  assert.equal(expired.payment_state,'none');assert.equal(expired.order_id,`ORD_${ownExpired.id}`);
  assert.equal(expired.binding_id,b.bindingId);assert.equal(expired.account_id,b.accountId);
  const consulta={mascotaId:b.mascotaId,servicioId:b.servicioId,extraIds:[],fecha:date};
  const params=`mascotaId=${b.mascotaId}&servicioId=${b.servicioId}&fecha=${date}`;
  type Api=Awaited<ReturnType<typeof http>>;
  const adminCreate=(api:Api,hora:string)=>api.call(`${adminPath}/turnos`,b.admin,'POST',{...b.selection,clienteId:b.clienteId,hora});
  const movable=await adminCreate(readOnly,'14:00');
  assert.equal(movable.status,201);
  const reschedule=`${adminPath}/turnos/${movable.body.id}`;
  async function assertSlots(api:Api,occupied:boolean){
    const views=await Promise.all([
      api.call(`${publicPath(b)}/disponibilidad`,b.token,'POST',consulta),
      api.call(`${adminSlots}?${params}`,b.admin),
      api.call(`${reschedule}/disponibilidad?fecha=${date}`,b.admin),
    ]);
    for(const view of views){
      assert.equal(view.status,200);
      const has=(hora:string)=>view.body.slots.some((slot:{horaInicio:string})=>slot.horaInicio===hora);
      assert.equal(has('10:00'),!occupied);
      assert.equal(has('11:00'),!occupied);
      assert.equal(has('12:00'),true);
      assert.equal(has('13:00'),true);
    }
  }
  await assertSlots(readOnly,true);
  for(const hora of ['10:00','11:00']){
    assert.deepEqual(await readOnly.post(b,{...b.selection,hora},randomUUID()),{status:409,body:{error:'PET_SLOT_UNAVAILABLE'}});
    const alta=await adminCreate(readOnly,hora);
    assert.equal(alta.status,409);assert.equal(alta.body.code,'PET_SLOT_UNAVAILABLE');
    const moved=await readOnly.call(`${reschedule}/reprogramar`,b.admin,'PATCH',{fecha:date,hora});
    assert.equal(moved.status,409);assert.equal(moved.body.code,'PET_SLOT_UNAVAILABLE');
  }
  assert.deepEqual(await foreignState(),liveState);
  await readOnly.stop();

  for(const op of [appHold,envHold]){
    await q(`UPDATE turnos t JOIN pet_booking_operations o ON o.turno_id=t.id AND o.local_id=t.local_id
      SET t.pet_deposit_expires_at=TIMESTAMPADD(SECOND,-901,o.expires_at),
          o.created_at=TIMESTAMPADD(SECOND,-901,o.created_at),o.expires_at=TIMESTAMPADD(SECOND,-901,o.expires_at)
      WHERE o.id=? AND o.local_id=?`,[op.id,b.localId]);
  }
  const agedState=await foreignState();
  // Only foreign operations are due for reconciliation in this second runtime.
  await q(`UPDATE pet_booking_operations SET next_reconcile_at=TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3))
    WHERE id=? AND local_id=?`,[ownExpired.id,b.localId]);
  const paused=await http(t,config(b,transport,{executionEnabled:true}));
  await assertSlots(paused,false);
  for(const [f,op] of foreign){
    assert.equal((await webhook(paused,`ORD_${op.id}`)).status,200);
    assert.equal((await paused.call(`${operationsPath}/${op.id}/reconcile`,b.admin,'POST',{})).status,404);
    assert.equal((await paused.call(`${publicPath(b)}/reservas/${op.id}`,b.token)).status,404);
    if(f.localId===b.localId){
      assert.equal((await paused.call(`${adminPath}/turnos/${op.turnoId}/cancelar`,b.admin,'PATCH')).status,409);
    }
  }
  const sweep=paused.ticks.get(PET_HOLD_EXPIRATION_CRON);assert.ok(sweep);await sweep();
  const reconcile=paused.ticks.get(PET_FINANCIAL_RECONCILIATION_CRON);assert.ok(reconcile);await reconcile();
  assert.deepEqual(await foreignState(),agedState);
  assert.equal(transport.mock.callCount(),0);
});
