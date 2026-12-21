import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { ResultSetHeader } from 'mysql2/promise';
import { mountPetBackend } from './pet.bootstrap';
import { hashOpaqueSecret } from './session/opaqueSecret';
import { selectPrivateRolloutFixture } from './shared/rolloutScope.test-support';
import { adminStore, bindFixtureScope, cipher, fixture, harness, nextGrant, operation, pool, q, response, seedDetachedHistory, state, type Fixture } from './payments/financial.test-support';
import { PET_HOLD_EXPIRATION_CRON } from './payments/holds.scheduler';
import { PET_FINANCIAL_RECONCILIATION_CRON } from './payments/orders.reconcile.scheduler';
import { resolveSupervisedCommercial } from './payments/commercial.configuration';
import { inspectCommercialPreflight } from './payments/commercial.preflight';
import { accountAAD } from '../mercadopago/oauth/oauth.store';
import { MP_OAUTH_REDIRECT_URI } from '../mercadopago/oauth/oauth.redirect';
import { assertExclusiveOAuthSeller } from '../mercadopago/oauth/oauth.rollout';
import { createRuntimeMpOAuthController } from '../mercadopago/oauth/oauth.controller';
import { createMpOAuthRouter } from '../mercadopago/oauth/oauth.routes';
import { buildProductionPilotOrderPayload, orderPayloadHash } from './payments/orders.gateway';
import { resolveOrderAuthority } from './payments/orders.authority';
import { bookingPayloadHash } from './payments/bookingOperation';
import { legacyCommercialPayload } from './payments/commercialOrderPayload.test-support';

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

async function http(t:TestContext,composition?:Parameters<typeof mountPetBackend>[2],env:Parameters<typeof mountPetBackend>[1]={NODE_ENV:'test'},
  options:{simulatedOAuth?:boolean;skipWorkers?:boolean;oauthFetch?:typeof fetch;financialFetch?:typeof fetch}={}){
  const app=express();app.use(express.json());
  if(options.simulatedOAuth){
    const simulated=resolveSupervisedCommercial(env)!;
    app.use('/fixture/previous-oauth',createMpOAuthRouter(createRuntimeMpOAuthController(env,
      {...simulated,scope:simulated.oauthScope,fetchImpl:globalThis.fetch})));
    composition={...simulated,fetchImpl:globalThis.fetch};
  }
  const workers=mountPetBackend(app,options.simulatedOAuth?{...env,NODE_ENV:'test'}:env,composition,options.oauthFetch,
    options.financialFetch&&{fetchImpl:options.financialFetch,cipher});
  const ticks=new Map<string,()=>Promise<void>>();
  const tasks=options.skipWorkers?null:workers.startWorkers((name,callback)=>{ticks.set(name,callback);return {stop:()=>ticks.delete(name)};});
  const server=app.listen(0,'127.0.0.1');
  async function stop(){
    tasks?.stop();
    if (server.listening){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  }
  t.after(stop);
  await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const {port}=address;
  async function call(path:string,token?:string,method='GET',body?:object,headers:Record<string,string>={}){
    const res=await loopback(`http://127.0.0.1:${port}${path}`,{method,redirect:'manual',signal:AbortSignal.timeout(8000),
      headers:{...(token?{Authorization:`Bearer ${token}`} : {}),...(body?{'Content-Type':'application/json'}:{}),...headers},
      body:body?JSON.stringify(body):undefined});
    if(path.startsWith(capability)||path.startsWith(oauth))assert.equal(res.headers.get('cache-control'),'no-store');
    return {status:res.status,body:res.headers.get('content-type')?.includes('json')?await res.json():await res.text(),
      ...(res.status===303?{location:res.headers.get('location')}: {})};
  }
  const post=(b:Buyer,body:object,key:string)=>call(`${publicPath(b)}/turnos`,b.token,'POST',body,{'Idempotency-Key':key});
  return {call,post,ticks,stop};
}

function webhook(api:Awaited<ReturnType<typeof http>>,id:string,valid=true,commercial=false){
  const ts=String(Math.floor(Date.now()/1000)),requestId='fixture-commercial-order';
  const sig=createHmac('sha256',valid?webhookSecret:'fixture-mismatch')
    .update(`id:${id.toLowerCase()};request-id:${requestId};ts:${ts};`).digest('hex');
  return api.call(`/api/mercadopago/webhooks${commercial?'/pet-commercial':''}?data.id=${id}`,undefined,'POST',{type:'order',data:{id}},
    {'x-request-id':requestId,'x-signature':`ts=${ts},v1=${sig}`});
}

const oauth='/api/mercadopago/oauth';
const capability=`${adminPath}/payments/capabilities`;

function sharedFinancialEnv(f:Fixture){
  return {NODE_ENV:'test',DB_HOST:'127.0.0.1',DB_PORT:'3307',DB_NAME:'agenda_db',JWT_SECRET:jwtKey,
    MP_DEPOSITS_CLIENT_ID:f.ctx.applicationId,MP_DEPOSITS_CLIENT_SECRET:'fixture-only',MP_DEPOSITS_ENVIRONMENT:f.ctx.environment,
    MP_DEPOSITS_WEBHOOK_SECRET:webhookSecret,FRONTEND_URL:f.config.frontendUrl};
}

async function admitHistorical(f:Buyer,checkout:'ready'|'uncertain'='ready'){
  const op=await operation(f),id=op.id,key=randomUUID(),order=response(f,{id});
  const payload=buildProductionPilotOrderPayload({operationId:id,amount:'1.00',frontendOrigin:f.config.frontendUrl,slug:'pelu2'});
  await q(`UPDATE pet_booking_operations SET order_payload=?,order_payload_hash=?,request_key=?,request_payload_hash=?,
    order_id=?,checkout_url=?,checkout_state=?,create_admitted_at=created_at,next_reconcile_at=NULL WHERE id=? AND local_id=?`,
    [payload,orderPayloadHash(payload),key,bookingPayloadHash(f.selection),order.id,checkout==='ready'?order.checkout_url:null,checkout,id,f.localId]);
  return {...op,key,orderId:order.id};
}

test('Etapa 3 REWORK: recibo y replay exigen autoridad aun sin metadatos de aplicación o ambiente',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey});
  const buyer=await bookable(await fixture());
  selectPrivateRolloutFixture(t,buyer.localId);
  const valid=await admitHistorical(buyer),invalid=await admitHistorical(buyer);
  await q('UPDATE pet_booking_operations SET order_payload_hash=? WHERE id=? AND local_id=?',
    [Buffer.alloc(32),invalid.id,buyer.localId]);
  const before=await state(buyer,invalid),validBefore=await state(buyer,valid);
  let remoteCalls=0;
  const transport:typeof fetch=async()=>{remoteCalls++;throw new Error('REMOTE_IO_FORBIDDEN');};
  const env=sharedFinancialEnv(buyer);
  for(const [name,metadata] of [
    ['compartidos válidos',{}],
    ['sin aplicación',{MP_DEPOSITS_CLIENT_ID:undefined}],
    ['aplicación inválida',{MP_DEPOSITS_CLIENT_ID:'invalid'}],
    ['sin ambiente',{MP_DEPOSITS_ENVIRONMENT:undefined}],
    ['ambiente inválido',{MP_DEPOSITS_ENVIRONMENT:'invalid'}],
  ] as const){
    const api=await http(t,undefined,{...env,...metadata},{financialFetch:transport,skipWorkers:true});
    try{
      const receipts=async(op:typeof valid)=>[
        await api.call(`${publicPath(buyer)}/reservas/${op.id}`,buyer.token),
        await api.post(buyer,buyer.selection,op.key),
      ];
      for(const result of await receipts(invalid)){
        assert.equal(result.status,200,name);
        assert.equal(result.body.operationId,invalid.id);
        assert.equal(result.body.estado,'pendiente_pago');
        assert.equal(result.body.cancellationReason,null);
        assert.equal(result.body.deposit.paymentStatus,'none');
        assert.deepEqual(result.body.checkout,{status:'unavailable',url:null,code:'PET_PAYMENT_VERIFICATION_DELAYED'},name);
      }
      for(const result of await receipts(valid)){
        assert.equal(result.status,200,name);
        assert.equal(result.body.operationId,valid.id);
        assert.deepEqual(result.body.checkout,{status:'ready',url:validBefore.checkout_url,code:null});
      }
    }finally{await api.stop();}
  }
  assert.equal(remoteCalls,0);
  assert.deepEqual(await state(buyer,invalid),before);
  assert.deepEqual(await state(buyer,valid),validBefore);
});

