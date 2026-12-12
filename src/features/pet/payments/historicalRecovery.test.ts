import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { ResultSetHeader } from 'mysql2/promise';
import { authMiddleware } from '../../../middlewares/auth.middleware';
import { requirePetBusiness } from '../../../middlewares/requirePetBusiness';
import publicBookingRouter, { createPublicBookingRouter } from '../publicBooking/publicBooking.routes';
import { hashOpaqueSecret } from '../session/opaqueSecret';
import { prepararSlotsPorContexto } from '../disponibilidad/disponibilidad.service';
import { cancelarTurnoPet } from '../turnos/turnos.service';
import { bookingPayloadHash } from './bookingOperation';
import { historicalRecoveryScope } from './financial.policy';
import { createPetHistoricalRecoveryRuntime } from './financial.runtime';
import { runPetHoldExpirationCycle } from './holds';
import { createPaymentOperationsRouter } from './operations.routes';
import { requestPaymentReconciliation } from './operations.service';
import { createPetOrderWebhookRouter } from './webhook.routes';
import { createPetOrderWebhookQueue } from './webhook.service';
import { adminStore, cipher, fixture, harness, operation, pool, q, response, state, type Fixture, type Operation } from './financial.test-support';

const loopbackFetch=globalThis.fetch;
harness();

const orderId=(op:Operation)=>`ORD_${op.id}`;
const accountScope=(f:Fixture)=>historicalRecoveryScope(f.ctx.applicationId,f.ctx.environment);
function runtime(f:Fixture,fetchImpl:typeof fetch,executionEnabled=true){
  const result=createPetHistoricalRecoveryRuntime({db:pool,cipher,config:f.config,scope:accountScope(f),fetchImpl,executionEnabled});
  assert.ok(result);return result;
}
async function admitted(f:Fixture,op:Operation,associated=true){
  await q(`UPDATE pet_booking_operations SET create_admitted_at=created_at,checkout_state=?,order_id=?
    WHERE local_id=? AND id=?`,[associated?'ready':'dispatched',associated?orderId(op):null,f.localId,op.id]);
}
function accredited(f:Fixture,op:Operation){
  return response(f,op,{status:'processed',status_detail:'accredited',total_paid_amount:'1.00',
    transactions:{payments:[{id:'P1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',currency:'ARS'}],refunds:[],chargebacks:[]}});
}
async function session(f:Fixture,clienteId=f.clienteId){
  const token=randomBytes(32).toString('base64url');
  await q(`INSERT INTO pet_client_sessions(local_id,cliente_id,token_hash,created_at,expires_at)
    VALUES (?,?,?,UTC_TIMESTAMP(3),TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3)))`,[f.localId,clienteId,hashOpaqueSecret(token)]);
  return token;
}

function barrier(){
  let open!:()=>void;
  const wait=new Promise<void>(resolve=>{open=resolve;});
  return {open,wait};
}

test('VERIFY 3A: aplicar revalida el receptor histórico después del GET sin depender del binding activo',async()=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346');
  const x=await operation(a),y=await operation(b);
  await admitted(a,x);await admitted(b,y);
  const seen:string[]=[];
  const worker=runtime(a,async(url,init)=>{
    assert.equal(init?.method,'GET');
    const id=new URL(String(url)).pathname.split('/').pop();
    assert.ok(id);seen.push(id);
    if(id===orderId(x)){
      assert.equal(new Headers(init.headers).get('Authorization'),`Bearer ${a.grant.accessToken}`);
      await adminStore.disconnectCurrentBinding(a.ctx);
      return Response.json(accredited(a,x));
    }
    assert.equal(id,orderId(y));
    assert.equal(new Headers(init.headers).get('Authorization'),`Bearer ${b.grant.accessToken}`);
    // Separate DB write after the GET starts: inconsistent history, not an account preference change.
    await q(`UPDATE mp_oauth_accounts SET seller_id='7712348' WHERE id=? AND application_id=? AND environment=?
      AND EXISTS(SELECT 1 FROM mp_oauth_bindings WHERE id=? AND local_id=? AND account_id=?)`,
    [b.accountId,b.ctx.applicationId,b.ctx.environment,b.bindingId,b.localId,b.accountId]);
    return Response.json(accredited(b,y));
  }).reconciler;
  const before=await state(b,y);
  assert.equal((await worker.runCycle()).processed,2);
  assert.deepEqual(seen,[orderId(x),orderId(y)]);
  assert.equal((await state(a,x)).payment_state,'paid');
  const blocked=await state(b,y);
  for(const field of ['payment_state','estado','accredited_amount','financial_evidence','verified_at','order_id','binding_id','account_id','seller_id']){
    assert.deepEqual(blocked[field],before[field],field);
  }
  assert.deepEqual(await worker.runOperation(b.localId,y.id),{status:'deferred'});
  assert.equal(seen.length,2);
});