test('Etapa 3: un webhook y worker separan el piloto y altas automáticas con el mismo receptor',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey});
  const a=await bookable(await fixture()),b=await bookable(await fixture(a.ctx.applicationId,'7712346'));
  const historical=await admitHistorical(a);
  const unknown=await operation(a);
  const unknownOrder=`ORD_${unknown.id}`;
  await q(`UPDATE pet_booking_operations SET order_id=?,checkout_state='ready',checkout_url=?,create_admitted_at=created_at,
    order_payload_hash=? ,next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?`,
    [unknownOrder,response(a,unknown).checkout_url,Buffer.alloc(32),unknown.id,a.localId]);
  const evidenceBefore=await state(a,unknown);
  const saved=new Map<string,ReturnType<typeof response>>([[historical.orderId,response(a,historical)]]);
  const creates:string[]=[],gets:string[]=[],searches:string[]=[];
  const transport:typeof fetch=async(url,init)=>{
    const target=new URL(String(url)),auth=new Headers(init?.headers).get('authorization');
    const f=[a,b].find(s=>auth===`Bearer ${s.grant.accessToken}`);assert.ok(f);
    if(init?.method==='POST'){
      assert.equal(target.pathname,'/v1/orders');
      const {external_reference:id}=JSON.parse(String(init.body));
      const row=await state(f,{id});assert.ok(row.create_admitted_at);
      assert.equal(resolveOrderAuthority({external_reference:row.external_reference,amount:row.amount,
        order_payload:row.order_payload,order_payload_hash:row.order_payload_hash}),'commercial');
      const r=response(f,{id},{total_amount:amount});saved.set(r.id,r);creates.push(id);
      if(f===a)throw new Error('SIMULATED_LOST_RESPONSE');
      return Response.json(r);
    }
    assert.equal(init?.method,'GET');
    if(target.pathname==='/v1/orders'&&target.searchParams.has('external_reference')){
      const id=target.searchParams.get('external_reference');assert.ok(id);searches.push(id);
      const r=saved.get(`ORD_${id}`);assert.equal(r?.user_id,f.grant.sellerId);
      return Response.json({paging:{total:1},data:[r]});
    }
    const orderId=target.pathname.split('/').pop()!;gets.push(orderId);
    const r=saved.get(orderId);assert.equal(r?.user_id,f.grant.sellerId);
    return Response.json(r);
  };
  const env={...sharedFinancialEnv(a),PET_COMMERCIAL_ADMISSION_ENABLED:'true',PET_COMMERCIAL_EXECUTION_ENABLED:'true',
    PET_FINANCIAL_RECONCILIATION_ENABLED:'true'};
  const active=await http(t,undefined,env,{financialFetch:transport});
  const book=async(f:Buyer,hora:string)=>{
    const settings=await active.call(settingsPath,f.admin,'PUT',{pet_deposit_enabled:true,pet_deposit_amount:amount});
    assert.equal(settings.body.commercial.serviceAvailable,true);
    const offer=(await active.call(offerPath(f),f.token)).body;
    assert.equal(offer.deposit.available,true);
    const body={...f.selection,hora,expectedOfferVersion:offer.offerVersion},key=randomUUID();
    const created=await active.post(f,body,key);assert.equal(created.status,201);
    return {body,key,id:created.body.operationId as string,checkout:created.body.checkout.status};
  };
  const commercial=await book(a,'12:00'),other=await book(b,'10:00');
  assert.equal(commercial.checkout,'generating');assert.equal(other.checkout,'ready');
  const old=await state(a,historical),next=await state(a,commercial);
  for(const k of ['local_id','application_id','environment','account_id','binding_id','seller_id'])assert.equal(old[k],next[k]);
  assert.equal((await q(`SELECT TIMESTAMPDIFF(SECOND,created_at,expires_at) ttl FROM pet_booking_operations WHERE id=? AND local_id=?`,[commercial.id,a.localId]))[0].ttl,900);
  assert.equal((await active.post(a,commercial.body,commercial.key)).status,200);
  const occupied=await active.call(`${publicPath(a)}/disponibilidad`,a.token,'POST',
    {mascotaId:a.mascotaId,servicioId:a.servicioId,extraIds:[],fecha:date});
  assert.equal(occupied.status,200);
  assert.ok(!occupied.body.slots.some((slot:{horaInicio:string})=>slot.horaInicio==='12:00'));
  assert.equal((await active.call(`${publicPath(b)}/reservas/${commercial.id}`,b.token)).status,404);
  const otherBuyer=await q<ResultSetHeader>("INSERT INTO clientes(local_id,nombre,telefono) VALUES (?,'Otro','1123452001')",[a.localId]);
  assert.equal((await active.call(`${publicPath(a)}/reservas/${commercial.id}`,await session(a,otherBuyer.insertId))).status,404);
  assert.equal((await active.call(`${publicPath(a)}/reservas/${unknown.id}`,a.token)).body.checkout.status,'unavailable');
  assert.equal((await webhook(active,unknownOrder)).status,503);
  assert.equal((await webhook(active,historical.orderId,false)).status,401);
  assert.equal((await webhook(active,`ORD_${other.id}`,true,true)).status,404);
  const due=async(f:Buyer,id:string)=>q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[id,f.localId]);
  await due(a,commercial.id);await due(b,other.id);
  await active.stop();

  const excluded=await http(t,undefined,{...env,PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:String(a.localId)},
    {financialFetch:transport,skipWorkers:true});
  assert.equal((await excluded.post(a,commercial.body,commercial.key)).status,200);
  assert.deepEqual(await excluded.post(a,{...commercial.body,hora:'14:00'},randomUUID()),
    {status:409,body:{error:'PET_DEPOSIT_NOT_READY'}});
  await excluded.stop();

  const historicalOnly=await http(t,undefined,{...env,PET_COMMERCIAL_EXECUTION_ENABLED:'false',PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:String(a.localId)},
    {financialFetch:transport});
  assert.deepEqual([...historicalOnly.ticks.keys()],[PET_HOLD_EXPIRATION_CRON,PET_FINANCIAL_RECONCILIATION_CRON]);
  assert.equal((await historicalOnly.post(a,a.selection,historical.key)).body.checkout.status,'ready');
  assert.equal((await webhook(historicalOnly,historical.orderId)).status,200);
  const otherPending=await state(b,other);
  assert.equal((await webhook(historicalOnly,`ORD_${other.id}`)).status,200);
  const tick=historicalOnly.ticks.get(PET_FINANCIAL_RECONCILIATION_CRON)!;
  await Promise.all([tick(),tick()]);
  assert.deepEqual(gets,[historical.orderId]);assert.deepEqual(searches,[]);
  assert.deepEqual(await state(b,other),otherPending);
  assert.deepEqual(await state(a,unknown),evidenceBefore);
  await historicalOnly.stop();

  // Neither admission nor eligibility nor a current active binding supplies recovery authority.
  await seedDetachedHistory(a);
  await q('UPDATE locales SET pet_deposit_amount=22.00 WHERE id=?',[a.localId]);
  const paused=await http(t,undefined,{...env,PET_COMMERCIAL_ADMISSION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false',
    PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:String(a.localId)},{financialFetch:transport});
  assert.equal((await paused.post(a,commercial.body,commercial.key)).status,200);
  const noAdmission=(await paused.call(offerPath(b),b.token)).body;
  assert.deepEqual(await paused.post(b,{...b.selection,hora:'12:00',expectedOfferVersion:noAdmission.offerVersion},randomUUID()),
    {status:409,body:{error:'PET_DEPOSIT_NOT_READY'}});
  const generation=(await state(b,other)).reconcile_generation;
  assert.equal((await webhook(paused,`ORD_${other.id}`)).status,200);
  assert.equal((await state(b,other)).reconcile_generation,generation+1);
  await due(a,historical.id);
  const recovery=paused.ticks.get(PET_FINANCIAL_RECONCILIATION_CRON)!;
  await recovery();
  assert.deepEqual(searches,[commercial.id]);
  assert.equal((await state(a,commercial)).checkout_url,null);
  assert.equal((await webhook(paused,`ORD_${commercial.id}`)).status,200);
  await recovery();
  const recovered=await state(a,commercial);
  assert.equal(recovered.order_id,`ORD_${commercial.id}`);assert.equal(recovered.checkout_state,'ready');
  assert.equal(recovered.binding_id,a.bindingId);assert.deepEqual(recovered.expires_at,next.expires_at);
  assert.deepEqual(creates,[commercial.id,other.id]);
  assert.equal(gets.filter(id=>id===historical.orderId).length,1);
  assert.equal(gets.filter(id=>id===`ORD_${commercial.id}`).length,1);
  assert.equal(gets.filter(id=>id===`ORD_${other.id}`).length,1);
  assert.deepEqual(await state(a,unknown),evidenceBefore);
});

test('Orders comercial: 400 y búsqueda vacía no repiten CREATE ni bloquean una reserva nueva',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey});
  const buyer=await bookable(await fixture());
  // Post-400 state left by the previous release. Its rejected bytes are never sent by this release.
  const legacy=await operation(buyer,780),legacyKey=randomUUID();
  const legacyPayload=legacyCommercialPayload({operationId:legacy.id,amount:'1.00',slug:buyer.slug,frontendOrigin:buyer.config.frontendUrl});
  const legacyHash=orderPayloadHash(legacyPayload);
  await q(`UPDATE pet_booking_operations SET order_payload=?,order_payload_hash=?,request_key=?,request_payload_hash=?,
    checkout_state='uncertain',create_admitted_at=created_at,next_reconcile_at=UTC_TIMESTAMP(3),last_error_code='PET_ORDER_UNAVAILABLE'
    WHERE id=? AND local_id=?`,[legacyPayload,legacyHash,legacyKey,bookingPayloadHash(buyer.selection),legacy.id,buyer.localId]);

  const creates:string[]=[],searches:string[]=[];
  const transport:typeof fetch=async(url,init)=>{
    const target=new URL(String(url)),headers=new Headers(init?.headers);
    assert.equal(target.origin,'https://api.mercadopago.com');
    assert.equal(target.pathname,'/v1/orders');
    assert.equal(headers.get('authorization'),`Bearer ${buyer.grant.accessToken}`);
    if(init?.method==='POST'){
      const body=JSON.parse(String(init.body)),id=body.external_reference;
      creates.push(id);
      assert.notEqual(id,legacy.id);
      const persisted=await state(buyer,{id});
      assert.ok(persisted.create_admitted_at);
      assert.equal(init.body,persisted.order_payload);
      assert.deepEqual(persisted.order_payload_hash,orderPayloadHash(String(init.body)));
      assert.equal(headers.get('x-idempotency-key'),persisted.mp_idempotency_key);
      assert.notEqual(persisted.mp_idempotency_key,legacy.key);
      assert.deepEqual(body.config.payment_method,{max_installments:1,not_allowed_types:['ticket','atm','bank_transfer','digital_currency']});
      if(creates.length===1)return Response.json({errors:[{code:'property_value',message:'Invalid value for property'}]},{status:400});
      return Response.json(response(buyer,{id},{total_amount:amount}),{status:201});
    }
    assert.equal(init?.method,'GET');
    const reference=target.searchParams.get('external_reference');assert.ok(reference);
    searches.push(reference);
    return Response.json({paging:{total:0},data:[]});
  };
  const api=await http(t,undefined,{...sharedFinancialEnv(buyer),PET_COMMERCIAL_ADMISSION_ENABLED:'true',PET_COMMERCIAL_EXECUTION_ENABLED:'true'},
    {financialFetch:transport});
  const tick=api.ticks.get(PET_FINANCIAL_RECONCILIATION_CRON)!;
  assert.equal((await api.call(settingsPath,buyer.admin,'PUT',{pet_deposit_enabled:true,pet_deposit_amount:amount})).status,200);
  const offer=(await api.call(offerPath(buyer),buyer.token)).body;
  assert.equal(offer.deposit.available,true);
  const firstBody={...buyer.selection,hora:'12:00',expectedOfferVersion:offer.offerVersion},firstKey=randomUUID();
  const first=await api.post(buyer,firstBody,firstKey);
  assert.equal(first.status,201);
  const rejected={id:first.body.operationId as string};
  const after400=await state(buyer,rejected);
  assert.equal(after400.checkout_state,'uncertain');
  assert.equal(after400.last_error_code,'PET_ORDER_UNAVAILABLE');
  assert.equal(after400.order_id,null);
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[rejected.id,buyer.localId]);
  await tick();
  assert.deepEqual([...searches].sort(),[legacy.id,rejected.id].sort());
  for(const op of [legacy,rejected]){
    const missing=await state(buyer,op);
    assert.equal(missing.checkout_state,'uncertain');
    assert.equal(missing.payment_state,'none');
    assert.equal(missing.last_error_code,'PET_ORDER_NOT_FOUND');
    assert.equal(missing.order_id,null);
  }
  const tracked=await state(buyer,legacy);
  assert.equal(tracked.review_reason,'REMOTE_UNCERTAIN');
  assert.equal(tracked.order_payload,legacyPayload);
  assert.deepEqual(tracked.order_payload_hash,legacyHash);
  assert.equal(tracked.mp_idempotency_key,legacy.key);
  const legacyReplay=await api.post(buyer,buyer.selection,legacyKey);
  assert.equal(legacyReplay.status,200);
  assert.equal(legacyReplay.body.operationId,legacy.id);
  assert.equal(legacyReplay.body.checkout.url,null);
  assert.equal((await api.post(buyer,firstBody,firstKey)).body.operationId,rejected.id);
  assert.deepEqual(creates,[rejected.id]);

  const nextBody={...firstBody,hora:'14:00'},nextKey=randomUUID();
  const next=await api.post(buyer,nextBody,nextKey);
  assert.equal(next.status,201);
  assert.equal(next.body.checkout.status,'ready');
  assert.equal((await api.post(buyer,nextBody,nextKey)).body.operationId,next.body.operationId);
  assert.deepEqual(creates,[rejected.id,next.body.operationId]);
  assert.deepEqual(await state(buyer,legacy),tracked);
});

test('Etapa 3: gates OFF preservan recibo, historial y expiración; 404 y pago tardío no reactivan',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey});
  const a=await bookable(await fixture()),excluded=await bookable(await fixture(a.ctx.applicationId,'7712346'));
  const old=await admitHistorical(a),path=`${publicPath(a)}/reservas/${old.id}`;
  const env=sharedFinancialEnv(a);
  let calls=0;
  const transport:typeof fetch=async(url,init)=>{
    calls++;
    assert.equal(init?.method,'GET');assert.equal(new URL(String(url)).pathname,`/v1/orders/${old.orderId}`);
    if(calls===1)return Response.json({error:'not_found'},{status:404});
    return Response.json(response(a,old,{status:'processed',status_detail:'accredited',total_paid_amount:'1.00',
      transactions:{payments:[{id:'PAY_1',status:'processed',status_detail:'accredited',amount:'1.00',paid_amount:'1.00',currency:'ARS'}],refunds:[],chargebacks:[]}}));
  };
  const off=await http(t,undefined,env,{financialFetch:transport});
  assert.deepEqual([...off.ticks.keys()],[PET_HOLD_EXPIRATION_CRON]);
  assert.equal((await webhook(off,old.orderId)).status,503);
  assert.equal((await off.call(path,a.token)).body.checkout.status,'ready');
  assert.equal((await off.call(`${operationsPath}?view=history`,a.admin)).body.items[0].operationId,old.id);
  assert.equal((await off.call(`${operationsPath}/${old.id}/reconcile`,a.admin,'POST',{})).status,409);
  assert.equal((await off.call(settingsPath,a.admin,'PUT',{pet_deposit_enabled:true,pet_deposit_amount:amount})).status,200);
  const unavailable=(await off.call(offerPath(a),a.token)).body;
  assert.equal(unavailable.deposit.available,false);
  assert.deepEqual(await off.post(a,{...a.selection,hora:'12:00',expectedOfferVersion:unavailable.offerVersion},randomUUID()),
    {status:409,body:{error:'PET_DEPOSIT_NOT_READY'}});
  const traditional=await off.call(`${publicPath(excluded)}/turnos`,excluded.token,'POST',excluded.selection);
  assert.equal(traditional.status,201);assert.equal(traditional.body.estado,'activo');assert.equal(traditional.body.operationId,undefined);
  assert.equal(calls,0);
  await q(`UPDATE turnos t JOIN pet_booking_operations o ON o.turno_id=t.id AND o.local_id=t.local_id
    SET t.pet_deposit_expires_at=TIMESTAMPADD(SECOND,-901,o.expires_at),o.created_at=TIMESTAMPADD(SECOND,-901,o.created_at),
      o.expires_at=TIMESTAMPADD(SECOND,-901,o.expires_at) WHERE o.id=? AND o.local_id=?`,[old.id,a.localId]);
  await off.ticks.get(PET_HOLD_EXPIRATION_CRON)!();
  const expired=await state(a,old);
  assert.equal(expired.estado,'cancelado');assert.equal(expired.cancellation_reason,'expired');assert.equal(expired.payment_state,'none');
  assert.equal((await off.call(path,a.token)).body.checkout.status,'closed');
  const slots=await off.call(`${publicPath(a)}/disponibilidad`,a.token,'POST',
    {mascotaId:a.mascotaId,servicioId:a.servicioId,extraIds:[],fecha:date});
  assert.ok(slots.body.slots.some((slot:{horaInicio:string})=>slot.horaInicio==='10:00'));
  await off.stop();
  const recovery=await http(t,undefined,{...env,PET_FINANCIAL_RECONCILIATION_ENABLED:'true',
    PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:String(a.localId)},{financialFetch:transport});
  const tick=recovery.ticks.get(PET_FINANCIAL_RECONCILIATION_CRON)!;
  await tick();
  const missing=await state(a,old);
  assert.equal(missing.last_error_code,'PET_ORDER_NOT_FOUND');assert.equal(missing.payment_state,'none');
  assert.equal((await webhook(recovery,old.orderId)).status,200);
  await tick();assert.equal(calls,1); // El webhook no elimina el backoff.
  await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[old.id,a.localId]);
  await tick();
  const late=await state(a,old);
  assert.equal(late.estado,'cancelado');assert.equal(late.order_id,old.orderId);assert.equal(late.review_reason,'PAYMENT_LATE');
  assert.equal(late.payment_state,'paid');assert.equal(late.accredited_amount,'1.00');assert.equal(calls,2);
});