test('VERIFY 3A: aviso durante GET conserva claim; admin no reemplaza el claim y CAS difiere al próximo GET',async()=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346');
  const x=await operation(a),y=await operation(b);
  await admitted(a,x);await admitted(b,y);
  const entered=barrier(),resume=barrier();
  let calls=0;
  const transport:typeof fetch=async(url,init)=>{
    assert.equal(init?.method,'GET');assert.ok(new URL(String(url)).pathname.endsWith(`/${orderId(x)}`));
    if(++calls===1){entered.open();await resume.wait;}
    return Response.json(accredited(a,x));
  };
  const first=runtime(a,transport),second=runtime(a,transport);
  const request=()=>requestPaymentReconciliation(a.ctx,x.id,{},{history:first.scope,executionScope:first.scope});
  const inFlight=first.reconciler.runOperation(a.localId,x.id),otherBefore=await state(b,y);
  try{
    assert.equal(await Promise.race([entered.wait.then(()=>true),inFlight.then(()=>false)]),true);
    const held=await state(a,x);assert.ok(held.claim_id);
    const manual=await request();assert.equal(manual.detail.reconciliation.status,'running');assert.ok(manual.retryAfter>=2);
    assert.equal((await state(a,x)).version,held.version);
    const queue=createPetOrderWebhookQueue(pool,{});
    assert.equal(await queue.enqueue(first.scope.applicationId,first.scope.environment,orderId(x),first.scope),true);
    const signalled=await state(a,x);
    assert.equal(signalled.claim_id,held.claim_id);assert.deepEqual(signalled.claim_expires_at,held.claim_expires_at);
    assert.equal(signalled.reconcile_generation,held.reconcile_generation+1);
    await request();assert.equal((await state(a,x)).version,signalled.version);
    assert.deepEqual(await second.reconciler.runOperation(a.localId,x.id),{status:'deferred'});
    assert.equal(calls,1);
  }finally{resume.open();await inFlight;}
  const deferred=await state(a,x);
  assert.equal(deferred.claim_id,null);assert.equal(deferred.payment_state,'none');
  assert.equal(deferred.accredited_amount,'0.00');assert.ok(deferred.next_reconcile_at);
  assert.deepEqual(await second.reconciler.runOperation(a.localId,x.id),{status:'processed'});
  assert.equal(calls,2);assert.equal((await state(a,x)).payment_state,'paid');
  assert.equal((await state(b,y)).version,otherBefore.version);
});