test('Etapa 1: acceso comercial automático y aislado, OAuth pausado, historial piloto y reserva tradicional intactos',async t=>{
  const pilot=await bookable(await fixture()),fresh=await bookable(await fixture()),excluded=await bookable(await fixture());
  const beauty=await bookable(await fixture());
  await q("UPDATE locales SET business_type='BEAUTY' WHERE id=?",[beauty.localId]);
  await q('DELETE FROM mp_oauth_bindings WHERE local_id=? AND id=?',[fresh.localId,fresh.bindingId]);
  await q('UPDATE locales SET pet_deposit_amount=12.34 WHERE id=?',[pilot.localId]);
  const historical=await operation(pilot);
  selectPrivateRolloutFixture(t,pilot.localId);
  const pilotEnv={NODE_ENV:'test',JWT_SECRET:jwtKey,PET_FINANCIAL_PROFILE:'disabled',PET_BOOKING_MODE:'pilot_compatible',
    PET_FINANCIAL_PILOT_LOCAL_ID:String(pilot.localId),MP_DEPOSITS_CLIENT_ID:pilot.ctx.applicationId,MP_DEPOSITS_ENVIRONMENT:'test'};
  t.mock.property(process,'env',{...process.env,...pilotEnv});
  const before=await state(pilot,historical);
  const credentials=()=>q(`SELECT a.credential_revision,a.credentials_ciphertext,b.* FROM mp_oauth_accounts a
    JOIN mp_oauth_bindings b ON b.account_id=a.id WHERE b.local_id=? AND b.id=?`,[pilot.localId,pilot.bindingId]);
  const original=await credentials();
  const env={...pilotEnv,PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:String(excluded.localId)};
  const api=await http(t,undefined,env);
  assert.equal((await api.call(capability)).status,401);
  for(const [f,available] of [[pilot,true],[fresh,true],[excluded,false],[beauty,false]] as const){
    assert.deepEqual(await api.call(`${capability}?localId=${pilot.localId}`,f.admin),
      {status:200,body:{localId:f.localId,commercialAvailable:available}});
  }
  const initial=await api.call(settingsPath,fresh.admin);
  assert.deepEqual(initial,{status:200,body:{pet_deposit_enabled:false,pet_deposit_amount:null,currency:'ARS',mpConfigured:false,
    depositReadiness:'not_linked',commercial:{version:1,connection:'not_linked',credentialStatus:'unknown_or_review',
      serviceAvailable:false,effectiveStatus:'not_linked'}}});
  assert.equal((await api.call(settingsPath,fresh.admin,'PUT',{pet_deposit_enabled:true,pet_deposit_amount:amount})).status,409);
  const linked=await api.call(settingsPath,pilot.admin);
  assert.equal(linked.body.commercial.connection,'linked');
  assert.equal(linked.body.commercial.serviceAvailable,false);
  assert.equal(linked.body.pet_deposit_amount,amount);
  const list=await api.call(`${operationsPath}?view=history`,pilot.admin);
  assert.deepEqual(list.body.items.map((item:{operationId:string})=>item.operationId),[historical.id]);
  const detail=`${operationsPath}/${historical.id}`;
  assert.equal((await api.call(detail,pilot.admin)).body.canRequestReconciliation,false);
  assert.deepEqual((await api.call(`${operationsPath}?view=activity`,fresh.admin)).body,{items:[],reviewCount:0,nextCursor:null});
  assert.equal((await api.call(detail,fresh.admin)).status,404);
  assert.equal((await api.call(`${detail}/reconcile`,fresh.admin,'POST',{})).status,404);
  assert.equal((await api.call(`${detail}/reconcile`,pilot.admin,'POST',{})).status,409);
  assert.equal((await api.call(settingsPath,excluded.admin)).status,403);
  assert.equal((await api.call(settingsPath,excluded.admin,'PUT',{pet_deposit_enabled:false,pet_deposit_amount:amount})).status,403);
  assert.equal((await api.call(`${operationsPath}?view=activity`,excluded.admin)).status,403);
  assert.equal((await api.call(detail,excluded.admin)).status,403);
  assert.equal((await api.call(`${detail}/acknowledge`,excluded.admin,'POST',{expectedVersion:1})).status,403);
  assert.equal((await api.call(settingsPath,beauty.admin)).status,403);
  const attempt=await adminStore.createAttempt(pilot.ctx,MP_OAUTH_REDIRECT_URI);
  assert.equal((await api.call(`${oauth}/callback?state=${attempt.state}&code=fixture`)).status,503);
  for(const [path,method] of [['status','GET'],['start','POST'],['confirm','POST'],['refresh','POST'],['binding','DELETE']]){
    assert.equal((await api.call(`${oauth}/${path}`,pilot.admin,method)).status,503);
    assert.equal((await api.call(`${oauth}/${path}`,excluded.admin,method)).status,403);
  }
  await assert.rejects(assertExclusiveOAuthSeller(pool,{...pilot.ctx,localId:fresh.localId},pilot.grant.sellerId,false),{code:'SELLER_CHANGE_UNAVAILABLE'});
  const traditional=await api.call(`${publicPath(excluded)}/turnos`,excluded.token,'POST',excluded.selection);
  assert.equal(traditional.status,201);assert.equal(traditional.body.estado,'activo');
  assert.deepEqual(await q('SELECT id FROM pet_booking_operations WHERE local_id IN (?,?)',[fresh.localId,excluded.localId]),[]);
  const invalid=await http(t,undefined,{...env,PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:`${excluded.localId},invalid`});
  assert.equal((await invalid.call(capability,pilot.admin)).body.commercialAvailable,false);
  assert.equal((await invalid.call(settingsPath,pilot.admin)).status,403);
  assert.equal((await invalid.call(detail,pilot.admin)).status,403);
  const reopened=await http(t,undefined,pilotEnv);
  assert.equal((await reopened.call(capability,excluded.admin)).body.commercialAvailable,true);
  assert.equal((await reopened.call(settingsPath,excluded.admin)).body.pet_deposit_amount,null);
  await q('UPDATE locales SET activo=0 WHERE id=?',[fresh.localId]);
  assert.equal((await reopened.call(capability,fresh.admin)).body.commercialAvailable,false);
  assert.equal((await reopened.call(settingsPath,fresh.admin)).status,403);
  assert.deepEqual(await credentials(),original);
  assert.deepEqual(await state(pilot,historical),before);
});