test('3A worker: histórico por local y receptor, prepared excluido, fallo con backoff no frena al siguiente',async()=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346');
  const x=await operation(a),y=await operation(b),prepared=await operation(b);
  await admitted(a,x);await admitted(b,y);
  const before=await state(b,y),unprepared=await state(b,prepared);
  await adminStore.disconnectCurrentBinding(b.ctx);
  await q("UPDATE locales SET activo=0,pet_deposit_enabled=0,pet_deposit_amount='19.00' WHERE id=?",[b.localId]);
  await q("UPDATE mascotas SET activo=0,reserva_online_habilitada=0 WHERE local_id=? AND id=?",[b.localId,b.mascotaId]);
  // Cambiar el receptor actual solamente en el fixture; no ejerce un flujo OAuth comercial.
  const replacement=await q<ResultSetHeader>(`INSERT INTO mp_oauth_accounts(application_id,environment,seller_id,credentials_ciphertext,
    scopes,credential_revision,credential_updated_at,expires_at,created_at)
    SELECT application_id,environment,'7712347','fixture-replacement-unused',scopes,credential_revision,credential_updated_at,expires_at,created_at
    FROM mp_oauth_accounts WHERE id=? AND application_id=? AND environment=?`,[b.accountId,b.ctx.applicationId,b.ctx.environment]);
  await q(`INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at)
    VALUES (?,?,?,?,?,UTC_TIMESTAMP(3))`,[b.localId,replacement.insertId,b.ctx.applicationId,b.ctx.environment,b.ctx.userId]);
  const seen:string[]=[];
  const transport:typeof fetch=async(url,init)=>{
    assert.equal(init?.method,'GET');
    const id=new URL(String(url)).pathname.split('/').pop();assert.ok(id);
    seen.push(id);
    if(id===orderId(x)){
      assert.equal(new Headers(init.headers).get('Authorization'),`Bearer ${a.grant.accessToken}`);
      return Response.json({}, {status:429,headers:{'Retry-After':'120'}});
    }
    assert.equal(id,orderId(y));assert.equal(new Headers(init.headers).get('Authorization'),`Bearer ${b.grant.accessToken}`);
    return Response.json(accredited(b,y));
  };
  assert.equal(createPetHistoricalRecoveryRuntime({db:pool,cipher,config:a.config,scope:accountScope(a),fetchImpl:transport}),null);
  const worker=runtime(a,transport).reconciler;
  assert.deepEqual(await worker.runOperation(a.localId,y.id),{status:'deferred'});
  assert.deepEqual(await worker.runOperation(b.localId,prepared.id),{status:'deferred'});
  assert.equal((await worker.runCycle()).processed,2);
  assert.deepEqual(seen,[orderId(x),orderId(y)]);
  const first=await state(a,x),done=await state(b,y);
  assert.equal(first.payment_state,'none');assert.ok(first.next_reconcile_at);
  assert.ok(new Date(first.next_reconcile_at).getTime()-new Date(first.last_attempt_at).getTime()>=120000);
  assert.equal(done.estado,'activo');assert.equal(done.payment_state,'paid');assert.equal(done.accredited_amount,'1.00');
  for(const key of ['amount','expires_at','account_id','binding_id','seller_id','mp_idempotency_key','order_payload_hash']){
    assert.deepEqual(done[key],before[key],key);
  }
  assert.equal((await state(b,prepared)).version,unprepared.version);
  const queue=createPetOrderWebhookQueue(pool,{});
  assert.equal(await queue.enqueue(a.ctx.applicationId,a.ctx.environment,orderId(x),accountScope(a)),true);
  await requestPaymentReconciliation(a.ctx,x.id,{},{history:accountScope(a),executionScope:accountScope(a)});
  assert.deepEqual((await state(a,x)).next_reconcile_at,first.next_reconcile_at);
});

test('3A worker: refresh por receptor histórico, claim único y 404/búsqueda vacía conservan incertidumbre',async()=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346');
  const x=await operation(a),y=await operation(b);
  await admitted(a,x,false);await admitted(b,y);
  await adminStore.disconnectCurrentBinding(a.ctx);
  await q(`UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(SECOND,60,UTC_TIMESTAMP(3))
    WHERE id=? AND application_id=? AND environment=?`,[a.accountId,a.ctx.applicationId,a.ctx.environment]);
  const methods:string[]=[];
  let start!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{start=resolve;}),resumed=new Promise<void>(resolve=>{release=resolve;});
  const transport:typeof fetch=async(url,init)=>{
    const path=new URL(String(url)).pathname;
    methods.push(`${init?.method}:${path}`);
    if(path==='/oauth/token'){
      assert.equal(init?.method,'POST');const request=JSON.parse(String(init.body));
      assert.equal(request.grant_type,'refresh_token');assert.equal(request.refresh_token,a.grant.refreshToken);
      return Response.json({token_type:'Bearer',user_id:a.grant.sellerId,scope:'read write offline_access',live_mode:false,
        expires_in:3600,access_token:'synthetic-rotated-access',refresh_token:'synthetic-rotated-refresh'});
    }
    assert.equal(init?.method,'GET');
    if(path==='/users/me')return Response.json({id:a.grant.sellerId});
    if(path==='/v1/orders'){
      assert.equal(new URL(String(url)).searchParams.get('external_reference'),x.id);
      assert.equal(new Headers(init.headers).get('Authorization'),'Bearer synthetic-rotated-access');
      start();await resumed;
      return Response.json({paging:{total:0},data:[]});
    }
    assert.equal(path,`/v1/orders/${orderId(y)}`);
    assert.equal(new Headers(init.headers).get('Authorization'),`Bearer ${b.grant.accessToken}`);
    return Response.json({}, {status:404});
  };
  const first=runtime(a,transport).reconciler,second=runtime(a,transport).reconciler;
  const inFlight=first.runOperation(a.localId,x.id);
  try{
    assert.equal(await Promise.race([started.then(()=>true),inFlight.then(()=>false)]),true);
    assert.deepEqual(await second.runOperation(a.localId,x.id),{status:'deferred'});
    assert.deepEqual(await second.runOperation(b.localId,y.id),{status:'processed'});
  }finally{release();await inFlight;}
  assert.deepEqual(methods,['POST:/oauth/token','GET:/users/me','GET:/v1/orders',`GET:/v1/orders/${orderId(y)}`]);
  for(const row of [await state(a,x),await state(b,y)]){
    assert.equal(row.payment_state,'none');assert.equal(row.last_error_code,'PET_ORDER_NOT_FOUND');
    assert.ok(row.next_reconcile_at);assert.equal(row.estado,'pendiente_pago');
  }
});

test('3A worker: scope de app/ambiente, cuenta compartida, seller incoherente y evidencia ajena fallan cerrados',async()=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346');
  const x=await operation(a),bad=await operation(b),y=await operation(b);
  await admitted(a,x);await admitted(b,bad);await admitted(b,y);
  await q('UPDATE pet_booking_operations SET seller_id=? WHERE local_id=? AND id=?',[a.grant.sellerId,b.localId,bad.id]);
  await adminStore.disconnectCurrentBinding(b.ctx);
  await q(`INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at)
    VALUES (?,?,?,?,?,UTC_TIMESTAMP(3))`,[b.localId,a.accountId,b.ctx.applicationId,b.ctx.environment,b.ctx.userId]);
  const calls:string[]=[];
  const worker=runtime(a,async(url,init)=>{
    assert.equal(init?.method,'GET');calls.push(new URL(String(url)).pathname);
    // Aunque provenga del transporte de la propia operación, la identidad remota no coincide.
    return Response.json({...accredited(b,y),user_id:a.grant.sellerId});
  }).reconciler;
  assert.equal((await worker.runCycle()).processed,1);
  assert.deepEqual(calls,[`/v1/orders/${orderId(y)}`]);
  assert.equal((await state(a,x)).claim_id,null);
  assert.equal((await state(b,bad)).claim_id,null);
  const rejected=await state(b,y);
  assert.equal(rejected.payment_state,'none');assert.equal(rejected.last_error_code,'PET_ORDER_IDENTITY_MISMATCH');
  const queue=createPetOrderWebhookQueue(pool,{});
  assert.equal(await queue.enqueue(a.ctx.applicationId,'production',orderId(y),accountScope(a)),false);
  assert.equal(await queue.enqueue(b.ctx.applicationId,b.ctx.environment,orderId(y),historicalRecoveryScope('9','test')),false);
  assert.equal(await queue.enqueue(a.ctx.applicationId,a.ctx.environment,orderId(y),{
    applicationId:a.ctx.applicationId,environment:a.ctx.environment,
  }),false);
});