function sharedOAuthEnv(f:Fixture){
  return {NODE_ENV:'test',JWT_SECRET:jwtKey,PET_FINANCIAL_PROFILE:'disabled',PET_BOOKING_MODE:'pilot_compatible',
    PET_FINANCIAL_PILOT_CREATION_ENABLED:'false',PET_FINANCIAL_RECONCILIATION_ENABLED:'false',
    PET_FINANCIAL_LOCAL_EXECUTION_ENABLED:'false',PET_FINANCIAL_LOCAL_QUERY_ENABLED:'false',
    PET_COMMERCIAL_ADMISSION_ENABLED:'false',PET_COMMERCIAL_EXECUTION_ENABLED:'false',
    PET_COMMERCIAL_OAUTH_ENABLED:'true',MP_DEPOSITS_CLIENT_ID:f.ctx.applicationId,MP_DEPOSITS_ENVIRONMENT:'test',
    MP_DEPOSITS_CLIENT_SECRET:'fixture-shared-only',FRONTEND_URL:f.config.frontendUrl,
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64')};
}

function sharedOAuthProvider(applicationId:string){
  const grants=new Map<string,{seller:string; before?:()=>Promise<void>; identity?:string}>();
  const identities=new Map<string,string>();
  const exchanges:string[]=[],identityChecks:string[]=[];
  const fetchImpl:typeof fetch=async (input,init)=>{
    const url=String(input);
    if(url==='https://api.mercadopago.com/oauth/token'&&init?.method==='POST'){
      const body=JSON.parse(String(init.body)) as Record<string,string>;
      assert.equal(body.client_id,applicationId);
      assert.equal(body.grant_type,'authorization_code');
      assert.equal(body.redirect_uri,MP_OAUTH_REDIRECT_URI);
      assert.match(body.code_verifier,/^[A-Za-z0-9_-]{43}$/);
      assert.equal(body.test_token,'true');
      const requested=grants.get(body.code);assert.ok(requested);
      exchanges.push(body.code);
      await requested.before?.();
      const token=`fixture-access-${body.code}`;
      identities.set(token,requested.identity??requested.seller);
      return Response.json({user_id:requested.seller,access_token:token,refresh_token:`fixture-refresh-${body.code}`,
        token_type:'bearer',expires_in:3600,scope:'read write offline_access',live_mode:false});
    }
    assert.equal(url,'https://api.mercadolibre.com/users/me');
    assert.equal(init?.method,'GET');
    const token=new Headers(init.headers).get('Authorization')?.slice(7)??'';
    const identity=identities.get(token);assert.ok(identity);
    identityChecks.push(token);
    return Response.json({id:identity});
  };
  return {fetchImpl,exchanges,identityChecks,grants};
}

type SharedApi=Awaited<ReturnType<typeof http>>;
async function sharedStart(api:SharedApi,b:Buyer,applicationId:string){
  const response=await api.call(`${oauth}/start`,b.admin,'POST');
  assert.equal(response.status,200);
  const authorization=new URL(response.body.authorizationUrl);
  assert.equal(authorization.searchParams.get('client_id'),applicationId);
  assert.equal(authorization.searchParams.get('code_challenge_method'),'S256');
  const value=authorization.searchParams.get('state');assert.ok(value);
  return value;
}

async function sharedCallback(api:SharedApi,code:string,value:string,result:string){
  const response=await api.call(`${oauth}/callback?state=${value}&code=${code}`);
  assert.equal(response.status,303);
  assert.ok('location' in response&&response.location);
  const url=new URL(response.location);
  assert.equal(url.searchParams.get('mp_oauth'),result);
  return Number(url.searchParams.get('attempt_id'));
}

test('Etapa 2: primer vínculo, duplicado verificado y recuperación auditada del titular sin tocar historial ni habilitar cobros',async t=>{
  const titular=await bookable(await fixture()),otro=await bookable(await fixture()),excluido=await bookable(await fixture());
  const {applicationId,environment}=titular.ctx,seller=titular.grant.sellerId;
  await q('DELETE FROM mp_oauth_bindings WHERE id=? AND local_id=?',[titular.bindingId,titular.localId]);
  // Fixture sin vínculo NI cuenta preexistente en el namespace compartido.
  await q('DELETE FROM mp_oauth_accounts WHERE id=? AND application_id=?',[titular.accountId,applicationId]);
  const env={...sharedOAuthEnv(titular),PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:String(excluido.localId)};
  t.mock.property(process,'env',{...process.env,...env});
  const provider=sharedOAuthProvider(applicationId);
  const api=await http(t,undefined,env,{skipWorkers:true,oauthFetch:provider.fetchImpl});
  const oauthStatus=(b:Buyer)=>api.call(`${oauth}/status`,b.admin);
  const confirm=(b:Buyer,attemptId:number)=>api.call(`${oauth}/confirm`,b.admin,'POST',{attemptId});
  assert.equal((await oauthStatus(titular)).body.commercialAction,'link');
  assert.equal((await api.call(capability,excluido.admin)).body.commercialAvailable,false);
  assert.equal((await api.call(`${oauth}/start`,excluido.admin,'POST')).status,403);
  const auth=await sharedStart(api,titular,applicationId);
  provider.grants.set('alta',{seller});
  const first=await sharedCallback(api,'alta',auth,'confirmation');
  assert.equal((await oauthStatus(titular)).body.commercialAction,'confirm');
  assert.equal((await confirm(otro,first)).status,410);
  assert.equal((await confirm(titular,first)).status,200);
  const credentials=()=>q(`SELECT b.id AS bindingId,b.account_id AS accountId,b.connected_at,b.disconnected_at,
    a.credential_revision,a.credentials_ciphertext FROM mp_oauth_bindings b JOIN mp_oauth_accounts a ON a.id=b.account_id
    WHERE b.local_id=? AND b.application_id=? AND b.environment=?`,[titular.localId,applicationId,environment]);
  const original=(await credentials())[0];
  assert.equal(original.credential_revision,1);
  const receiver={...titular,bindingId:original.bindingId as number,accountId:original.accountId as number};
  const history=await operation(receiver),before=await state(receiver,history);
  assert.deepEqual(provider.exchanges,['alta']);

  provider.grants.set('duplicado',{seller});
  const rejectedAttempt=await sharedCallback(api,'duplicado',await sharedStart(api,otro,applicationId),'blocked');
  assert.deepEqual(provider.exchanges,['alta','duplicado']);
  assert.equal(provider.identityChecks.length,2);
  assert.deepEqual(await credentials(),[original]);
  assert.equal((await confirm(otro,rejectedAttempt)).status,410);
  const duplicate=async()=> (await q(`SELECT id,state,verified_at,impact_scope,affected_seller_id,fence
    FROM mp_oauth_operations WHERE application_id=? AND environment=? AND local_id=? AND oauth_attempt_id=?`,
    [applicationId,environment,otro.localId,rejectedAttempt]))[0];
  assert.equal((await duplicate()).state,'closed_unconfirmed');assert.ok((await duplicate()).verified_at);
  assert.equal((await duplicate()).affected_seller_id,seller);
  assert.equal((await oauthStatus(titular)).body.commercialAction,'reconnect');
  assert.equal((await oauthStatus(otro)).body.commercialAction,'link');
  assert.equal((await api.call(`${oauth}/binding`,titular.admin,'DELETE')).status,503);
  assert.equal((await api.call(`${oauth}/refresh`,titular.admin,'POST')).status,503);

  provider.grants.set('recuperacion',{seller});
  const recovery=await sharedCallback(api,'recuperacion',await sharedStart(api,titular,applicationId),'confirmation');
  assert.equal((await confirm(otro,recovery)).status,410);
  assert.equal((await duplicate()).impact_scope,'seller');
  assert.deepEqual(await credentials(),[original]);
  assert.equal((await confirm(titular,recovery)).status,200);
  assert.equal((await duplicate()).impact_scope,'none');
  const [current]=await credentials();
  assert.equal(current.credential_revision,2);assert.notEqual(current.credentials_ciphertext,original.credentials_ciphertext);
  assert.equal(current.bindingId,original.bindingId);assert.equal(current.accountId,original.accountId);
  assert.deepEqual(current.connected_at,original.connected_at);
  const audit=await q('SELECT event_type,reason_code,actor_user_id FROM mp_oauth_operation_events WHERE operation_id=? ORDER BY id',[(await duplicate()).id]);
  assert.ok(audit.some(row=>row.event_type==='closed_unconfirmed'&&row.reason_code==='duplicate_owner_verified'));
  const lastAudit=audit[audit.length-1];
  assert.equal(lastAudit?.event_type,'resolved_by_reauth');
  assert.equal(lastAudit?.actor_user_id,titular.ctx.userId);
  assert.equal(lastAudit?.reason_code,`reauth_fence_${Number((await duplicate()).fence)+1}`);
  assert.equal(await assertExclusiveOAuthSeller(pool,titular.ctx,seller,false),seller);
  await assert.rejects(assertExclusiveOAuthSeller(pool,{...titular.ctx,localId:otro.localId},seller,false),{code:'SELLER_CHANGE_UNAVAILABLE'});
  provider.grants.set('vendedor-propio',{seller:'7712378'});
  const otherSeller=await sharedCallback(api,'vendedor-propio',await sharedStart(api,otro,applicationId),'confirmation');
  const ownBinding=await confirm(otro,otherSeller);
  assert.equal(ownBinding.status,200);assert.equal(ownBinding.body.binding.sellerId,'7712378');
  assert.deepEqual(await credentials(),[current]);
  assert.deepEqual(await state(receiver,history),before);
  assert.equal((await api.call(settingsPath,titular.admin)).body.commercial.serviceAvailable,false);
  assert.equal((await api.call(`${operationsPath}/${history.id}/reconcile`,titular.admin,'POST',{})).status,404);
  assert.equal((await api.post(otro,otro.selection,randomUUID())).body.estado,'activo');
  assert.deepEqual(await q('SELECT id FROM pet_booking_operations WHERE local_id=?',[otro.localId]),[]);
  assert.deepEqual(provider.exchanges,['alta','duplicado','recuperacion','vendedor-propio']);
});

test('Etapa 2: recuperación no despacha ante canje activo o ambiguo y conserva journal y receptor',async t=>{
  const titular=await bookable(await fixture()),otro=await bookable(await fixture());
  const env=sharedOAuthEnv(titular);
  t.mock.property(process,'env',{...process.env,...env});
  const provider=sharedOAuthProvider(titular.ctx.applicationId);
  const api=await http(t,undefined,env,{skipWorkers:true,oauthFetch:provider.fetchImpl});
  const seller=titular.grant.sellerId;
  provider.grants.set('duplicado',{seller});
  await sharedCallback(api,'duplicado',await sharedStart(api,otro,titular.ctx.applicationId),'blocked');
  const titularState=await sharedStart(api,titular,titular.ctx.applicationId);
  let entered!:()=>void,release!:()=>void;
  const inFlight=new Promise<void>(resolve=>{entered=resolve;});
  const proceed=new Promise<void>(resolve=>{release=resolve;});
  provider.grants.set('ambiguo',{seller,before:async()=>{entered();await proceed;throw Error('respuesta simulada perdida');}});
  const active=sharedCallback(api,'ambiguo',await sharedStart(api,otro,titular.ctx.applicationId),'error');
  try {
    await inFlight;
    assert.equal((await api.call(`${oauth}/status`,titular.admin)).body.commercialAction,'busy');
    await sharedCallback(api,'no-despachar',titularState,'error');
    assert.deepEqual(provider.exchanges,['duplicado','ambiguo']);
  }finally{release();await active;}
  const evidence=()=>q(`SELECT id,fence,state,impact_scope FROM mp_oauth_operations WHERE application_id=? ORDER BY fence`,[titular.ctx.applicationId]);
  const blocked=await evidence();
  assert.deepEqual(blocked.map(row=>[row.state,row.impact_scope]),[['closed_unconfirmed','seller'],['uncertain','unknown']]);
  assert.equal((await api.call(`${oauth}/status`,titular.admin)).body.commercialAction,'review');
  assert.equal((await api.call(`${oauth}/start`,titular.admin,'POST')).status,503);
  assert.deepEqual(await evidence(),blocked);
  assert.deepEqual(provider.exchanges,['duplicado','ambiguo']);
});

test('Etapa 2: exclusión posterior al inicio, callback de único uso y autoridad revocada antes de promover',async t=>{
  const local=await bookable(await fixture()),otro=await bookable(await fixture());
  const env=sharedOAuthEnv(local),app=local.ctx.applicationId;
  t.mock.property(process,'env',{...process.env,...env});
  const provider=sharedOAuthProvider(app),options={skipWorkers:true,oauthFetch:provider.fetchImpl};
  const api=await http(t,undefined,env,options);
  const old=await sharedStart(api,otro,app);
  const excluded=await http(t,undefined,{...env,PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:String(otro.localId)},options);
  await sharedCallback(excluded,'no-enviar',old,'error');
  assert.deepEqual(provider.exchanges,[]);
  let entered!:()=>void,release!:()=>void;
  const inFlight=new Promise<void>(resolve=>{entered=resolve;});
  const proceed=new Promise<void>(resolve=>{release=resolve;});
  provider.grants.set('tardio',{seller:local.grant.sellerId,before:async()=>{entered();await proceed;}});
  const issued=await sharedStart(api,local,app);
  const pending=sharedCallback(api,'tardio',issued,'confirmation');
  try{
    await inFlight;
    await sharedCallback(api,'no-replay',issued,'error');
  }finally{release();}
  const attempt=await pending;
  const confirm=(api:SharedApi)=>api.call(`${oauth}/confirm`,local.admin,'POST',{attemptId:attempt});
  const late=await http(t,undefined,{...env,PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:String(local.localId)},options);
  assert.equal((await confirm(late)).status,403);
  await q('UPDATE usuarios SET activo=0 WHERE id=? AND local_id=?',[local.ctx.userId,local.localId]);
  assert.equal((await confirm(api)).status,403);
  const [account]=await q('SELECT credential_revision FROM mp_oauth_accounts WHERE id=? AND application_id=?',[local.accountId,app]);
  assert.equal(account.credential_revision,1);
  const [journal]=await q('SELECT state,verified_at FROM mp_oauth_operations WHERE application_id=? AND local_id=? AND oauth_attempt_id=?',[app,local.localId,attempt]);
  assert.equal(journal.state,'result_retained');assert.ok(journal.verified_at);

  // Revocation while HTTP is already in flight preserves the owned journal, but never stages.
  let enteredAgain!:()=>void,releaseAgain!:()=>void;
  const remoteStarted=new Promise<void>(resolve=>{enteredAgain=resolve;});
  const remoteFinish=new Promise<void>(resolve=>{releaseAgain=resolve;});
  provider.grants.set('inactivo',{seller:'7712378',before:async()=>{enteredAgain();await remoteFinish;}});
  const alreadyDispatched=sharedCallback(api,'inactivo',old,'error');
  try{
    await remoteStarted;
    await q('UPDATE locales SET activo=0 WHERE id=?',[otro.localId]);
  }finally{releaseAgain();await alreadyDispatched;}
  const [ownedJournal]=await q('SELECT state,verified_at FROM mp_oauth_operations WHERE application_id=? AND local_id=?',[app,otro.localId]);
  assert.equal(ownedJournal.state,'uncertain');assert.ok(ownedJournal.verified_at);
  const [unoccupied]=await q('SELECT phase FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',[app,local.ctx.environment]);
  assert.equal(unoccupied.phase,'idle');
  assert.deepEqual(provider.exchanges,['tardio','inactivo']);
});

test('Etapa 2: recuperación con otro vendedor verificado no promueve credenciales ni cierra el impacto',async t=>{
  const titular=await bookable(await fixture()),otro=await bookable(await fixture());
  const env=sharedOAuthEnv(titular),app=titular.ctx.applicationId,seller=titular.grant.sellerId;
  t.mock.property(process,'env',{...process.env,...env});
  const provider=sharedOAuthProvider(app);
  const api=await http(t,undefined,env,{skipWorkers:true,oauthFetch:provider.fetchImpl});
  provider.grants.set('duplicado',{seller});
  await sharedCallback(api,'duplicado',await sharedStart(api,otro,app),'blocked');
  provider.grants.set('otro-vendedor',{seller:'7712377'});
  await sharedCallback(api,'otro-vendedor',await sharedStart(api,titular,app),'blocked');
  const [account]=await q('SELECT credential_revision,seller_id FROM mp_oauth_accounts WHERE id=? AND application_id=?',[titular.accountId,app]);
  assert.equal(account.credential_revision,1);assert.equal(account.seller_id,seller);
  const [rejected]=await q('SELECT id,impact_scope FROM mp_oauth_operations WHERE application_id=? AND local_id=?',[app,otro.localId]);
  assert.equal(rejected.impact_scope,'seller');
  assert.deepEqual(await q("SELECT id FROM mp_oauth_operation_events WHERE operation_id=? AND event_type='resolved_by_reauth'",[rejected.id]),[]);
  assert.deepEqual(provider.exchanges,['duplicado','otro-vendedor']);
  assert.equal(provider.identityChecks.length,2);
});
function supervised(b:Buyer, extra:Record<string,string>={}) {
  return {NODE_ENV:'production',PET_COMMERCIAL_SUPERVISED_ENABLED:'true',PET_COMMERCIAL_SUPERVISED_LOCAL_ID:String(b.localId),
    PET_COMMERCIAL_SUPERVISED_SLUG:b.slug,PET_COMMERCIAL_SUPERVISED_SELLER_ID:b.grant.sellerId,
    PET_COMMERCIAL_MP_CLIENT_ID:b.ctx.applicationId,PET_COMMERCIAL_MP_CLIENT_SECRET:'fixture-commercial-only',
    PET_COMMERCIAL_MP_WEBHOOK_SECRET:webhookSecret,FRONTEND_URL:b.config.frontendUrl,
    MP_CREDENTIALS_ACTIVE_KEY_ID:'v1',MP_CREDENTIALS_ENCRYPTION_KEY_V1:randomBytes(32).toString('base64'),...extra};
}

test('supervisado: el preflight es de lectura, acepta el alcance y veta identidad, legacy, gate, binding y journal extranjeros',async t=>{
  const b=await bookable(await fixture()),outside=await bookable(await fixture(b.ctx.applicationId,'7712346'));
  const env=supervised(b),candidate=resolveSupervisedCommercial(env)!;
  const bound=await bindFixtureScope(b,b.ctx.applicationId,'production',b.grant.sellerId);
  const rewrap=candidate.cipher.encrypt(JSON.stringify(bound.grant),accountAAD(candidate.oauthScope,b.grant.sellerId));
  await q('UPDATE mp_oauth_accounts SET credentials_ciphertext=? WHERE id=? AND application_id=? AND environment=\'production\'',[rewrap,bound.accountId,b.ctx.applicationId]);
  const check=()=>inspectCommercialPreflight(pool,env);
  const snapshot=()=>q(`SELECT b.id,b.local_id,b.account_id,b.disconnected_at,a.credential_revision,a.credential_state,
    a.credentials_ciphertext,a.scopes FROM mp_oauth_bindings b JOIN mp_oauth_accounts a
    ON a.id=b.account_id AND a.application_id=b.application_id AND a.environment=b.environment
    WHERE b.local_id=? AND b.application_id=? AND b.environment='production'`,[b.localId,b.ctx.applicationId]);
  const original=await snapshot();
  assert.deepEqual(await check(),{status:'GO',blockers:[]});
  assert.deepEqual(await snapshot(),original);
  await q("UPDATE usuarios SET activo=0 WHERE local_id=? AND rol='admin'",[b.localId]);
  assert.deepEqual(await check(),{status:'NO_GO',blockers:['ADMIN_UNAVAILABLE']});
  await q("UPDATE usuarios SET activo=1 WHERE local_id=? AND rol='admin'",[b.localId]);
  assert.deepEqual(await check(),{status:'GO',blockers:[]});
  assert.deepEqual(await inspectCommercialPreflight(pool,{...env,PET_COMMERCIAL_SUPERVISED_SLUG:outside.slug}),{status:'NO_GO',blockers:['LOCAL_IDENTITY']});
  assert.deepEqual(await snapshot(),original);
  assert.deepEqual(await inspectCommercialPreflight(pool,{...env,PET_FINANCIAL_PILOT_LOCAL_ID:String(outside.localId),
    MP_DEPOSITS_CLIENT_ID:b.ctx.applicationId,MP_DEPOSITS_ENVIRONMENT:'production'}),{status:'NO_GO',blockers:['CONFIGURATION']});
  await q("UPDATE locales SET mp_access_token='fixture-not-a-token' WHERE id=?",[b.localId]);
  assert.deepEqual(await check(),{status:'NO_GO',blockers:['LEGACY_TOKEN']});
  await q('UPDATE locales SET mp_access_token=NULL WHERE id=?',[b.localId]);
  const historicalScope=await fixture(undefined,'7712347');
  const historicalBinding=await q<ResultSetHeader>(`INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at)
    VALUES (?,?,?,?,?,UTC_TIMESTAMP(3))`,[b.localId,historicalScope.accountId,historicalScope.ctx.applicationId,
      historicalScope.ctx.environment,historicalScope.ctx.userId]);
  const historical=await operation({...b,ctx:{...historicalScope.ctx,localId:b.localId},accountId:historicalScope.accountId,
    bindingId:historicalBinding.insertId,grant:historicalScope.grant});
  await q('UPDATE pet_booking_operations SET create_admitted_at=UTC_TIMESTAMP(3) WHERE id=?',[historical.id]);
  assert.ok((await check()).blockers.includes('HISTORICAL_SCOPE_CONFLICT'));
  await q('DELETE FROM pet_booking_operations WHERE id=?',[historical.id]);
  await q('DELETE FROM turnos WHERE id=?',[historical.turnoId]);
  await q('DELETE FROM mp_oauth_bindings WHERE id=?',[historicalBinding.insertId]);
  assert.deepEqual(await check(),{status:'GO',blockers:[]});
  const foreignCtx={...outside.ctx,applicationId:b.ctx.applicationId,environment:'production' as const};
  await q(`INSERT INTO mp_oauth_bindings(local_id,account_id,application_id,environment,connected_by,connected_at,disconnected_at)
    VALUES (?,?,?,'production',?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,[outside.localId,bound.accountId,b.ctx.applicationId,foreignCtx.userId]);
  assert.ok((await check()).blockers.includes('SELLER_CONFLICT'));
  await q('DELETE FROM mp_oauth_bindings WHERE local_id=? AND application_id=? AND environment=\'production\'',[outside.localId,b.ctx.applicationId]);
  const attempt=await adminStore.createAttempt(foreignCtx,MP_OAUTH_REDIRECT_URI);
  const claim=await adminStore.claimCallback(foreignCtx.applicationId,foreignCtx.environment,attempt.state);
  await adminStore.receiveAuthorizationSubject(foreignCtx,claim.attemptId,b.grant.sellerId);
  const gate=()=>q('SELECT * FROM mp_oauth_exchange_gates WHERE application_id=? AND environment=?',[foreignCtx.applicationId,foreignCtx.environment]);
  const occupied=await gate();
  assert.deepEqual((await check()).blockers,['SELLER_CONFLICT','EXCHANGE_GATE','ACTIVE_ATTEMPT','BINDING_NOT_READY']);
  assert.deepEqual(await gate(),occupied);
  await q('UPDATE mp_oauth_exchange_gates SET deadline_at=UTC_TIMESTAMP(3) WHERE application_id=? AND environment=?',[foreignCtx.applicationId,foreignCtx.environment]);
  const stranded=await gate();assert.ok((await check()).blockers.includes('EXCHANGE_GATE'));assert.deepEqual(await gate(),stranded);
  await adminStore.failCallback(foreignCtx,claim.attemptId);
  const evidence=()=>q('SELECT * FROM mp_oauth_operations WHERE local_id=? AND application_id=?',[outside.localId,foreignCtx.applicationId]);
  const before=await evidence();
  assert.deepEqual((await check()).blockers,['SELLER_CONFLICT','BINDING_NOT_READY']);
  assert.deepEqual(await evidence(),before);
  const unavailable=({getConnection:async()=>{throw new Error('fixture-db');}} as unknown) as Parameters<typeof inspectCommercialPreflight>[0];
  assert.deepEqual(await inspectCommercialPreflight(unavailable,env),{status:'NO_GO',blockers:['DATABASE_UNAVAILABLE']});
});

test('runtime supervisado previo con OAuth simulado aislado: CAS y recuperación de la misma Order',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey});
  const b=await bookable(await fixture()),pilot=await bookable(await fixture());
  selectPrivateRolloutFixture(t,pilot.localId);
  const initial=supervised(b,{PET_FINANCIAL_PILOT_LOCAL_ID:String(pilot.localId),MP_DEPOSITS_CLIENT_ID:pilot.ctx.applicationId,
    MP_DEPOSITS_CLIENT_SECRET:'fixture-pilot',MP_DEPOSITS_ENVIRONMENT:'test'});
  const closed=await http(t,undefined,{...initial,PET_COMMERCIAL_SUPERVISED_ENABLED:'false'});
  assert.equal((await closed.call(settingsPath,b.admin)).body.commercial.connection,'not_linked');
  assert.equal((await closed.call(`${oauth}/status`,b.admin)).status,503);
  await closed.stop();

  let grant=nextGrant(b.grant.sellerId),gets=0,creates=0,exchanges=0,refreshes=0,nextGet:()=>Promise<Response>;
  let previousRefreshToken:string|undefined;
  const provider=t.mock.fn<typeof fetch>(async(url,init)=>{
    const target=new URL(String(url));
    if(target.pathname==='/oauth/token'){
      const input=JSON.parse(String(init?.body));
      assert.equal(input.client_id,b.ctx.applicationId);assert.equal(input.test_token,'false');
      if(input.grant_type==='refresh_token'){
        assert.ok(previousRefreshToken);assert.equal(input.refresh_token,previousRefreshToken);refreshes++;
      }else{
        assert.equal(input.grant_type,'authorization_code');assert.equal(input.redirect_uri,MP_OAUTH_REDIRECT_URI);
        assert.ok(input.code_verifier);exchanges++;
      }
      return Response.json({access_token:grant.accessToken,refresh_token:grant.refreshToken,user_id:grant.sellerId,
        token_type:'Bearer',scope:'read write offline_access',expires_in:3600,live_mode:true});
    }
    if(target.pathname==='/users/me'){
      assert.equal(new Headers(init?.headers).get('authorization'),`Bearer ${grant.accessToken}`);
      return Response.json({id:grant.sellerId});
    }
    assert.ok(target.pathname.startsWith('/v1/orders'));
    assert.equal(new Headers(init?.headers).get('authorization'),`Bearer ${grant.accessToken}`);
    if(init?.method==='GET'){gets++;return nextGet();}
    assert.equal(init?.method,'POST');creates++;
    return Response.json(response(b,{id:JSON.parse(String(init?.body)).external_reference},{total_amount:amount}));
  });
  t.mock.method(globalThis,'fetch',provider);
  const activeEnv={...initial,PET_COMMERCIAL_ADMISSION_ENABLED:'true',PET_COMMERCIAL_EXECUTION_ENABLED:'true'};
  const api=await http(t,undefined,activeEnv,{simulatedOAuth:true});
  const fixtureOAuth='/fixture/previous-oauth';
  assert.equal((await api.call(settingsPath,b.admin)).body.commercial.connection,'not_linked');
  assert.equal((await api.call(`${oauth}/status`,pilot.admin)).status,503);
  assert.equal((await api.call(`${oauth}/binding`,b.admin,'DELETE')).status,503);
  assert.deepEqual([...api.ticks.keys()],[PET_HOLD_EXPIRATION_CRON,PET_FINANCIAL_RECONCILIATION_CRON]);
  const reauth=async(client:typeof api)=>{
    const started=await client.call(`${fixtureOAuth}/start`,b.admin,'POST');assert.equal(started.status,200);
    const authorization=new URL(started.body.authorizationUrl);
    assert.equal(authorization.searchParams.get('code_challenge_method'),'S256');
    const callback=await client.call(`${fixtureOAuth}/callback?state=${authorization.searchParams.get('state')}&code=fixture-code`);
    assert.equal(callback.status,303);
    const redirected=new URL(callback.location!);assert.equal(redirected.searchParams.get('mp_oauth'),'confirmation');
    const attemptId=Number(redirected.searchParams.get('attempt_id'));
    assert.equal((await client.call(`${fixtureOAuth}/confirm`,b.admin,'POST',{attemptId})).status,200);
  };
  const account=async()=>(await q(`SELECT a.id,b.id AS binding,a.credential_revision,a.credential_state,a.credentials_ciphertext
    FROM mp_oauth_accounts a JOIN mp_oauth_bindings b ON b.account_id=a.id WHERE b.local_id=? AND a.application_id=?
      AND a.environment='production'`,[b.localId,b.ctx.applicationId]))[0];
  await reauth(api);
  const first=await account();
  assert.equal(first.credential_revision,1);
  assert.deepEqual(await inspectCommercialPreflight(pool,initial),{status:'GO',blockers:[]});
  await api.call(settingsPath,b.admin,'PUT',{pet_deposit_enabled:true,pet_deposit_amount:amount});
  const offer=(await api.call(offerPath(b),b.token)).body;
  const noBooking=async()=>{
    assert.deepEqual(await api.post(b,{...b.selection,expectedOfferVersion:offer.offerVersion},randomUUID()),
      {status:409,body:{error:'PET_DEPOSIT_NOT_READY'}});
    assert.deepEqual(await q('SELECT id FROM turnos WHERE local_id=?',[b.localId]),[]);
    assert.deepEqual(await q('SELECT id FROM pet_booking_operations WHERE local_id=?',[b.localId]),[]);
  };
  await q('UPDATE mp_oauth_accounts SET expires_at=UTC_TIMESTAMP(3) WHERE id=?',[first.id]);await noBooking();
  await q("UPDATE mp_oauth_accounts SET expires_at=TIMESTAMPADD(HOUR,1,UTC_TIMESTAMP(3)),credential_state='review_required' WHERE id=?",[first.id]);await noBooking();
  await q("UPDATE mp_oauth_accounts SET credential_state='ready',credentials_ciphertext='invalid' WHERE id=?",[first.id]);await noBooking();
  await q('UPDATE mp_oauth_accounts SET credentials_ciphertext=? WHERE id=?',[first.credentials_ciphertext,first.id]);
  await q("UPDATE mp_oauth_accounts SET seller_id='7712347' WHERE id=?",[first.id]);await noBooking();
  await q('UPDATE mp_oauth_accounts SET seller_id=? WHERE id=?',[b.grant.sellerId,first.id]);
  const key=randomUUID(),created=await api.post(b,{...b.selection,expectedOfferVersion:offer.offerVersion},key);
  assert.equal(created.status,201);
  const id=created.body.operationId as string,orderId=`ORD_${id}`,original=await state(b,{id});
  assert.equal(original.checkout_state,'ready');
  await api.stop();

  const paused=await http(t,undefined,{...activeEnv,PET_COMMERCIAL_ADMISSION_ENABLED:'false'},{simulatedOAuth:true});
  assert.equal((await webhook(paused,orderId,false,true)).status,401);
  assert.equal((await webhook(paused,orderId,true)).status,503);
  const tick=paused.ticks.get(PET_FINANCIAL_RECONCILIATION_CRON)!;
  const due=async()=>{
    assert.equal((await webhook(paused,orderId,true,true)).status,200);
    await q('UPDATE pet_booking_operations SET next_reconcile_at=UTC_TIMESTAMP(3) WHERE id=? AND local_id=?',[id,b.localId]);
  };
  nextGet=async()=>Response.json({error:'invalid_token'},{status:403});
  await due();await tick();assert.equal((await account()).credential_state,'ready');
  nextGet=async()=>Response.json({error:'invalid_token'},{status:401});
  await due();await tick();assert.equal((await account()).credential_state,'review_required');
  assert.equal((await paused.call(settingsPath,b.admin)).body.commercial.connection,'reconnect_required');
  assert.equal((await paused.post(b,b.selection,key)).body.operationId,id);
  grant=nextGrant(b.grant.sellerId);await reauth(paused);
  const recovered=await account();assert.equal(recovered.id,first.id);assert.equal(recovered.binding,first.binding);
  assert.equal(recovered.credential_revision,2);assert.equal(recovered.credential_state,'ready');
  let signalEntered!:()=>void,reply!: (response:Response)=>void;
  const entered=new Promise<void>(resolve=>{signalEntered=resolve;});
  const finish=new Promise<Response>(resolve=>{reply=resolve;});
  nextGet=()=>{signalEntered();return finish;};
  await due();const pending=tick();await entered;
  try { grant=nextGrant(b.grant.sellerId);await reauth(paused); }
  finally { reply(Response.json({error:'invalid_access_token'},{status:401}));await pending; }
  assert.equal((await account()).credential_revision,3);assert.equal((await account()).credential_state,'ready');

  const expireCredential=()=>q('UPDATE mp_oauth_accounts SET expires_at=UTC_TIMESTAMP(3) WHERE id=?',[first.id]);
  previousRefreshToken=grant.refreshToken;grant=nextGrant(b.grant.sellerId);
  await expireCredential();
  assert.deepEqual(await paused.call(`${fixtureOAuth}/refresh`,b.admin,'POST',{}),{status:200,body:{status:'renewed'}});
  assert.equal((await account()).credential_revision,4);
  previousRefreshToken=grant.refreshToken;grant=nextGrant(b.grant.sellerId);
  await expireCredential();
  nextGet=async()=>Response.json(response(b,{id},{total_amount:amount,status:'processed',status_detail:'accredited',total_paid_amount:amount,
    transactions:{payments:[{id:'P1',status:'processed',status_detail:'accredited',amount,paid_amount:amount,currency:'ARS'}],refunds:[],chargebacks:[]}}));
  await due();await tick();
  assert.equal((await account()).credential_revision,5);
  const settled=await state(b,{id});
  assert.equal(settled.estado,'activo');assert.equal(settled.order_id,orderId);assert.equal(settled.accredited_amount,amount);
  assert.deepEqual([settled.account_id,settled.binding_id,settled.seller_id,settled.expires_at],
    [original.account_id,original.binding_id,original.seller_id,original.expires_at]);
  assert.equal(gets,4);assert.equal(creates,1);assert.equal(exchanges,3);assert.equal(refreshes,2);
});

test('arranque con capacidad automática y sin admisión; scope explícito conserva reservas con ambos gates OFF',async t=>{
  t.mock.property(process,'env',{...process.env,JWT_SECRET:jwtKey,PET_FINANCIAL_PILOT_LOCAL_ID:undefined});
  const b=await bookable(await fixture()),other=await bookable(await fixture(b.ctx.applicationId,'7712346'));
  const transport=t.mock.fn<typeof fetch>(async()=>assert.fail('Unexpected provider I/O'));
  const defaultApi=await http(t);
  assert.equal((await defaultApi.call(settingsPath,b.admin)).body.commercial.connection,'unknown');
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
  assert.equal((await api.call(settingsPath,other.admin)).body.commercial.connection,'linked');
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
  const excludedRecovery=await http(t,config(b,transport,{executionEnabled:true}),
    {NODE_ENV:'test',PET_COMMERCIAL_EXCLUDED_LOCAL_IDS:String(b.localId)},{skipWorkers:true});
  assert.equal((await excludedRecovery.call(`${operationsPath}/${held.id}`,b.admin)).status,403);
  assert.equal((await excludedRecovery.call(`${operationsPath}/${held.id}/reconcile`,b.admin,'POST',{})).status,202);
  await excludedRecovery.stop();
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