test('3A HTTP: webhook firmado y reconcile encolan; replay/recibos requieren el dueño y no crean',async t=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346');
  const x=await operation(a),y=await operation(b),unknown=await operation(a),prepared=await operation(a);
  await admitted(a,x);await admitted(b,y);await admitted(a,unknown,false);
  const selection={mascotaId:a.mascotaId,servicioId:a.servicioId,extraIds:[],fecha:'2099-10-20',hora:'10:00'};
  const key=randomUUID();
  await q('UPDATE pet_booking_operations SET request_key=?,request_payload_hash=? WHERE local_id=? AND id=?',
    [key,bookingPayloadHash(selection),a.localId,x.id]);
  const other=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Fixture extra','1123452001')",[a.localId]);
  const first=await session(a),second=await session(a),stranger=await session(a,other.insertId),foreign=await session(b);
  const jwtKey='historical-local-jwt-fixture';
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey,PET_FINANCIAL_PROFILE:'disabled',PET_FINANCIAL_RECONCILIATION_ENABLED:'false'});
  const admin=jwt.sign({localId:a.localId,userId:a.ctx.userId,rol:'admin'},jwtKey);
  const r=runtime(a,async()=>{throw new Error('UNEXPECTED_FINANCIAL_IO');}),history=r.scope;
  const now=1704908010000,secret='private-webhook-fixture';
  const app=express();app.use(express.json());
  app.use('/public',createPublicBookingRouter(history));
  app.use('/admin',authMiddleware,requirePetBusiness,createPaymentOperationsRouter({history,executionScope:r.scope}));
  app.use('/webhook',createPetOrderWebhookRouter({applicationId:history.applicationId,environment:history.environment,
    scope:r.scope,secret,queue:createPetOrderWebhookQueue(pool,{}),now:()=>now}));
  const server=app.listen(0,'127.0.0.1');
  try{
    await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const call=(path:string,method='GET',token?:string,body?:unknown,extra:Record<string,string>={})=>loopbackFetch(
      `http://127.0.0.1:${address.port}${path}`,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,
        ...(body===undefined?{}:{'Content-Type':'application/json'}),...extra},body:body===undefined?undefined:JSON.stringify(body)});
    const url=`/public/${a.slug}`,receipt=`${url}/reservas/${x.id}`,post=`${url}/turnos`;
    const original=await state(a,x);
    const read=await call(receipt,'GET',second);assert.equal(read.status,200);assert.equal(read.headers.get('cache-control'),'no-store');
    const hydrated=await read.json();assert.equal(hydrated.deposit.amount,'1.00');
    assert.equal(Date.parse(hydrated.deposit.expiresAt)-Date.parse(hydrated.createdAt),900000);
    assert.equal((await call(receipt,'GET',stranger)).status,404);
    assert.equal((await call(receipt,'GET',foreign)).status,401);
    const list=await call(`${url}/reservas`,'GET',first);assert.equal(list.status,200);
    assert.deepEqual(new Set((await list.json()).items.map((row:{operationId:string})=>row.operationId)),new Set([x.id,unknown.id,prepared.id]));
    const replay=await call(post,'POST',second,selection,{'Idempotency-Key':key});
    assert.equal(replay.status,200);assert.equal((await replay.json()).operationId,x.id);
    assert.equal((await call(post,'POST',second,{...selection,hora:'12:00'},{'Idempotency-Key':key})).status,409);
    assert.equal((await call(post,'POST',first,selection,{'Idempotency-Key':randomUUID()})).status,404);
    assert.equal((await state(a,x)).version,original.version);
    const signal=(id:string,valid=true)=>{
      const seconds=String(now/1000),rid='fixture-req';
      const signature=createHmac('sha256',secret).update(`id:${id.toLowerCase()};request-id:${rid};ts:${seconds};`).digest('hex');
      return call(`/webhook?data.id=${id}`,'POST',undefined,{type:'order',data:{id},local_id:a.localId},{
        'x-request-id':rid,'x-signature':`ts=${seconds},v1=${valid?signature:'0'.repeat(64)}`});
    };
    assert.equal((await signal(orderId(unknown))).status,200);assert.equal((await state(a,unknown)).reconcile_generation,0);
    assert.equal((await signal(orderId(y),false)).status,401);
    assert.equal((await signal(orderId(y))).status,200);
    assert.equal((await state(b,y)).reconcile_generation,1);assert.equal((await state(b,y)).financial_evidence,null);
    assert.equal((await state(a,x)).reconcile_generation,0);
    const reconcile=(op:Operation)=>call(`/admin/payments/operations/${op.id}/reconcile`,'POST',admin,{});
    assert.equal((await reconcile(y)).status,404);assert.equal((await reconcile(prepared)).status,404);
    assert.equal((await reconcile(x)).status,202);
    assert.equal((await state(a,x)).payment_state,'none');
    await assert.rejects(requestPaymentReconciliation(a.ctx,x.id,{},{history}),{code:'PET_INTEGRATION_UNAVAILABLE'});
  }finally{
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

test('Retrabajo 3A: continuidad no admite reservas; el router habitual mantiene el alta tradicional',async t=>{
  const f=await fixture();
  const fecha='2099-10-20';
  const selection={mascotaId:f.mascotaId,servicioId:f.servicioId,extraIds:[],fecha,hora:'10:00'};
  await q(`UPDATE locales SET activo=1,suscripcion_estado='activo',suscripcion_vencimiento='2099-12-31',
    pet_deposit_enabled=0 WHERE id=?`,[f.localId]);
  await q('UPDATE mascotas SET activo=1,reserva_online_habilitada=1 WHERE local_id=? AND id=?',[f.localId,f.mascotaId]);
  await q('INSERT INTO mascota_clientes(local_id,mascota_id,cliente_id) VALUES (?,?,?)',[f.localId,f.mascotaId,f.clienteId]);
  await q('INSERT INTO mascota_servicios(local_id,mascota_id,servicio_id,duracion_minutos) VALUES (?,?,?,60)',[f.localId,f.mascotaId,f.servicioId]);
  await q("INSERT INTO horarios_local(local_id,dia_semana,hora_inicio,hora_fin) VALUES (?,?,'09:00','13:00')",
    [f.localId,new Date(`${fecha}T00:00:00Z`).getUTCDay()]);
  const token=await session(f);
  const outbound=t.mock.method(globalThis,'fetch',async()=>{throw new Error('UNEXPECTED_FINANCIAL_IO');});
  const app=express();app.use(express.json());
  app.use('/continuity',createPublicBookingRouter(accountScope(f)));
  app.use('/usual',publicBookingRouter);
  const server=app.listen(0,'127.0.0.1');
  try{
    await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject));
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const post=(prefix:string,key?:string)=>loopbackFetch(`http://127.0.0.1:${address.port}/${prefix}/${f.slug}/turnos`,{
      method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',...(key?{'Idempotency-Key':key}:{})},
      body:JSON.stringify(selection),
    });
    for(const key of [undefined,randomUUID()]){
      const rejected=await post('continuity',key);
      assert.equal(rejected.status,404);
      assert.deepEqual(await rejected.json(),{error:'PET_RESERVATION_NOT_FOUND'});
      assert.equal((await q('SELECT id FROM turnos WHERE local_id=?',[f.localId])).length,0);
      assert.equal((await q('SELECT id FROM pet_booking_operations WHERE local_id=?',[f.localId])).length,0);
    }
    const created=await post('usual');
    assert.equal(created.status,201);
    const receipt=await created.json();
    assert.equal(receipt.estado,'activo');
    assert.ok(!('operationId' in receipt));
    assert.deepEqual(await q('SELECT id,estado FROM turnos WHERE local_id=?',[f.localId]),[{id:receipt.id,estado:'activo'}]);
    assert.equal((await q('SELECT id FROM pet_booking_operations WHERE local_id=?',[f.localId])).length,0);
    assert.equal(outbound.mock.callCount(),0);
  }finally{
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

test('3A holds: capacidad y vencimiento sin worker; legacy intacto, abono tardío no reactiva',async()=>{
  const a=await fixture(),b=await fixture(a.ctx.applicationId,'7712346');
  const expired=await operation(a,-2),prepared=await operation(b,-2),live=await operation(b);
  await admitted(a,expired);
  const history=accountScope(a);
  const legacy=await q<ResultSetHeader>(`INSERT INTO turnos(local_id,cliente_nombre,cliente_telefono,fecha,hora,hora_fin,mascota_id,cliente_id,
    servicio_id,servicio_nombre_snapshot,duracion_servicio_snapshot,alta_exigencia_snapshot,estado)
    VALUES (?,'Fixture','1123452000','2099-10-20','13:00','14:00',?,?,?,'Fixture',60,0,'pendiente_pago')`,
  [b.localId,b.mascotaId,b.clienteId,b.servicioId]);
  const date='2099-10-20',dow=new Date(`${date}T00:00:00Z`).getUTCDay();
  await q("INSERT INTO horarios_local(local_id,dia_semana,hora_inicio,hora_fin) VALUES (?,?,'09:00','15:00')",[b.localId,dow]);
  const slots=await prepararSlotsPorContexto(pool,b.localId,{fecha:date,duracionMinutos:60,mascotaId:b.mascotaId,altaExigencia:false,settings:null,history});
  assert.ok(!slots.some(slot=>slot.startMinutes===600));assert.ok(slots.some(slot=>slot.startMinutes===780));
  const before=await state(a,expired);
  assert.deepEqual(await runPetHoldExpirationCycle(0,pool,{},history),{expired:2,errors:0,nextLocalId:b.localId});
  assert.equal((await state(a,expired)).cancellation_reason,'expired');
  assert.equal((await state(b,prepared)).next_reconcile_at,null);
  assert.equal((await state(b,prepared)).checkout_state,'rejected');
  await assert.rejects(cancelarTurnoPet(b.localId,legacy.insertId,history),{code:'PET_TURNO_STATE_NOT_CANCELLABLE'});
  assert.equal((await cancelarTurnoPet(b.localId,live.turnoId,history)).estado,'cancelado');
  const reconciler=runtime(a,async(_url,init)=>{
    assert.equal(init?.method,'GET');return Response.json(accredited(a,expired));
  }).reconciler;
  assert.equal((await reconciler.runCycle()).processed,1);
  const late=await state(a,expired);
  assert.equal(late.estado,'cancelado');assert.equal(late.payment_state,'paid');assert.equal(late.review_reason,'PAYMENT_LATE');
  assert.deepEqual(late.expires_at,before.expires_at);assert.equal(late.binding_id,before.binding_id);
});
